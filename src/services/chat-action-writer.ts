import type { Prisma, WppChat } from "@prisma/client";
import type { SessionData } from "../sdk-local";
import { insertChatAction } from "./chat-actions-sql";

type ActionClient = Pick<Prisma.TransactionClient, "$executeRawUnsafe">;
type ActionChat = Pick<WppChat, "instance" | "id" | "userId" | "sectorId">;
type ActionActor = { source: "manual" | "client" | "system" | "ai-agent"; userId?: number; name?: string | null };
type ActionFields = Pick<Prisma.WppChatActionUncheckedCreateInput,
	"occurredAt" | "fromUserId" | "toUserId" | "fromSectorId" | "toSectorId" |
	"previousPriority" | "priority" | "reason" | "result">;

export function operatorActionActor(session: Pick<SessionData, "userId" | "name">): ActionActor {
	return { source: "manual", userId: session.userId, name: session.name };
}

export async function recordChatAction(
	tx: ActionClient,
	chat: Pick<ActionChat, "instance" | "id">,
	type: "OPENED" | "ASSIGNED" | "PRIORITY_CHANGED" | "FINISHED",
	actor: ActionActor,
	fields: ActionFields = {}
) {
	const { reason, result, ...details } = fields;
	await insertChatAction(tx, {
		instance: chat.instance,
		chatId: chat.id,
		type,
		source: actor.source,
		actorUserId: actor.userId != null && actor.userId > 0 ? actor.userId : null,
		actorName: actor.name?.trim().slice(0, 191) || null,
		...details,
		reason: reason?.trim().slice(0, 255) || null,
		result: result?.trim().slice(0, 255) || null
	});
}

export async function recordChatAssignment(
	tx: ActionClient,
	before: Pick<ActionChat, "userId" | "sectorId"> | null,
	chat: ActionChat,
	actor: ActionActor,
	occurredAt = new Date()
) {
	if (chat.userId == null || chat.userId <= 0 || chat.userId === before?.userId) return;
	await recordChatAction(tx, chat, "ASSIGNED", actor, {
		occurredAt,
		fromUserId: before?.userId ?? null,
		fromSectorId: before?.sectorId ?? null,
		toUserId: chat.userId,
		toSectorId: chat.sectorId
	});
}

export async function recordChatOpening(tx: ActionClient, chat: ActionChat & Pick<WppChat, "startedAt">, actor: ActionActor) {
	const occurredAt = chat.startedAt ?? new Date();
	await recordChatAction(tx, chat, "OPENED", actor, { occurredAt, toSectorId: chat.sectorId });
	await recordChatAssignment(tx, null, chat, actor.source === "client" ? { source: "system" } : actor, occurredAt);
}
