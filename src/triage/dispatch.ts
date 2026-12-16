import { lockReceivingSector } from "../services/sectors.service";
import { drainTriageNotices } from "./trigger-notices";
import { Prisma, TriageEffect, TriageSession, WppChat, WppMessage } from "@prisma/client";
import { ConflictError } from "@rgranatodutra/http-errors";
import axios from "axios";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import db from "../services/prisma.service";
import chatPreferences from "../services/chat-user-preferences.service";
import {
	acceptsTriageMessage,
	aiHandoffOf,
	AI_HANDOFF_STATUS,
	cancelTriageTx,
	completeTriageRun,
	definitionOf,
	expireTriage,
	lockSession,
	noTriageTables,
	recordSummary,
	stateOf,
	triageJson,
	TRIAGE_CHAT_MARKER
} from "./runtime";
import { listTriageAiAgents } from "./agents";
import ProcessingLogger from "../utils/processing-logger";
import chats from "../services/chats.service";
import distribution from "../services/messages-distribution.service";
import messages from "../services/messages.service";
import whatsapp from "../services/whatsapp.service";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { tenantSqlInstanceNames } from "../tenant-sql/router";
import { AsyncConcurrencyLimiter } from "../utils/async-concurrency-limiter";
import {
	buildAiAgentProcessPayload,
	buildInternalServiceHeaders,
	getAiAgentProcessMessageUrl
} from "../utils/ai-agent-request";

const FUTURE_LEASE_MS = 5 * 60_000;
const providerSlots = new AsyncConcurrencyLimiter(3);
async function boundedProviderCall<T>(work: Promise<T>): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(new Error("TRIAGE_PROVIDER_TIMEOUT")), 45_000);
				timer.unref();
			})
		]);
	} finally {
		clearTimeout(timer);
	}
}
const open = ["waiting", "handoff"];
type EffectPayload = {
	text?: string;
	sectorId?: number;
	reason?: string;
	agentId?: number;
	firstInboundMessageId?: number | null;
	runId?: number;
};
function payloadOf(effect: TriageEffect) {
	return effect.payload as EffectPayload;
}

function aiStartHandoff(session: TriageSession | null, effect: TriageEffect, chat: WppChat | null) {
	const handoff = aiHandoffOf(session);
	if (
		!handoff || handoff.runId !== payloadOf(effect).runId || !chat || chat.isFinished ||
		chat.botId !== null || chat.agentId !== handoff.agentId || chat.walletId !== null || (chat.userId ?? 0) > 0
	) return null;
	return handoff;
}

async function refresh(chat: WppChat, summary: WppMessage[] = []) {
	// The transaction already committed. Subscribers can also recover from the change stream.
	await chats.syncChatToLocal(chat);
	for (const message of summary) {
		await messages.syncMessageToLocal(message);
		await distribution.notifyMessage(null, message);
	}
	await distribution.notifyChatStarted(new ProcessingLogger(chat.instance, "triage", "chat-" + chat.id, {}), chat);
}

export async function takeOverTriage(
	instance: string,
	chatId: number,
	userId: number,
	scopeSectorId?: number,
	scopeChannelId?: number,
	authorizeTx?: (tx: Prisma.TransactionClient) => Promise<void>
) {
	if (!Number.isSafeInteger(userId) || userId <= 0) throw new ConflictError("Operador inválido.");
	let summary: WppMessage[] | undefined;
	const result = await chatPreferences.withUnreadAssignment(
		async (tx) => {
			if (authorizeTx) await authorizeTx(tx);
			const session = await lockSession(tx, instance, chatId);
			const chat = await tx.wppChat.findFirst({ where: { instance, id: chatId, isFinished: false } });
			if (
				!session ||
				!chat ||
				(scopeSectorId != null && chat.sectorId !== scopeSectorId) ||
				(scopeChannelId != null && session.channelId !== scopeChannelId)
			)
				throw new ConflictError("A triagem não está disponível neste atendimento.");
			if (session.status === "taken" && chat.userId === userId) return chat;
			if (!open.includes(session.status) || chat.botId !== TRIAGE_CHAT_MARKER)
				throw new ConflictError("O atendimento já saiu da triagem.");
			summary = await cancelTriageTx(tx, chat);
			const updated = await tx.wppChat.update({
				where: { id: chatId, instance, isFinished: false, botId: TRIAGE_CHAT_MARKER, userId: chat.userId },
				data: { userId, botId: null, agentId: null, walletId: null }
			});
			await tx.wppChatTransferHistory.create({
				data: {
					instance,
					chatId,
					fromUserId: chat.userId,
					toUserId: userId,
					fromSectorId: chat.sectorId,
					toSectorId: chat.sectorId,
					initiatedByUserId: userId,
					source: "manual",
					reason: "Triagem assumida pelo operador"
				}
			});
			return updated;
		},
		{ instance, recipientId: userId, chatId },
		"ReadCommitted"
	);
	await refresh(result, summary);
	return result;
}

