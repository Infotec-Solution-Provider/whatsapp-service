import { Prisma, WppChatPriority } from "@prisma/client";
import { BadRequestError, ConflictError, NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import positiveResourceId from "../utils/positive-resource-id";
import chatsService from "./chats.service";
import database from "./prisma.service";
import { operatorActionActor, recordChatAction } from "./chat-action-writer";
import { withDatabaseTenant } from "../utils/database-tenant-context";

function monitorScope(session: SessionData) {
	return session.instance === "nunes" && session.sectorId !== 3
		? { instance: session.instance, sectorId: session.sectorId }
		: { instance: session.instance };
}

async function setChatPriority(
	session: SessionData, id: number, access: Prisma.WppChatWhereInput, priority: WppChatPriority
) {
	return withDatabaseTenant(session.instance, () => database.$transaction(async tx => {
		const where = { id, instance: session.instance, isFinished: false, ...access };
		const chat = await tx.wppChat.findFirst({ where, select: { id: true, instance: true, priority: true } });
		if (!chat) return null;
		if (chat.priority !== priority) {
			const updated = await tx.wppChat.updateMany({
				where: { ...where, priority: chat.priority },
				data: { priority }
			});
			if (!updated.count) throw new ConflictError("O atendimento mudou. Consulte-o novamente antes de alterar a urgência.");
			await recordChatAction(tx, chat, "PRIORITY_CHANGED", operatorActionActor(session), {
				previousPriority: chat.priority,
				priority
			});
		}
		return { id, priority };
	}, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted }));
}

export async function updateChatPriority(session: SessionData, rawId: unknown, value: unknown) {
	const id = positiveResourceId(rawId);
	if (typeof value !== "string" || !Object.hasOwn(WppChatPriority, value)) {
		throw new BadRequestError("Selecione um nível de urgência válido.");
	}
	const priority = WppChatPriority[value as keyof typeof WppChatPriority];
	const owner = { userId: session.userId };
	const directAccess = session.role === "ADMIN" ? { OR: [owner, monitorScope(session)] } : owner;
	const updated = await setChatPriority(session, id, directAccess, priority);
	if (updated) return updated;
	// For shared access, the attendance list applies the deployed tenant's wallet and assignment rules.
	const { chats } = await chatsService.getUserChatsBySession(session, false, false, [id]);
	const chat = chats.find(row => row.id === id && row.instance === session.instance);
	if (!chat) throw new NotFoundError("Atendimento indisponível.");
	// Keep the authorization decision valid if a simultaneous transfer changes the assignment.
	const shared = await setChatPriority(session, id, {
		userId: chat.userId, walletId: chat.walletId, sectorId: chat.sectorId
	}, priority);
	if (!shared) throw new NotFoundError("Atendimento indisponível.");
	return shared;
}

export async function withMonitorPriorities<T extends { id: number | null; chatType?: string | undefined }>(
	session: SessionData,
	items: T[]
) {
	// Legacy CRM mirrors have no priority column. Read just the visible page from the authoritative database.
	const ids = items.flatMap(item => item.chatType === "wpp" && item.id !== null ? [item.id] : []);
	const rows = ids.length ? await database.wppChat.findMany({
		where: { ...monitorScope(session), id: { in: ids } },
		select: { id: true, priority: true }
	}) : [];
	const priorities = new Map(rows.map(row => [row.id, row.priority]));
	return items.map(item => ({
		...item,
		priority: item.chatType === "wpp" && item.id !== null ? priorities.get(item.id) ?? null : null
	}));
}
