import type { Prisma, WppChat, WppContact, WppMessage } from "@prisma/client";
import type { Message } from "../types/whatsapp-api.types";
import { distributionReads } from "../message-flow/distribution-reads";
import { startTriggeredTriage } from "../triage/trigger-start";
import { triageTriggers } from "../triage/triggers";
import { findChatForContactChannel } from "./chat-channel-scope";
import { recordChatOpening } from "./chat-action-writer";
import chatPreferences from "./chat-user-preferences.service";
import { lockActiveContactRow } from "./contact-identity-lock";
import type { resolveTemplateReply } from "./meta-template-delivery.service";
import { pauseAdmissionFailure } from "./operator-pause-admission";
import database from "./prisma.service";
import { lockReceivingSector } from "./sectors.service";

export type TemplateReply = NonNullable<Awaited<ReturnType<typeof resolveTemplateReply>>>;
export type ReplyHints = Pick<Parameters<typeof resolveTemplateReply>[0], "quotedWabaId" | "payload" | "allowSpontaneous" | "flowFields">;

// The text displayed in a chat is never used to identify a button.
export function templateReplyHints(data: Message): ReplyHints | null {
	if (typeof data.id !== "string" || !data.id.trim() || typeof data.from !== "string" || !data.from.trim()) return null;
	const quotedWabaId = data.context?.id;
	if (quotedWabaId != null && (typeof quotedWabaId !== "string" || !quotedWabaId.trim())) return null;
	if (data.type === "button") {
		const payload = data.button?.payload;
		if (typeof payload !== "string" || !/^ip:[a-f0-9]{32}:[0-9](?::[0-9])?$/.test(payload)) return null;
		return { quotedWabaId: quotedWabaId ?? null, payload, allowSpontaneous: false };
	}
	if (data.type === "interactive" && data.interactive?.type === "nfm_reply") {
		const raw = data.interactive.nfm_reply?.response_json;
		if (typeof raw !== "string" || raw.length > 65_536) return null;
		try {
			const parsed: unknown = JSON.parse(raw);
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
			const { flow_token: payload, ...fields } = parsed as Record<string, unknown>;
			if (typeof payload !== "string" || !/^ipf:[a-f0-9]{32}$/.test(payload)) return null;
			const flowFields = Object.fromEntries(Object.entries(fields)
				.filter(([key]) => !["__proto__", "constructor", "prototype"].includes(key)));
			return { quotedWabaId: quotedWabaId ?? null, payload, allowSpontaneous: false, flowFields };
		} catch {
			return null;
		}
	}
	if (!["text", "image", "audio"].includes(data.type)) return null;
	return { quotedWabaId: quotedWabaId ?? null, allowSpontaneous: !quotedWabaId };
}

async function acceptsOrigin(instance: string, userId: number, sectorId: number, onlyAdmin: boolean) {
	try {
		const [operators, sessions, eligible] = await Promise.all([
			distributionReads.operators(instance, [userId]), distributionReads.sessions(instance),
			distributionReads.eligible(instance, [userId])
		]);
		return operators.length === 1 && operators.some(row => row.CODIGO === userId && row.ATIVO === "SIM" &&
			row.SETOR === sectorId && (!onlyAdmin || row.NIVEL === "ADMIN")) &&
			eligible.has(userId) && sessions.some(row => row.data.instance === instance && row.data.userId === userId &&
				row.data.sectorId === sectorId && row.onlineTokens.length > 0 && !row.isPaused);
	} catch {
		return false;
	}
}

class UseNormalRoute extends Error {}
interface RoutedReply {
	message: WppMessage;
	chat: WppChat | null;
	opened: boolean;
}

// A new chat and its first inbound message must commit together. Lock the
// contact before checking again so a concurrent attendance always wins.
export async function routeTemplateReply(instance: string, clientId: number, contact: WppContact, msg: WppMessage,
	reply: TemplateReply): Promise<RoutedReply | null> {
	const { target } = reply;
	if (target.type === "normal") return null;
	if (target.type === "bot") {
		const { sectorId, botId } = target;
		if (!sectorId || !botId) return null;
		const catalog = await triageTriggers.catalog(instance, sectorId);
		const bot = catalog.find(item => item.channelId === clientId && item.botId === botId);
		if (!bot) return null;
		const started = await startTriggeredTriage({
			type: "flow", instance, channelId: clientId, contact, message: msg, eventKey: String(msg.id),
			sectorId, botId, expectedVersion: bot.versionId, ...(reply.flow?.bot && { flowFields: reply.flow.bot })
		});
		if (!started) return null;
		return { chat: started.chat, message: { ...msg, contactId: contact.id, chatId: started.chat.id }, opened: started.opened };
	}

	const sectorId = target.type === "origin" ? reply.sectorId : target.sectorId;
	const userId = target.type === "origin" ? reply.userId : -1;
	if (target.type === "origin" && (!userId || userId <= 0 || !sectorId ||
		!(await acceptsOrigin(instance, userId, sectorId, contact.isOnlyAdmin)))) return null;
	const save = async (tx: Prisma.TransactionClient, chatId: number | null) => {
		const changed = await tx.wppMessage.updateMany({
			where: { id: msg.id, instance, clientId, chatId: null, contactId: null, wabaId: msg.wabaId },
			data: { contactId: contact.id, chatId, quotedId: reply.originalMessageId }
		});
		if (changed.count !== 1) throw new Error("TEMPLATE_REPLY_ALREADY_ROUTED");
		return { ...msg, contactId: contact.id, chatId, quotedId: reply.originalMessageId };
	};
	if (target.type === "record") {
		return database.$transaction(async tx => {
			await lockActiveContactRow(tx, instance, contact.id);
			const chat = await findChatForContactChannel(tx, clientId, contact);
			return { chat, message: await save(tx, chat?.id ?? null), opened: false };
		}, { isolationLevel: "ReadCommitted" });
	}
	if ((target.type !== "sector" && target.type !== "origin") || !sectorId || !userId) return null;
	try {
		const { linked, opened, ...chat } = await chatPreferences.withUnreadAssignment(async tx => {
			if (!await lockReceivingSector(tx, instance, clientId, sectorId)) throw new UseNormalRoute();
			await lockActiveContactRow(tx, instance, contact.id);
			const prior = await findChatForContactChannel(tx, clientId, contact);
			const current = prior ?? await tx.wppChat.create({ data: {
				instance, type: "RECEPTIVE", contactId: contact.id, sectorId, userId, startedAt: new Date()
			} });
			if (!prior) await recordChatOpening(tx, current, { source: "client" });
			return { ...current, linked: await save(tx, current.id), opened: prior === null };
		}, { instance, recipientId: userId }, "ReadCommitted");
		return { chat, message: linked, opened };
	} catch (error) {
		if (error instanceof UseNormalRoute || pauseAdmissionFailure(error)) return null;
		throw error;
	}
}
