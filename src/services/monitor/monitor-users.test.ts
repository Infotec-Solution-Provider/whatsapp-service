import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import type { SessionData } from "../../sdk-local";
import type { MonitorQuery } from "./monitor-query";
import {
	monitorUserCursor, parseMonitorUserCursor, parseMonitorUserRange, parseUsersMonitorScope
} from "./monitor-users-contract";
import { monitorUserEventQuery, monitorUserLoadQuery } from "./monitor-users-query";

const session: SessionData = { instance: "nunes", sectorId: 2, userId: 10, name: "Supervisora", role: "ADMIN" };
const ana = { id: 10, name: "Ana Ribeiro", sectorId: 2, sectorName: "Suporte" };
const scope = { instance: session.instance, sectorId: 2, userIds: [ana.id] };
const start = "2026-12-08T10:00:00.000Z";
const stop = "2026-12-08T15:00:00.000Z";
const now = new Date("2026-12-08T12:00:00.000Z");
const range = parseMonitorUserRange({ from: start, to: stop });

test("validate authorized sectors against the independently scoped WhatsApp session", () => {
	const allowed = { scope: "sector", sectorId: 2, users: [ana] };
	assert.deepEqual(parseUsersMonitorScope(allowed, session), { instance: session.instance, sectorId: 2, users: [ana] });
	assert.equal(parseUsersMonitorScope({ scope: "tenant", sectorId: null, users: [ana] }, session), null);
	assert.equal(parseUsersMonitorScope({ ...allowed, users: [{ ...ana, sectorId: 3 }] }, session), null);
	assert.equal(parseUsersMonitorScope({ ...allowed, users: [ana, ana] }, session), null);
	assert.equal(parseUsersMonitorScope({ ...allowed, sectorId: 0 }, session), null);
});

test("reject invalid and oversized periods and cursors reused across sectors or operators", () => {
	assert.throws(() => parseMonitorUserRange({ from: "2026-02-31T10:00:00.000Z", to: stop }));
	assert.throws(() => parseMonitorUserRange({ from: "2026-11-06T10:00:00.000Z", to: stop }));
	assert.throws(() => parseMonitorUserRange({ from: "2026-12-08T10:00:00", to: stop }));
	const authorization = { ...scope, users: [ana] };
	const position = { id: 42, kind: "chat_finished", at: now } as const;
	const encoded = monitorUserCursor(position, authorization, range, null);
	assert.deepEqual(parseMonitorUserCursor(encoded, authorization, range, null), position);
	assert.throws(() => parseMonitorUserCursor(encoded, { ...authorization, sectorId: 3 }, range, null));
	assert.throws(() => parseMonitorUserCursor(encoded, authorization, range, ana.id));
});