async function claim(candidate: TriageEffect) {
	return db.$transaction(
		async (tx) => {
			const session = await lockSession(tx, candidate.instance, candidate.chatId);
			if (!session) return null;
			const effect = await tx.triageEffect.findUnique({ where: { id: candidate.id } });
			if (!effect || effect.status !== "pending" || effect.retryAt.getTime() > Date.now()) return null;
			if (effect.kind !== "ai_start" && !open.includes(session.status)) return null;
			const older = await tx.triageEffect.findFirst({
				where: {
					instance: effect.instance,
					chatId: effect.chatId,
					id: { lt: effect.id },
					status: { in: ["pending", "working", "sending"] }
				}
			});
			if (older) return null;
			const chat = await tx.wppChat.findFirstOrThrow({ where: { instance: effect.instance, id: effect.chatId } });
			if (effect.kind === "ai_start") {
				if (!aiStartHandoff(session, effect, chat)) {
					await tx.triageEffect.update({ where: { id: effect.id }, data: { status: "cancelled" } });
					return null;
				}
			} else if (chat.botId !== TRIAGE_CHAT_MARKER || chat.isFinished || (chat.userId ?? 0) > 0) {
				await cancelTriageTx(tx, { ...chat, botId: TRIAGE_CHAT_MARKER });
				return null;
			}
			const owned = await tx.triageEffect.update({
				where: { id: effect.id },
				data: { status: "working", attempts: { increment: 1 }, retryAt: new Date(Date.now() + FUTURE_LEASE_MS) }
			});
			return { session, effect: owned, chat };
		},
		{ isolationLevel: "ReadCommitted" }
	);
}
type Claimed = NonNullable<Awaited<ReturnType<typeof claim>>>;

async function fallback(tx: Prisma.TransactionClient, item: TriageEffect, reason: string) {
	const session = await lockSession(tx, item.instance, item.chatId);
	if (!session || !open.includes(session.status)) return;
	await tx.triageEffect.updateMany({
		where: { instance: item.instance, chatId: item.chatId, status: "pending" },
		data: { status: "cancelled" }
	});
	await tx.triageSession.update({ where: { chatId: session.chatId }, data: { status: "handoff", deadline: null } });
	const event = await tx.triageEvent.create({
		data: {
			instance: item.instance,
			chatId: item.chatId,
			runId: session.runId,
			kind: reason,
			eventKey: "incident:" + item.id
		}
	});
	await tx.triageEffect.create({
		data: {
			instance: item.instance,
			chatId: item.chatId,
			eventId: event.id,
			position: 0,
			kind: "handoff",
			status: "pending",
			payload: { sectorId: definitionOf(session).fallbackSectorId, reason }
		}
	});
}

