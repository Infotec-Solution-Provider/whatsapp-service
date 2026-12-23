import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import { BadRequestError, UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import { rewriteRawSql } from "../tenant-sql/compiler";
import { matchingScheduledContacts, parseScheduleFilter } from "./contact-schedule-filter";

const now = new Date("2026-12-22T15:00:00.501Z");
const actor: SessionData = { instance: "sample", userId: 7, sectorId: 4, name: "Operador", role: "ATIVO" };
const contacts = [100, 100, null, 200, 0, -1].map((customerId, i) => ({ id: i + 1, customerId }));

function fixture(session = actor) {
	const db = new DatabaseSync(":memory:");
	db.function("YEAR", date => Number(String(date).slice(0, 4)));
	db.function("MONTH", date => Number(String(date).slice(5, 7)));
	db.function("DAY", date => Number(String(date).slice(8, 10)));
	db.function("LAST_DAY", date => {
		const [year, month] = String(date).split("-").map(Number);
		return year && month ? new Date(Date.UTC(year, month, 0)).toISOString().slice(0, 10) : null;
	});
	db.exec(`CREATE TABLE contacts(id INTEGER, customer_id INTEGER, instance TEXT, is_deleted INTEGER DEFAULT 0,
			is_blocked INTEGER DEFAULT 0, is_only_admin INTEGER DEFAULT 0, whatsapp_id TEXT);
		CREATE TABLE contacts_sectors(contactId INTEGER, sectorId INTEGER);
		CREATE TABLE sectors(id INTEGER, instance TEXT);
		CREATE TABLE schedules(contact_id INTEGER, instance TEXT, sector_id INTEGER, schedule_date TEXT, scheduled_for INTEGER, chat_id INTEGER);
		CREATE TABLE clientes(CODIGO INTEGER, SETOR INTEGER);
		CREATE TABLE campanhas(CODIGO INTEGER);
		CREATE TABLE campanhas_clientes(CLIENTE INTEGER, CAMPANHA INTEGER, DT_AGENDAMENTO TEXT, OPERADOR INTEGER, CONCLUIDO TEXT);
		INSERT INTO clientes VALUES (100,4),(200,3),(0,4),(-1,4);
		INSERT INTO campanhas VALUES (1);`);
	for (const { id, customerId } of contacts)
		db.prepare("INSERT INTO contacts(id,customer_id,instance) VALUES (?,?,?)").run(id, customerId, session.instance);
	const calls: string[] = [];
	const execute = async <T>(sql: string, values: unknown[]) => {
		calls.push(sql);
		return db.prepare(sql).all(...values as SQLInputValue[]) as T[];
	};
	const sources = { crm: execute, whatsapp: execute };
	const read = async (query: Record<string, unknown>, batch = contacts) => {
		const filter = parseScheduleFilter(query, session)!;
		return [...await matchingScheduledContacts(session, filter, batch, now, sources)].sort((a, b) => a - b);
	};
	return { db, calls, read, sources };
}

test("validates window and recipient separately and resolves mine from the authenticated session", () => {
	assert.equal(parseScheduleFilter({ name: "Ana" }, actor), undefined);
	assert.deepEqual(parseScheduleFilter({ scheduledFor: "mine", userId: "9" }, actor), { scheduledFor: 7 });
	assert.deepEqual(parseScheduleFilter({ scheduleWindow: "today", scheduledFor: "8" }, actor),
		{ scheduleWindow: "today", scheduledFor: 8 });
	for (const scheduledFor of ["", "0", "-1", "01", "1.5", "8 OR 1", "2147483648", " mine ", ["mine"], 7, null])
		assert.throws(() => parseScheduleFilter({ scheduledFor }, actor), BadRequestError);
	for (const scheduleWindow of ["", "all", "yesterday", " next7", ["today"], null])
		assert.throws(() => parseScheduleFilter({ scheduleWindow }, actor), BadRequestError);
	assert.throws(() => parseScheduleFilter({ scheduleWindow: "none", scheduledFor: "mine" }, actor), BadRequestError);
	assert.throws(() => parseScheduleFilter({ monitor: "true", scheduledFor: "9" }, actor), BadRequestError);
	assert.throws(() => parseScheduleFilter({ scheduleWindow: "today" }, { ...actor, role: "EXTERNO" }), UnauthorizedError);
});

test("none includes only contacts with no pending schedule, including overdue and distant records", async () => {
	const { db, read, calls } = fixture();
	db.exec(`INSERT INTO schedules VALUES
		(1,'sample',4,'2026-12-01 10:00:00.000',7,NULL),
		(2,'sample',4,'2026-12-22 16:00:00.000',7,42),
		(3,'sample',4,'2027-03-14 13:00:00.000',8,NULL),
		(4,'other',4,'2026-12-22 16:00:00.000',7,NULL);
		INSERT INTO campanhas_clientes VALUES
		(100,1,'2026-12-22 13:00:00',7,'SIM'),(200,999,'2026-12-22 13:00:00',7,'NAO'),
		(200,1,'2026-02-31 13:00:00',7,'NAO'),(200,1,'0000-00-00 00:00:00',7,'NAO'),
		(0,1,'2026-12-20 13:00:00',8,'NAO'),(-1,1,'2027-02-03 13:00:00',7,'NAO');`);
	assert.deepEqual(await read({ scheduleWindow: "none" }), [2, 4]);
	assert.equal(calls.length, 2);
	assert.deepEqual(await read({ scheduleWindow: "overdue" }), [1, 5]);
	assert.deepEqual(await read({ scheduledFor: "8" }), [3, 5]);
});

test("requires window and recipient on the same record and shares only CRM schedules across contacts", async () => {
	const { db, read } = fixture();
	db.exec(`INSERT INTO schedules VALUES (1,'sample',4,'2026-12-22 16:00:00.000',9,NULL),
		(1,'sample',4,'2026-12-25 16:00:00.000',7,NULL),(3,'sample',4,'2026-12-22 16:00:00.000',7,NULL);
		INSERT INTO campanhas_clientes VALUES (100,1,'2026-12-22 11:00:00',8,'NAO'),
		(100,1,'2026-12-23 13:00:00',7,'NAO'),(200,1,'2026-12-22 16:00:00',7,'NAO');`);
	assert.deepEqual(await read({ scheduleWindow: "today", scheduledFor: "mine" }), [3, 4]);
	assert.deepEqual(await read({ scheduleWindow: "today", scheduledFor: "9" }), [1]);
	assert.deepEqual(await read({ scheduleWindow: "today", scheduledFor: "8" }), [1, 2]);
	assert.deepEqual(await read({ scheduleWindow: "next7", scheduledFor: "mine" }), [1, 2, 3, 4]);
});

test("today uses civil midnight in Brasília and excludes the next midnight in both stores", async () => {
	const { db, read } = fixture();
	db.exec(`INSERT INTO schedules VALUES (1,'sample',4,'2026-12-22 02:59:59.999',7,NULL),
		(2,'sample',4,'2026-12-22 03:00:00.000',7,NULL),(3,'sample',4,'2026-12-23 03:00:00.000',7,NULL);
		INSERT INTO campanhas_clientes VALUES (200,1,'2026-12-22 00:00:00',7,'NAO'),
		(0,1,'2026-12-22 23:59:59',7,'NAO'),(-1,1,'2026-12-23 00:00:00',7,'NAO');`);
	assert.deepEqual(await read({ scheduleWindow: "today" }), [2, 4, 5]);
});

test("next7 includes now and excludes the seventh-day boundary with millisecond and whole-second precision", async () => {
	const { db, read } = fixture();
	db.exec(`INSERT INTO schedules VALUES (1,'sample',4,'2026-12-22 15:00:00.500',7,NULL),
		(2,'sample',4,'2026-12-22 15:00:00.501',7,NULL),(3,'sample',4,'2026-12-29 15:00:00.501',7,NULL);
		INSERT INTO campanhas_clientes VALUES (200,1,'2026-12-22 12:00:00',7,'NAO'),
		(0,1,'2026-12-29 12:00:00',7,'NAO'),(-1,1,'2026-12-29 12:00:01',7,'NAO');`);
	assert.deepEqual(await read({ scheduleWindow: "next7" }), [2, 5]);
	assert.deepEqual(await read({ scheduleWindow: "overdue" }), [1, 4]);
});

test("tenant runtime, sector, contact access, CRM visibility and current links apply even to an empty agenda", async () => {
	const { db, read, sources } = fixture({ ...actor, instance: "nunes" });
	db.exec(`INSERT INTO sectors VALUES (4,'nunes'),(3,'nunes');
		INSERT INTO contacts_sectors VALUES (1,4),(2,3),(3,4),(4,4),(5,4),(6,4);
		UPDATE contacts SET is_only_admin=1 WHERE id=5;
		UPDATE contacts SET customer_id=NULL WHERE id=6;
		INSERT INTO schedules VALUES (1,'nunes',3,'2026-12-22 16:00:00.000',7,NULL),
		(3,'nunes',4,'2026-12-22 16:00:00.000',7,NULL),(4,'nunes',4,'2026-12-22 16:00:00.000',7,NULL);`);
	for (const table of ["contacts", "schedules", "sectors", "contacts_sectors"])
		db.exec(`ALTER TABLE ${table} RENAME TO wpp_runtime_${table}`);
	const original = sources.whatsapp;
	sources.whatsapp = (sql, params) => original(rewriteRawSql(sql), params);
	assert.deepEqual(await read({ scheduleWindow: "none" }), [1]);
	assert.deepEqual(await read({ scheduledFor: "mine" }), [3]);
	db.exec("UPDATE wpp_runtime_contacts SET is_blocked=1 WHERE id=1; UPDATE wpp_runtime_contacts SET instance='other' WHERE id=3");
	assert.deepEqual(await read({ scheduleWindow: "none" }), []);
	assert.deepEqual(await read({ scheduledFor: "mine" }), []);
});

test("rejects unavailable sources instead of reporting no schedules, and skips CRM for unlinked contacts", async () => {
	const { calls, read, sources } = fixture();
	sources.crm = async () => { throw new Error("CRM offline"); };
	assert.deepEqual(await read({ scheduleWindow: "none" }, []), []);
	assert.deepEqual(await read({ scheduleWindow: "none" }, contacts.filter(c => c.customerId === null)), [3]);
	assert.equal(calls.length, 1);
	await assert.rejects(read({ scheduleWindow: "none" }), /CRM offline/);
	sources.whatsapp = async () => { throw new Error("WhatsApp offline"); };
	await assert.rejects(read({ scheduleWindow: "none" }, contacts.filter(c => c.customerId === null)), /WhatsApp offline/);
});
