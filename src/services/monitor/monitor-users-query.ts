import type { MonitorQuery } from "./monitor-query";
import { monitorWhatsAppWait } from "./monitor-query";
import { monitorUserKinds, type MonitorUserEventPosition, type MonitorUserKind, type MonitorUserRange } from "./monitor-users-contract";

interface QueryScope {
	instance: string;
	sectorId: number | null;
	userIds: readonly number[];
}

export function monitorUserLoadQuery(scope: QueryScope, local: boolean, now: Date): MonitorQuery {
	const table = local ? "wpp_chats" : "chats";
	const messages = local ? "wpp_messages" : "messages";
	const offset = local ? now.getTimezoneOffset() * 60_000 : 0;
	const wait = monitorWhatsAppWait(messages, local ? "c.original_id" : "c.id",
		column => `(TIMESTAMPDIFF(MICROSECOND, '1970-01-01 00:00:00', ${column}) / 1000 + ${offset})`);
	const users = scope.userIds.map(() => "?").join(", ");
	return {
		sql: `SELECT state.user_id, COUNT(*) AS opened,
			SUM(CASE WHEN state.status = 'waiting_agent' THEN 1 ELSE 0 END) AS waiting,
			MIN(CASE WHEN state.status = 'waiting_agent' THEN state.waiting_since END) AS oldest
			FROM (
				SELECT c.user_id, ${wait.status} AS status, ${wait.since} AS waiting_since
				FROM ${table} c
				${wait.interactionJoin}
				${wait.responseJoin}
				WHERE c.instance = ? AND c.is_finished = 0 AND c.user_id IN (${users})
					${scope.sectorId === null ? "" : "AND c.sector_id = ?"}
			) state GROUP BY state.user_id`,
		params: [scope.instance, ...scope.userIds, ...(scope.sectorId === null ? [] : [scope.sectorId])]
	};
}

export function monitorUserEventQuery(
	kind: MonitorUserKind, scope: QueryScope, range: MonitorUserRange, native: boolean,
	page?: { limit: number; cursor: MonitorUserEventPosition | null }
): MonitorQuery {
	let from: string, id: string, actor: string, at: string, chatId: string, sector: string, verified: string;
	const users = scope.userIds.map(() => "?").join(", ");
	if (kind === "message_sent") {
		from = "operator_outbound_send o INNER JOIN messages m ON m.instance = o.instance AND m.id = o.message_id";
		[id, actor, at, chatId, sector] = ["m.id", "o.user_id", "o.completed_at", "m.chat_id",
			"JSON_UNQUOTE(JSON_EXTRACT(o.payload, '$.monitorSectorId'))"];
		verified = "o.instance = ? AND o.status = 'SENT' AND m.user_id = o.user_id AND m.agent_id IS NULL";
	} else if (kind === "chat_finished") {
		from = (native ? "wpp_runtime_chat_actions" : "chat_actions") + " a";
		[id, actor, at, chatId, sector] = ["a.id", "a.actor_user_id", "a.occurred_at", "a.chat_id", "a.from_sector_id"];
		verified = "a.instance = ? AND a.type = 'FINISHED' AND a.source = 'manual'";
	} else {
		from = "chat_transfer_history t";
		[id, actor, at, chatId, sector] = ["t.id", "t.initiated_by_user_id", "t.transferred_at", "t.chat_id", "t.from_sector_id"];
		verified = "t.instance = ? AND t.source = 'manual'";
	}
	const params: unknown[] = [scope.instance, ...scope.userIds, range.from, range.to];
	const criteria = [verified, `${actor} IN (${users})`, `${at} >= ?`, `${at} < ?`];
	if (scope.sectorId !== null) {
		criteria.push(`${sector} = ?`);
		params.push(kind === "message_sent" ? String(scope.sectorId) : scope.sectorId);
	}
	if (!page) {
		return {
			sql: `SELECT ${actor} AS user_id, COUNT(*) AS event_count, MAX(${at}) AS latest
				FROM ${from} WHERE ${criteria.join(" AND ")} GROUP BY ${actor}`,
			params
		};
	}
	const { cursor } = page;
	if (cursor) {
		const rank = monitorUserKinds.indexOf(kind) - monitorUserKinds.indexOf(cursor.kind);
		if (rank === 0) {
			criteria.push(`(${at} < ? OR (${at} = ? AND ${id} < ?))`);
			params.push(cursor.at, cursor.at, cursor.id);
		} else {
			criteria.push(`${at} ${rank < 0 ? "<=" : "<"} ?`);
			params.push(cursor.at);
		}
	}
	// An event belongs to its historical sector. Expose its link only within the current conversation scope.
	const link = scope.sectorId === null ? "c.id" : "CASE WHEN c.sector_id = ? THEN c.id END";
	const tenantAlias = kind === "message_sent" ? "o" : kind === "chat_finished" ? "a" : "t";
	if (scope.sectorId !== null) params.unshift(scope.sectorId);
	return {
		sql: `SELECT ${id} AS id, ${actor} AS user_id, ${at} AS occurred_at, ${link} AS chat_id
			FROM ${from} LEFT JOIN chats c ON c.instance = ${tenantAlias}.instance AND c.id = ${chatId}
			WHERE ${criteria.join(" AND ")}
			ORDER BY ${at} DESC, ${id} DESC LIMIT ?`,
		params: [...params, page.limit + 1]
	};
}