async function fail(effect: TriageEffect, permanent = false) {
	await db.$transaction(
		async (tx) => {
			const session = await lockSession(tx, effect.instance, effect.chatId);
			const row = await tx.triageEffect.findUniqueOrThrow({ where: { id: effect.id } });
			if (row.attempts !== effect.attempts || !["working", "sending"].includes(row.status)) return;
			if (row.kind === "ai_start") {
				const chat = await tx.wppChat.findFirst({ where: { id: row.chatId, instance: row.instance } });
				if (!aiStartHandoff(session, row, chat)) {
					await tx.triageEffect.update({ where: { id: row.id }, data: { status: "cancelled" } });
					return;
				}
			}
			const unknown = row.status === "sending";
			if (!unknown && !permanent && row.attempts < 3) {
				await tx.triageEffect.update({
					where: { id: row.id },
					data: {
						status: "pending",
						error: "RETRY",
						retryAt: new Date(Date.now() + 1000 * 2 ** row.attempts)
					}
				});
				return;
			}
			await tx.triageEffect.update({
				where: { id: row.id },
				data: {
					status: unknown ? "unknown" : "failed",
					error: row.kind === "ai_start" ? "AI_START_UNAVAILABLE" : unknown ? "DELIVERY_UNCONFIRMED" : "ACTION_UNAVAILABLE"
				}
			});
			if (unknown && row.messageId)
				await tx.wppMessage.updateMany({
					where: { id: row.messageId, status: "PENDING" },
					data: { status: "UNKNOWN" }
				});
			if (
				row.kind !== "ai_start" && (row.kind === "message" ||
				(payloadOf(row).reason !== "unavailable" && payloadOf(row).reason !== "delivery"))
			) {
				await fallback(tx, row, row.kind === "message" ? "delivery" : "unavailable");
			}
			console.error("[triage] Ação requer atenção", {
				instance: row.instance,
				chatId: row.chatId,
				effectId: row.id,
				kind: row.kind,
				unknown
			});
		},
		{ isolationLevel: "ReadCommitted" }
	);
}

async function firstAiInbound(tx: Prisma.TransactionClient, session: TriageSession, effect: TriageEffect) {
	let id = payloadOf(effect).firstInboundMessageId;
	if (id == null) {
		const awaiting = await tx.triageEvent.findFirst({
			where: {
				instance: session.instance, chatId: session.chatId, runId: session.runId,
				kind: "awaiting_handoff", eventKey: { startsWith: "message:" }
			},
			orderBy: { id: "asc" },
			select: { eventKey: true }
		});
		id = awaiting ? Number(awaiting.eventKey.slice("message:".length)) : null;
	}
	if (!id || !Number.isSafeInteger(id)) return null;
	const message = await tx.wppMessage.findFirst({
		where: { id, instance: session.instance, chatId: session.chatId, contactId: session.contactId, clientId: session.channelId }
	});
	return message && acceptsTriageMessage(message) ? message.id : null;
}