function fixture() {
	const db = new DatabaseSync(":memory:");
	db.function("TIMESTAMPDIFF", (_unit, from, to) => to == null ? null : (Date.parse(String(to)) - Date.parse(String(from))) * 1000);
	db.function("JSON_UNQUOTE", value => value == null ? null : String(value));
	db.exec(`
		CREATE TABLE chats (id INTEGER, original_id INTEGER, instance TEXT, user_id INT, sector_id INT, bot_id INT, is_finished INT, started_at TEXT);
		CREATE TABLE messages (id INTEGER, instance TEXT, user_id INT, agent_id INT, chat_id INT, "from" TEXT, status TEXT, sent_at TEXT, timestamp TEXT);
		CREATE TABLE operator_outbound_send (instance TEXT, message_id INT, user_id INT, status TEXT, completed_at TEXT, payload TEXT);
		CREATE TABLE chat_actions (id INT, instance TEXT, actor_user_id INT, type TEXT, source TEXT, from_sector_id INT, chat_id INT, occurred_at TEXT);
		CREATE TABLE chat_transfer_history (id INT, instance TEXT, initiated_by_user_id INT, source TEXT, from_sector_id INT, chat_id INT, transferred_at TEXT);
		INSERT INTO chats VALUES
			(1, 1, 'nunes', 10, 2, NULL, 0, '${start}'), (2, 2, 'nunes', 10, 2, NULL, 0, '${start}'),
			(3, 3, 'nunes', 10, 2, 42, 0, '${start}'), (4, 4, 'nunes', 10, 2, NULL, 1, '${start}'),
			(5, 5, 'nunes', 10, 3, NULL, 0, '${start}'), (6, 6, 'other', 10, 2, NULL, 0, '${start}'),
			(7, 7, 'nunes', 20, 2, NULL, 0, '${start}');
		INSERT INTO messages VALUES
			(1, 'nunes', NULL, NULL, 1, 'customer', 'SENT', '2026-12-08T10:12:00.000Z', '${Date.parse("2026-12-08T10:12:00.000Z")}'),
			(2, 'nunes', 10, NULL, 1, 'me:wpp', 'ERROR', '2026-12-08T10:18:00.000Z', '${Date.parse("2026-12-08T10:18:00.000Z")}'),
			(3, 'nunes', NULL, NULL, 2, 'customer', 'SENT', '${start}', '${Date.parse(start)}'),
			(4, 'nunes', 10, NULL, 2, 'me:wpp', 'SENT', '${now.toISOString()}', '${now.getTime()}'),
			(5, 'nunes', NULL, 42, 3, 'bot:42', 'SENT', '${start}', '${Date.parse(start)}'),
			(10, 'nunes', 10, NULL, 5, 'me:wpp', 'SENT', '${now.toISOString()}', '${now.getTime()}'),
			(11, 'nunes', 10, NULL, 4, 'me:wpp', 'SENT', '${now.toISOString()}', '${now.getTime()}'),
			(12, 'nunes', 10, 42, 4, 'me:wpp', 'SENT', '${now.toISOString()}', '${now.getTime()}'),
			(13, 'nunes', 10, NULL, 4, 'me:wpp', 'SENT', '${stop}', '${Date.parse(stop)}'),
			(14, 'other', 10, NULL, 1, 'me:wpp', 'SENT', '${now.toISOString()}', '${now.getTime()}');
		INSERT INTO operator_outbound_send VALUES
			('nunes', 2, 10, 'FAILED', '${now.toISOString()}', '{"monitorSectorId":2}'),
			('nunes', 4, 10, 'SENT', '${now.toISOString()}', '{"monitorSectorId":2}'),
			('nunes', 10, 10, 'SENT', '${now.toISOString()}', '{"monitorSectorId":2}'),
			('nunes', 11, 10, 'SENT', '${now.toISOString()}', '{}'),
			('nunes', 12, 10, 'SENT', '${now.toISOString()}', '{"monitorSectorId":2}'),
			('nunes', 13, 10, 'SENT', '${stop}', '{"monitorSectorId":2}'),
			('other', 14, 10, 'SENT', '${now.toISOString()}', '{"monitorSectorId":2}');
		INSERT INTO chat_actions VALUES
			(1, 'nunes', 10, 'FINISHED', 'manual', 2, 4, '${now.toISOString()}'),
			(2, 'nunes', 10, 'FINISHED', 'system', 2, 4, '${now.toISOString()}'),
			(3, 'nunes', 20, 'FINISHED', 'manual', 2, 4, '${now.toISOString()}'),
			(4, 'nunes', 10, 'FINISHED', 'manual', 3, 4, '${now.toISOString()}'),
			(5, 'other', 10, 'FINISHED', 'manual', 2, 4, '${now.toISOString()}');
		INSERT INTO chat_transfer_history VALUES
			(1, 'nunes', 10, 'manual', 2, 5, '${now.toISOString()}'),
			(2, 'nunes', 10, 'auto-operator', 2, 1, '${now.toISOString()}'),
			(3, 'nunes', 10, 'manual', 3, 1, '${now.toISOString()}');
	`);
	return db;
}

function run(db: DatabaseSync, { sql, params }: MonitorQuery) {
	return db.prepare(sql.replaceAll("TIMESTAMPDIFF(MICROSECOND,", "TIMESTAMPDIFF('MICROSECOND',")).all(...params.map(value => value instanceof Date ? value.toISOString() : value as SQLInputValue))
		.map(row => ({ ...row }));
}

test("count only eligible live workload, preserving the first unanswered inbound message", () => {
	const db = fixture();
	try {
		db.exec("UPDATE operator_outbound_send SET status = 'UNKNOWN' WHERE message_id = 2");
		assert.deepEqual(run(db, monitorUserLoadQuery(scope, false, now)), [
			{ user_id: 10, opened: 3, waiting: 1, oldest: Date.parse("2026-12-08T10:12:00.000Z") }
		]);
	} finally {
		db.close();
	}
});

test("historical queries require the explicit author and sector, clip the period, and redact inaccessible links", () => {
	const db = fixture();
	try {
		assert.deepEqual(run(db, monitorUserEventQuery("message_sent", scope, range, false)), [
			{ user_id: 10, event_count: 2, latest: now.toISOString() }
		]);
		assert.deepEqual(run(db, monitorUserEventQuery("chat_finished", scope, range, false)), [
			{ user_id: 10, event_count: 1, latest: now.toISOString() }
		]);
		assert.deepEqual(run(db, monitorUserEventQuery("chat_transferred", scope, range, false, { limit: 1, cursor: null })), [
			{ id: 1, user_id: 10, occurred_at: now.toISOString(), chat_id: null }
		]);
		assert.deepEqual(run(db, monitorUserEventQuery("message_sent", scope, range, false, {
			limit: 1, cursor: { at: now, kind: "message_sent", id: 10 }
		})), [{ id: 4, user_id: 10, occurred_at: now.toISOString(), chat_id: 2 }]);
	} finally {
		db.close();
	}
});
