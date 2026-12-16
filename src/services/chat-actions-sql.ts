import type { Prisma, WppChatAction } from "@prisma/client";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import database from "./prisma.service";

type ActionWriteClient = Pick<Prisma.TransactionClient, "$executeRawUnsafe">;
type ActionAfter = { at: Date; inclusive: boolean; id?: number };
type ActionRead = {
	instance: string;
	chatId: number;
	types: readonly string[];
	boundary?: Date;
	after: ActionAfter | null;
	take: number;
};

function actionTable() {
	// Existing releases share the generated Prisma client with other components.
	// The additive audit table can be used without swapping that client.
	return process.env["WHATSAPP_STORAGE"] === "tenant-sql" ? "wpp_runtime_chat_actions" : "chat_actions";
}

export function insertChatAction(tx: ActionWriteClient, data: Prisma.WppChatActionUncheckedCreateInput) {
	return tx.$executeRawUnsafe(
		"INSERT INTO " + actionTable() +
		" (instance, chat_id, type, occurred_at, actor_user_id, actor_name, from_user_id, to_user_id, " +
		"from_sector_id, to_sector_id, previous_priority, priority, reason, result, source)" +
		" VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
		data.instance, data.chatId, data.type, data.occurredAt ?? new Date(), data.actorUserId ?? null, data.actorName ?? null,
		data.fromUserId ?? null, data.toUserId ?? null, data.fromSectorId ?? null, data.toSectorId ?? null,
		data.previousPriority ?? null, data.priority ?? null, data.reason ?? null, data.result ?? null, data.source
	);
}

export async function findChatActions(input: ActionRead): Promise<WppChatAction[]> {
	const { instance, chatId, types, boundary, after, take } = input;
	if (!Number.isSafeInteger(take) || take < 1 || take > 101 || !types.length) throw new RangeError("Invalid action page");
	const conditions = ["instance = ?", "chat_id = ?", "type IN (" + types.map(() => "?").join(", ") + ")"];
	const values: unknown[] = [instance, chatId, ...types];
	if (boundary) {
		conditions.push("occurred_at >= ?");
		values.push(boundary);
	}
	if (after?.id !== undefined) {
		conditions.push("(occurred_at > ? OR (occurred_at = ? AND id > ?))");
		values.push(after.at, after.at, after.id);
	} else if (after) {
		conditions.push(after.inclusive ? "occurred_at >= ?" : "occurred_at > ?");
		values.push(after.at);
	}
	const rows = await withDatabaseTenant(instance, () => database.$queryRawUnsafe<WppChatAction[]>(
		"SELECT id, instance, chat_id AS chatId, type, occurred_at AS occurredAt, actor_user_id AS actorUserId, " +
		"actor_name AS actorName, from_user_id AS fromUserId, to_user_id AS toUserId, " +
		"from_sector_id AS fromSectorId, to_sector_id AS toSectorId, previous_priority AS previousPriority, " +
		"priority, reason, result, source FROM " + actionTable() + " WHERE " + conditions.join(" AND ") +
		" ORDER BY occurred_at ASC, id ASC LIMIT ?", ...values, take
	));
	return rows.map(row => ({
		...row, id: Number(row.id), occurredAt: new Date(row.occurredAt),
		actorUserId: row.actorUserId == null ? null : Number(row.actorUserId),
		fromUserId: row.fromUserId == null ? null : Number(row.fromUserId),
		toUserId: row.toUserId == null ? null : Number(row.toUserId),
		fromSectorId: row.fromSectorId == null ? null : Number(row.fromSectorId),
		toSectorId: row.toSectorId == null ? null : Number(row.toSectorId)
	}));
}

export async function hasChatAction(instance: string, chatId: number, type: string, at: Date) {
	const rows = await withDatabaseTenant(instance, () => database.$queryRawUnsafe<unknown[]>(
		"SELECT id FROM " + actionTable() + " WHERE instance = ? AND chat_id = ? AND type = ? AND occurred_at = ? LIMIT 1",
		instance, chatId, type, at
	));
	return rows.length > 0;
}