async function handoffToAgent({ effect, session, chat }: Claimed) {
	const { instance, chatId, channelId, runId } = session;
	const { agentId } = payloadOf(effect);
	if (!agentId || !runId) throw new Error("TRIAGE_AGENT_DESTINATION_MISSING");
	const catalog = await listTriageAiAgents(instance, { chatId, agentId });
	const agent = catalog.enabled ? catalog.agents.find((item) => item.id === agentId) : null;
	if (!agent) return fail(effect, true);

	const result = await db.$transaction(async (tx) => {
		if (!chat.sectorId || !(await lockReceivingSector(tx, instance, channelId, chat.sectorId))) {
			throw new Error("TRIAGE_SECTOR_UNAVAILABLE");
		}
		const current = await lockSession(tx, instance, chatId);
		const row = await tx.triageEffect.findUniqueOrThrow({ where: { id: effect.id } });
		if (
			!current || current.runId !== runId || current.status !== "handoff" ||
			row.status !== "working" || row.attempts !== effect.attempts
		) return null;
		const changed = await tx.wppChat.updateMany({
			where: {
				id: chatId, instance, sectorId: chat.sectorId, botId: TRIAGE_CHAT_MARKER,
				isFinished: false, userId: chat.userId, walletId: null, agentId: null
			},
			data: { botId: null, userId: null, agentId }
		});
		if (!changed.count) {
			// A human assignment or close took ownership before the update.
			await cancelTriageTx(tx, { id: chatId, instance, botId: TRIAGE_CHAT_MARKER });
			return null;
		}
		const updated = await tx.wppChat.findFirstOrThrow({ where: { id: chatId, instance } });
		const firstInboundMessageId = await firstAiInbound(tx, current, effect);
		const summary = await recordSummary(tx, current, "agent");
		const aiHandoff = { agentId, runId, handoffMessageId: summary.at(-1)!.id, firstInboundMessageId };
		const completed = await tx.triageSession.update({
			where: { chatId },
			data: { status: AI_HANDOFF_STATUS, deadline: null, state: triageJson({ ...stateOf(current), aiHandoff }) }
		});
		await completeTriageRun(tx, completed, AI_HANDOFF_STATUS);
		await tx.wppChatTransferHistory.create({
			data: {
				instance, chatId, fromUserId: chat.userId, toUserId: null,
				fromSectorId: chat.sectorId, toSectorId: updated.sectorId,
				source: "ai-agent", reason: `Encaminhamento da triagem ao agente de IA #${agentId}`
			}
		});
		const event = await tx.triageEvent.create({
			data: { instance, chatId, runId, eventKey: "ai-handoff:" + row.id + ":done", kind: AI_HANDOFF_STATUS }
		});
		await tx.triageEffect.update({
			where: { id: row.id },
			data: { status: "done", error: null, payload: { ...payloadOf(row), agentName: agent.name } }
		});
		await tx.triageEffect.create({
			data: { instance, chatId, eventId: event.id, position: 0, kind: "ai_start", status: "pending", payload: { runId } }
		});
		return { updated, summary };
	}, { isolationLevel: "ReadCommitted" });
	if (result) await refresh(result.updated, result.summary);
}

async function startAgent({ effect, session, chat }: Claimed) {
	const handoff = aiStartHandoff(session, effect, chat);
	if (!handoff) return;
	const { instance, contactId, channelId } = session;
	const [contact, message] = await Promise.all([
		db.wppContact.findFirstOrThrow({ where: { instance, id: contactId } }),
		handoff.firstInboundMessageId === null ? null : db.wppMessage.findFirst({
			where: { id: handoff.firstInboundMessageId, instance, contactId, chatId: chat.id, clientId: channelId }
		})
	]);
	const payload = buildAiAgentProcessPayload({
		instance, chatId: chat.id, contact, clientId: channelId, agentId: handoff.agentId, message
	});
	// The assignment and its generation are already committed. Retries carry the same generation.
	const response = await axios.post(
		getAiAgentProcessMessageUrl(),
		{ ...payload, triageRunId: handoff.runId },
		{
			timeout: 90_000,
			headers: buildInternalServiceHeaders(),
			validateStatus: (status) => (status >= 200 && status < 300) || status === 409
		}
	);
	await db.triageEffect.updateMany({
		where: { id: effect.id, instance, status: "working", attempts: effect.attempts },
		data: { status: response.status === 409 ? "cancelled" : "done", error: null }
	});
}

