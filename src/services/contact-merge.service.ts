import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { BadRequestError, ConflictError, NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import database from "./prisma.service";
import { lockContactIdentities } from "./contact-identity-lock";
import { reconcileContactMergeMirror, verifyContactMergeMirror } from "./contact-merge-mirror";

export const CONTACT_MERGE_PARAMETER = "contacts:merge_enabled";
const LIMIT = 10000;
const publicContactSelect = {
	id: true, name: true, phone: true, whatsappId: true, customerId: true, isDeleted: true,
	isBlocked: true, isOnlyAdmin: true, updatedAt: true, conversationExpiration: true,
	lastOutOfHoursReplySentAt: true, avatarUrl: true, sectors: { select: { sectorId: true } }
} satisfies Prisma.WppContactSelect;

type Contact = Prisma.WppContactGetPayload<{ select: typeof publicContactSelect }>;
type Pair = { sourceId: number; targetId: number };
type MergeRequest = Pair & { fingerprint: string; confirmed: true; reason: string };
type Receipt = {
	id: string; instance: string; sourceId: number; targetId: number; chats: number; messages: number;
	fingerprint: string; mirrorStatus: "PENDING" | "SYNCED" | "NOT_REQUIRED";
};
type MergeDatabase = Prisma.TransactionClient;
const receiptColumns = "id, instance, source_contact_id AS sourceId, target_contact_id AS targetId, chat_count AS chats, message_count AS messages, fingerprint, mirror_status AS mirrorStatus";

function receiptsTable() {
	return tenantSqlEnabled() ? "wpp_runtime_contact_merge_receipts" : "contact_merge_receipts";
}

function locksTable() {
	return tenantSqlEnabled() ? "wpp_runtime_contact_identity_locks" : "contact_identity_locks";
}

function isMissingTable(error: unknown) {
	const err = error as { code?: string; errno?: number; meta?: { code?: string | number } };
	return err?.code === "ER_NO_SUCH_TABLE" || err?.errno === 1146 || err?.code === "P2010" && Number(err?.meta?.code) === 1146;
}

export function parseContactMergePair(body: unknown): Pair {
	const input = (body && typeof body === "object" ? body : {}) as Partial<Pair>;
	const validId = (id?: number) => Number.isSafeInteger(id) && id! > 0 && id! <= 2147483647;
	if (!validId(input.sourceId) || !validId(input.targetId) || input.sourceId === input.targetId) {
		throw new BadRequestError("Informe dois contatos diferentes.");
	}
	return { sourceId: input.sourceId!, targetId: input.targetId! };
}

export function parseContactMergeApply(body: unknown): MergeRequest {
	const pair = parseContactMergePair(body);
	const input = body as Partial<MergeRequest>;
	const reason = typeof input.reason === "string" ? input.reason.trim() : "";
	if (input.confirmed !== true || reason.length < 10 || reason.length > 500 ||
		typeof input.fingerprint !== "string" || !/^[0-9a-f]{64}$/.test(input.fingerprint)) {
		throw new BadRequestError("Confirme a prévia e registre a evidência da identidade comum.");
	}
	return { ...pair, confirmed: true, fingerprint: input.fingerprint, reason };
}

function publicContact(contact: Contact) {
	const { id, name, phone, customerId, isDeleted } = contact;
	return { id, name, phone, customerId, isDeleted };
}

function mobileStem(phone: string | null) {
	if (phone === null) return null;
	if (/^55[1-9][0-9]9[6-9][0-9]{7}$/.test(phone)) return phone.slice(0, 4) + phone.slice(5);
	return /^55[1-9][0-9][6-9][0-9]{7}$/.test(phone) ? phone : null;
}

function getReceipt(db: MergeDatabase, instance: string, sourceId: number) {
	return db.$queryRawUnsafe<Receipt[]>(
		`SELECT ${receiptColumns} FROM ${receiptsTable()} WHERE instance = ? AND source_contact_id = ? LIMIT 1`,
		instance, sourceId
	).then(rows => rows[0] ?? null);
}

async function loadPair(db: MergeDatabase, instance: string, pair: Pair) {
	const contacts = await db.wppContact.findMany({
		where: { instance, id: { in: [pair.sourceId, pair.targetId] } },
		select: publicContactSelect
	});
	const source = contacts.find(contact => contact.id === pair.sourceId);
	const target = contacts.find(contact => contact.id === pair.targetId);
	if (!source || !target) throw new NotFoundError("Contato não encontrado nesta empresa.");
	return { source, target };
}

export async function contactMergeEnabled(instance: string) {
	return withDatabaseTenant(instance, async () => {
		const flag = await database.parameter.findFirst({
			where: { instance, scope: "INSTANCE", key: CONTACT_MERGE_PARAMETER, userId: null, sectorId: null },
			select: { value: true }, orderBy: { id: "desc" }
		});
		if (flag?.value !== "true") return false;
		try {
			await database.$queryRawUnsafe(`SELECT id FROM ${receiptsTable()} WHERE instance = ? LIMIT 1`, instance);
			await database.$queryRawUnsafe(`SELECT key_hash FROM ${locksTable()} WHERE instance = ? LIMIT 1`, instance);
			return true;
		} catch (error) {
			if (isMissingTable(error)) return false;
			throw error;
		}
	});
}

async function requireFeature(session: SessionData) {
	if (session.role !== "ADMIN" || !await contactMergeEnabled(session.instance)) {
		throw new NotFoundError("Mescla de contatos indisponível nesta empresa.");
	}
}

async function needsMirror(instance: string) {
	if (tenantSqlEnabled()) return false;
	const parameter = await database.parameter.findFirst({
		where: { instance, key: "monitor:use_local_search" }, select: { value: true },
		orderBy: { id: "desc" }
	});
	// Sector and user overrides can still use the mirror.
	if (parameter?.value === "true") return true;
	return database.parameter.count({
		where: { instance, key: "monitor:use_local_search", value: "true" }
	}).then(count => count > 0);
}

async function inspect(db: MergeDatabase, instance: string, pair: Pair, mirror: boolean) {
	const { source, target } = await loadPair(db, instance, pair);
	const sourceContactIds = [source.id, target.id];
	const pairWhere = { instance, contactId: { in: sourceContactIds } };
	const addresses = [...new Set([source.phone, target.phone, source.whatsappId, target.whatsappId].filter((s): s is string => Boolean(s)))];
	const chats = await db.wppChat.findMany({
		where: pairWhere, select: { id: true, contactId: true, isFinished: true, sectorId: true, walletId: true },
		orderBy: { id: "asc" }, take: LIMIT + 1
	});
	const messages = await db.wppMessage.findMany({
		where: { instance, contactId: source.id }, select: { id: true, chatId: true },
		orderBy: { id: "asc" }, take: LIMIT + 1
	});
	const chatIds = chats.map(chat => chat.id);
	const chatIdSet = new Set(chatIds);
	const activeChats = chats.filter(chat => chat.contactId === source.id && !chat.isFinished).length;
	const from = { in: addresses };
	const observedSenders = addresses.length ? await db.wppMessage.findMany({
		where: { ...pairWhere, from, client: { is: { type: "WABA" } } },
		distinct: ["from"], select: { from: true }, orderBy: { from: "asc" }, take: addresses.length
	}) : [];
	const observed = observedSenders.map(row => row.from);
	const customerId = target.customerId && target.customerId > 0 ? target.customerId : source.customerId;
	const blockers: string[] = [];
	const chatSecurityScopes = (contactId: number) =>
		[...new Set(chats.filter(chat => chat.contactId === contactId).map(chat => `${chat.sectorId}:${chat.walletId}`))].sort();
	const sourceScopes = chatSecurityScopes(source.id);
	const targetScopes = chatSecurityScopes(target.id);
	const contactSectors = (contact: Contact) => contact.sectors.map(row => row.sectorId).sort((a, b) => a - b);

	if (target.isDeleted) blockers.push("O contato que será mantido precisa estar ativo.");
	if (target.isBlocked !== source.isBlocked || target.isOnlyAdmin !== source.isOnlyAdmin ||
		JSON.stringify(contactSectors(target)) !== JSON.stringify(contactSectors(source)) ||
		(sourceScopes.length > 0 && targetScopes.length > 0 && JSON.stringify(sourceScopes) !== JSON.stringify(targetScopes))) {
		blockers.push("Os cadastros têm bloqueios ou permissões de setor diferentes.");
	}
	if (target.customerId && target.customerId > 0 && source.customerId && source.customerId > 0 && target.customerId !== source.customerId) {
		blockers.push("Os cadastros estão vinculados a clientes CRM diferentes.");
	}
	if (!mobileStem(source.phone) || mobileStem(source.phone) !== mobileStem(target.phone) || source.phone === target.phone) {
		blockers.push("Este fluxo exige as duas grafias de um mesmo celular brasileiro.");
	}
	if ((source.whatsappId && target.whatsappId && source.whatsappId !== target.whatsappId) ||
		observed.length > 1 || addresses.some(address => address !== source.phone && address !== target.phone)) {
		blockers.push("Há identidades de WhatsApp diferentes ou sem correspondência com o par de telefones.");
	}
	if (observed.length === 1 &&
		(target.phone !== observed[0] || (target.whatsappId ?? source.whatsappId ?? observed[0]) !== observed[0])) {
		blockers.push("Mantenha o cadastro cujo telefone coincide com o remetente confirmado pelo WABA.");
	}
	if (chats.some(chat => !chat.isFinished)) blockers.push("Encerre os atendimentos em aberto antes de mesclar.");
	if (chats.length > LIMIT || messages.length > LIMIT) blockers.push("O histórico excede o limite deste fluxo.");
	if (messages.some(message => message.chatId !== null && !chatIdSet.has(message.chatId))) {
		blockers.push("Há mensagens de origem vinculadas a atendimentos fora do par.");
	}
	const chatIdsToMove = chats.filter(chat => chat.contactId === source.id).map(chat => chat.id);
	if (chatIdsToMove.length > 0 && chats.length <= LIMIT && await db.wppMessage.findFirst({
		where: { instance, chatId: { in: chatIdsToMove },
			OR: [{ contactId: null }, { contactId: { notIn: sourceContactIds } }] },
		select: { id: true }
	})) {
		blockers.push("Há mensagens sem contato confirmado em um dos atendimentos que seriam movidos.");
	}
	const previous = await db.$queryRawUnsafe<Receipt[]>(
		`SELECT ${receiptColumns} FROM ${receiptsTable()}
		WHERE instance = ? AND (source_contact_id IN (?, ?) OR target_contact_id IN (?, ?)) LIMIT 1`,
		instance, source.id, target.id, source.id, target.id
	);
	if (previous.length) blockers.push("Um dos cadastros já participa de uma mescla registrada.");
	if (addresses.length) {
		const aliases = addresses.map(() => "?").join(", ");
		const previousAlias = await db.$queryRawUnsafe<{ id: string }[]>(
			`SELECT id FROM ${receiptsTable()} WHERE instance = ?
			AND (source_phone IN (${aliases}) OR source_whatsapp_id IN (${aliases})) LIMIT 1`,
			instance, ...addresses, ...addresses
		);
		const third = await db.wppContact.findFirst({
			where: { instance, id: { notIn: sourceContactIds },
				OR: [{ phone: { in: addresses } }, { whatsappId: { in: addresses } }] },
			select: { id: true }
		});
		if (third || previousAlias.length) blockers.push("Um dos endereços está vinculado a outro cadastro ou a uma mescla anterior.");
	}
	const [scheduled, requests, pipeline, processing, queued, outbound] = await Promise.all([
		db.wppSchedule.count({ where: pairWhere }),
		db.contactActionRequest.count({ where: { ...pairWhere, status: "PENDING" } }),
		db.pipelineEnrollmentOutbox.count({ where: { ...pairWhere, status: { in: ["PENDING", "PROCESSING"] } } }),
		addresses.length ? db.wppMessageProcessingQueue.count({
			where: { instance, contactPhone: { in: addresses }, status: { in: ["PENDING", "PROCESSING"] } }
		}) : 0,
		chatIds.length && chats.length <= LIMIT ? db.messageQueueItem.count({
			where: { instance, chatId: { in: chatIds.map(String) }, status: { in: ["PENDING", "PROCESSING"] } }
		}) : 0,
		db.operatorOutboundSend.count({
			where: { instance, status: { in: ["PENDING", "PROCESSING", "UNKNOWN"] }, message: { is: pairWhere } }
		})
	]);
	if (scheduled || requests || pipeline || processing || queued || outbound) {
		blockers.push("Existem agendamentos, solicitações ou mensagens pendentes para estes contatos.");
	}
	const counts = { chats: chatIdsToMove.length, messages: messages.length, activeChats };
	const sortedContact = ({ avatarUrl, ...contact }: Contact) => ({
		...contact, hasAvatar: avatarUrl !== null,
		sectors: contact.sectors.map(row => row.sectorId).sort((a, b) => a - b)
	});
	const snapshot = {
		source: sortedContact(source), target: sortedContact(target), chatIdsToMove,
		messageIds: messages.map(message => message.id), observed, sourceScopes, targetScopes
	};
	const fingerprint = createHash("sha256").update(JSON.stringify({
		instance, snapshot, counts, blockers, mirror, avatarUrls: [source.avatarUrl, target.avatarUrl]
	})).digest("hex");
	return {
		source, target, snapshot, fingerprint, blockers, counts, customerId,
		primaryIdentity: target.whatsappId ?? source.whatsappId ?? observed[0] ?? null
	};
}

export async function previewContactMerge(session: SessionData, pair: Pair) {
	await requireFeature(session);
	return withDatabaseTenant(session.instance, async () => {
		const mirror = await needsMirror(session.instance);
		const preview = await inspect(database, session.instance, pair, mirror);
		const { source, target, counts, blockers, fingerprint } = preview;
		if (mirror && !await verifyContactMergeMirror(session.instance, source, target, {
			chatIds: preview.snapshot.chatIdsToMove, messageIds: preview.snapshot.messageIds
		})) {
			blockers.push("Os cadastros ou a estrutura do espelho da Monitoria precisam de revisão.");
		}
		return { source: publicContact(source), target: publicContact(target), counts, blockers, fingerprint };
	});
}

export async function applyContactMerge(session: SessionData, request: MergeRequest) {
	await requireFeature(session);
	const instance = session.instance;
	return withDatabaseTenant(instance, async () => {
		const mirror = await needsMirror(instance);
		const prior = await getReceipt(database, instance, request.sourceId);
		if (prior?.targetId === request.targetId && prior.fingerprint === request.fingerprint) return prior;
		if (prior) throw new ConflictError("O contato de origem já foi mesclado.");
		const before = await inspect(database, instance, request, mirror);
		if (before.fingerprint !== request.fingerprint || before.blockers.length) {
			throw new ConflictError("Os cadastros ou históricos mudaram. Revise uma nova prévia.");
		}
		if (mirror && !await verifyContactMergeMirror(instance, before.source, before.target, {
			chatIds: before.snapshot.chatIdsToMove, messageIds: before.snapshot.messageIds
		})) {
			throw new ConflictError("O espelho da Monitoria precisa de revisão antes da mescla.");
		}
		return database.$transaction(async tx => {
			const pair = [before.source, before.target];
			await lockContactIdentities(tx, instance,
				pair.flatMap(contact => contact.phone ? [contact.phone] : []),
				pair.flatMap(contact => contact.whatsappId ? [contact.whatsappId] : []));
			await tx.$queryRawUnsafe(
				"SELECT id FROM contacts WHERE instance = ? AND id IN (?, ?) ORDER BY id FOR UPDATE",
				instance, request.sourceId, request.targetId
			);
			const replay = await getReceipt(tx, instance, request.sourceId);
			if (replay?.targetId === request.targetId && replay.fingerprint === request.fingerprint) return replay;
			if (replay) throw new ConflictError("O contato de origem já foi mesclado.");
			const preview = await inspect(tx, instance, request, mirror);
			if (preview.fingerprint !== request.fingerprint || preview.blockers.length) {
				throw new ConflictError("Os cadastros ou históricos mudaram. Revise uma nova prévia.");
			}
			const { source, target, counts, customerId, primaryIdentity, snapshot } = preview;
			const contactWhere = { instance, contactId: source.id };
			const chats = await tx.wppChat.updateMany({
				where: { ...contactWhere, id: { in: snapshot.chatIdsToMove } },
				data: { contactId: target.id }
			});
			const messages = await tx.wppMessage.updateMany({
				where: { ...contactWhere, id: { in: snapshot.messageIds } },
				data: { contactId: target.id }
			});
			if (chats.count !== counts.chats || messages.count !== counts.messages) {
				throw new ConflictError("O histórico mudou durante a mescla. Revise uma nova prévia.");
			}
			await tx.wppContact.update({
				where: { id: source.id, instance }, data: { phone: null, whatsappId: null, isDeleted: true }
			});
			const expirations = [source.conversationExpiration, target.conversationExpiration]
				.filter((value): value is string => typeof value === "string" && /^[0-9]{13}$/.test(value));
			const lastReplies = [source.lastOutOfHoursReplySentAt, target.lastOutOfHoursReplySentAt]
				.filter((date): date is Date => date !== null).sort((a, b) => b.getTime() - a.getTime());
			await tx.wppContact.update({
				where: { id: target.id, instance },
				data: {
					customerId, whatsappId: primaryIdentity, avatarUrl: target.avatarUrl ?? source.avatarUrl,
					conversationExpiration: expirations.sort().at(-1) ?? target.conversationExpiration,
					lastOutOfHoursReplySentAt: lastReplies[0] ?? null
				}
			});
			const id = randomUUID();
			const mirrorStatus = mirror ? "PENDING" : "NOT_REQUIRED";
			await tx.$executeRawUnsafe(`INSERT INTO ${receiptsTable()} (
				id, instance, source_contact_id, target_contact_id, source_phone, source_whatsapp_id,
				actor_id, fingerprint, reason, snapshot, chat_count, message_count, mirror_status,
				next_attempt_at, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(), UTC_TIMESTAMP())`,
			id, instance, source.id, target.id, source.phone, source.whatsappId, session.userId,
			request.fingerprint, request.reason, JSON.stringify(snapshot), counts.chats, counts.messages, mirrorStatus);
			return { id, instance, sourceId: source.id, targetId: target.id, chats: counts.chats,
				messages: counts.messages, fingerprint: request.fingerprint, mirrorStatus } satisfies Receipt;
		}, { isolationLevel: "ReadCommitted", timeout: 14000 });
	});
}

let mirrorRunning = false;

export async function runContactMergeMirror(): Promise<void> {
	if (mirrorRunning || tenantSqlEnabled()) return;
	mirrorRunning = true;
	try {
		const pending = await database.$queryRawUnsafe<(Receipt & { snapshot: string; attempts: number })[]>(
			`SELECT ${receiptColumns}, snapshot, mirror_attempts AS attempts FROM ${receiptsTable()}
			WHERE mirror_status = 'PENDING' AND next_attempt_at <= UTC_TIMESTAMP()
			ORDER BY next_attempt_at, id LIMIT 5`
		);
		for (const receipt of pending) {
			const attempt = receipt.attempts;
			const claimed = await database.$executeRawUnsafe(`UPDATE ${receiptsTable()}
				SET mirror_attempts = mirror_attempts + 1, next_attempt_at = UTC_TIMESTAMP() + INTERVAL 15 MINUTE
				WHERE id = ? AND mirror_status = 'PENDING' AND mirror_attempts = ? AND next_attempt_at <= UTC_TIMESTAMP()`,
			receipt.id, attempt);
			if (claimed === 0) continue;
			try {
				const snapshot = JSON.parse(receipt.snapshot) as {
					source: Contact; target: Contact; chatIdsToMove: number[]; messageIds: number[];
				};
				await reconcileContactMergeMirror(receipt.instance, snapshot.source, snapshot.target, {
					chatIds: snapshot.chatIdsToMove, messageIds: snapshot.messageIds
				});
				await database.$executeRawUnsafe(`UPDATE ${receiptsTable()} SET mirror_status = 'SYNCED'
					WHERE id = ? AND mirror_attempts = ? AND mirror_status = 'PENDING'`, receipt.id, attempt + 1);
			} catch {
				console.error("[contact-merge] Mirror synchronization pending", { receiptId: receipt.id });
			}
		}
	} catch (error) {
		if (!isMissingTable(error)) console.error("[contact-merge] Mirror worker failed");
	} finally {
		mirrorRunning = false;
	}
}