async function deliver({ effect, session, chat }: Claimed) {
	const client = whatsapp.getClient(session.channelId);
	if (!client || client.instance !== session.instance) throw new Error("TRIAGE_CHANNEL_UNAVAILABLE");
	const source = await db.wppMessage.findFirstOrThrow({
		where: {
			instance: session.instance,
			contactId: session.contactId,
			id: session.lastMessageId,
			clientId: session.channelId
		}
	});
	const text = payloadOf(effect).text!;
	const now = new Date();
	// Persist the provider submission boundary before any external I/O.
	const pending = await db.$transaction(
		async (tx) => {
			const current = await lockSession(tx, session.instance, chat.id);
			const row = await tx.triageEffect.findUniqueOrThrow({ where: { id: effect.id } });
			if (
				!current ||
				!open.includes(current.status) ||
				row.status !== "working" ||
				row.attempts !== effect.attempts
			)
				return null;
			const message = await tx.wppMessage.create({
				data: {
					instance: session.instance,
					status: "PENDING",
					timestamp: String(now.getTime()),
					sentAt: now,
					from: "bot:triagem",
					to: source.from,
					type: "chat",
					body: text,
					clientId: client.id,
					chatId: chat.id,
					contactId: session.contactId
				}
			});
			await tx.triageEffect.update({
				where: { id: effect.id },
				data: { status: "sending", messageId: message.id, retryAt: new Date(now.getTime() + FUTURE_LEASE_MS) }
			});
			return message;
		},
		{ isolationLevel: "ReadCommitted" }
	);
	if (!pending) return;
	const result = await boundedProviderCall(client.sendMessage({ to: source.from, text }, false));
	if (
		!result ||
		result.status === "UNKNOWN" ||
		result.status === "ERROR" ||
		!(result.wabaId || result.wwebjsId || result.wwebjsIdStanza || result.gupshupId)
	)
		throw new Error("TRIAGE_SUBMISSION_UNCONFIRMED");
	const sent = await db.$transaction(async (tx) => {
		await lockSession(tx, session.instance, chat.id);
		const fields = {
			wabaId: result.wabaId ?? null,
			gupshupId: result.gupshupId ?? null,
			wwebjsId: result.wwebjsId ?? null,
			wwebjsIdStanza: result.wwebjsIdStanza ?? null
		};
		await tx.wppMessage.updateMany({
			where: { id: pending.id, status: { in: ["PENDING", "UNKNOWN"] } },
			data: { ...fields, status: "SENT" }
		});
		await tx.triageEffect.update({ where: { id: effect.id }, data: { status: "done", error: null } });
		return tx.wppMessage.findUniqueOrThrow({ where: { id: pending.id } });
	});
	await messages.syncMessageToLocal(sent);
	await distribution.notifyMessage(null, sent);
}

async function handoff({ effect, session }: Claimed) {
	const { instance, chatId, channelId } = session;
	const { sectorId, reason } = payloadOf(effect);
	const channel = await db.wppClient.findFirstOrThrow({
		where: { id: channelId, instance },
		include: { sectors: true }
	});
	if (!sectorId || !channel.sectors.some((s) => s.id === sectorId && s.instance === instance))
		throw new Error("TRIAGE_SECTOR_UNAVAILABLE");
	const contact = await db.wppContact.findFirstOrThrow({ where: { instance, id: session.contactId } });
	const message = await db.wppMessage.findFirstOrThrow({
		where: { instance, id: session.lastMessageId, contactId: session.contactId, clientId: channelId }
	});
	const flow = await distribution.getFlow(instance, sectorId);
	const assignment = await flow.getChatPayload(
		new ProcessingLogger(instance, "triage-handoff", String(chatId), {}),
		contact,
		{ ...message, chatId: null }
	);
	if (
		assignment.sectorId !== sectorId ||
		assignment.instance !== instance ||
		assignment.contactId !== session.contactId
	)
		throw new Error("TRIAGE_DESTINATION_MISMATCH");
	let summary: WppMessage[] | undefined;
	const chat = await chatPreferences.withUnreadAssignment(
		async (tx) => {
			if (!(await lockReceivingSector(tx, instance, channelId, sectorId)))
				throw new Error("TRIAGE_SECTOR_UNAVAILABLE");
			const current = await lockSession(tx, instance, chatId);
			const before = await tx.wppChat.findFirstOrThrow({ where: { id: chatId, instance } });
			const row = await tx.triageEffect.findUniqueOrThrow({ where: { id: effect.id } });
			if (
				!current ||
				current.status !== "handoff" ||
				before.isFinished ||
				before.botId !== TRIAGE_CHAT_MARKER ||
				row.status !== "working" ||
				row.attempts !== effect.attempts
			)
				return before;
			const updated = await tx.wppChat.update({
				where: { id: chatId, instance, botId: TRIAGE_CHAT_MARKER, userId: before.userId, isFinished: false },
				data: {
					sectorId,
					walletId: assignment.walletId ?? null,
					userId: assignment.userId ?? null,
					agentId: null,
					botId: null,
					...(assignment.priority ? { priority: assignment.priority } : {})
				}
			});
			summary = await recordSummary(tx, current, reason ?? "configured");
			await tx.wppChatTransferHistory.create({
				data: {
					instance,
					chatId,
					fromUserId: before.userId,
					toUserId: updated.userId,
					fromSectorId: before.sectorId,
					toSectorId: updated.sectorId,
					source: "auto-sector",
					reason: "Encaminhamento da triagem"
				}
			});
			await tx.triageSession.update({ where: { chatId }, data: { status: "handed_off", deadline: null } });
			await completeTriageRun(tx, current, "handed_off");
			await tx.triageEffect.update({ where: { id: row.id }, data: { status: "done", error: null } });
			await tx.triageEvent.create({
				data: {
					instance,
					chatId,
					runId: current.runId,
					eventKey: "handoff:" + effect.id + ":done",
					kind: "handed_off"
				}
			});
			return updated;
		},
		{ instance, chatId, recipientId: assignment.userId },
		"ReadCommitted"
	);
	if (summary) await refresh(chat, summary);
}

export async function serviceTriageEffect(candidate: TriageEffect) {
	return withDatabaseTenant(candidate.instance, async () => {
		const claimed = await claim(candidate);
		if (!claimed) return;
		try {
			switch (claimed.effect.kind) {
				case "message": await deliver(claimed); break;
				case "handoff": await handoff(claimed); break;
				case "ai_handoff": await handoffToAgent(claimed); break;
				case "ai_start": await startAgent(claimed); break;
				default: await fail(claimed.effect, true);
			}
		} catch {
			await fail(claimed.effect);
		}
	});
}

export async function drainTriage() {
	await drainTriageNotices().catch((error) => {
		if (!noTriageTables(error)) throw error;
	});
	const now = new Date();
	const expired = await db.triageEffect.findMany({
		where: { status: { in: ["working", "sending"] }, retryAt: { lte: now } },
		take: 50,
		orderBy: { retryAt: "asc" }
	});
	for (const row of expired) await withDatabaseTenant(row.instance, () => fail(row));
	const timers = await db.triageSession.findMany({
		where: { status: "waiting", deadline: { lte: now } },
		take: 50,
		orderBy: { deadline: "asc" },
		select: { instance: true, chatId: true }
	});
	for (const timer of timers) await expireTriage(timer.instance, timer.chatId, now);
	// Select only each conversation's next action. A slow number must not occupy the whole batch.
	const heads = await db.$queryRawUnsafe<{ id: number }[]>(
		"SELECT e.id FROM triage_effects e WHERE e.status='pending' AND e.retry_at<=? AND NOT EXISTS (" +
			"SELECT 1 FROM triage_effects prev WHERE prev.instance=e.instance AND prev.chat_id=e.chat_id AND prev.id<e.id " +
			"AND prev.status IN ('pending','working','sending')) ORDER BY e.id LIMIT 50",
		now
	);
	if (!heads.length) return;
	const pending = await db.triageEffect.findMany({
		where: { id: { in: heads.map((row) => Number(row.id)) }, status: "pending" }
	});
	await Promise.all(pending.map((item) => providerSlots.run(() => serviceTriageEffect(item))));
}

let worker: ReturnType<typeof setInterval> | undefined;
let draining: Promise<void> | undefined;
const unavailableUntil = new Map<string, number>();
async function tick() {
	const scopes = tenantSqlEnabled() ? tenantSqlInstanceNames() : [""];
	for (const scope of scopes) {
		if ((unavailableUntil.get(scope) ?? 0) > Date.now()) continue;
		try {
			await (scope ? withDatabaseTenant(scope, drainTriage) : drainTriage());
		} catch (error) {
			if (!noTriageTables(error))
				console.error("[triage] Falha ao ler eventos pendentes.", {
					instance: scope,
					code: (error as { code?: string })?.code
				});
			unavailableUntil.set(scope, Date.now() + 60_000);
		}
	}
}
export function startTriageWorker() {
	if (worker) return;
	worker = setInterval(() => {
		if (!draining)
			draining = tick().finally(() => {
				draining = undefined;
			});
	}, 2000);
	worker.unref();
}
export async function stopTriageWorker() {
	clearInterval(worker);
	worker = undefined;
	await draining;
}
