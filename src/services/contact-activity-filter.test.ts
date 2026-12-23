import assert from "node:assert/strict";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { test } from "node:test";
import type { SessionData } from "../sdk-local";
import { filterContactActivity, parseContactActivityFilter, type ContactActivityFilter } from "./contact-activity-filter";

const actor: SessionData = { userId: 7, name: "Operador", instance: "sample", sectorId: 2, role: "ATIVO" };
const now = new Date("2026-12-22T15:00:00.000Z");

test("validates activity criteria and rejects impossible combinations", () => {
	const parse = (input: Record<string, unknown>) => parseContactActivityFilter(input, actor);
	assert.equal(parse({ states: "RS" }), undefined);
	assert.deepEqual(parse({ hasCustomer: "false", ddd: "51", chatStatus: "mine", agentId: "7", walletId: "8" }),
		{ hasCustomer: false, ddd: "51", chatStatus: "mine", agentId: 7, walletId: 8 });
	assert.deepEqual(parse({ idleDays: "36500", chatStatus: "available" }), { idleDays: 36500, chatStatus: "available" });
	assert.deepEqual(parse({ idleDays: "never" }), { idleDays: "never" });
	for (const invalid of [
		{ hasCustomer: "" }, { ddd: "1" }, { ddd: "011" }, { ddd: "2'" }, { chatStatus: "unknown" },
		{ chatStatus: "available", agentId: "5" }, { chatStatus: "available", walletId: "none" },
		{ chatStatus: "mine", agentId: "2" }, { chatStatus: "others", agentId: "7" },
		{ idleDays: "0" }, { idleDays: "36501" }, { idleDays: "never", chatStatus: "mine" },
		{ walletId: "0" }, { agentId: ["3"] }, { hasCustomer: "true", monitor: "true" }
	]) assert.throws(() => parse(invalid));
});

test("area code includes both Brazilian number formats without confusing code 55 with the country prefix", async () => {
	const contacts = ["+55 (51) 99999-2222", "51 3333-2222", "55 3333-2222", "5555999992222", null, "51"].map((phone, id) => ({ phone, id }));
	const read = async (ddd: string) => (await filterContactActivity(actor, { ddd }, contacts, [], now,
		async () => assert.fail("DDD alone should not look up chats"))).map(contact => contact.id);
	assert.deepEqual(await read("51"), [0, 1]);
	assert.deepEqual(await read("55"), [2, 3]);
});

test("a hidden active chat stays busy, and the newest chat controls ownership, wallet and inactivity", async t => {
	const db = new DatabaseSync(":memory:");
	t.after(() => db.close());
	db.exec(`CREATE TABLE contacts (id INTEGER PRIMARY KEY,instance TEXT);
		CREATE TABLE chats (id INTEGER PRIMARY KEY,instance TEXT,contact_id INTEGER,is_finished INTEGER,
			user_id INTEGER,wallet_id INTEGER,sector_id INTEGER,finished_at TEXT);
		INSERT INTO contacts VALUES (1,'sample'),(2,'sample'),(3,'sample'),(4,'sample'),(5,'sample'),
			(6,'sample'),(7,'sample'),(8,'sample'),(9,'sample'),(10,'sample'),(11,'elsewhere');
		INSERT INTO chats VALUES
			(1,'sample',1,0,7,80,2,NULL),(2,'sample',2,0,8,80,2,NULL),
			(3,'sample',3,0,8,NULL,2,NULL),(4,'sample',4,0,8,81,2,NULL),
			(5,'sample',5,1,7,80,2,'2026-12-12 15:00:00.000'),
			(6,'sample',6,1,7,80,2,'2026-12-12 15:00:00.001'),
			(7,'sample',7,1,7,80,2,'2026-12-01 10:00:00.000'),
			(8,'sample',7,1,8,81,2,'2026-12-02 10:00:00.000'),
			(9,'elsewhere',8,0,7,80,2,NULL),(10,'sample',9,0,7,81,3,NULL),
			(11,'sample',10,0,7,80,2,NULL),(12,'sample',10,0,8,81,2,NULL),
			(13,'sample',4,1,7,80,2,'2026-12-01 10:00:00.000');`);
	const contacts = Array.from({ length: 11 }, (_, i) => ({ id: i + 1, phone: null }));
	const read = async (filter: ContactActivityFilter, session = actor) => {
		const result = await filterContactActivity(session, filter, contacts, [80], now, async (sql, values) =>
			db.prepare(sql).all(...values as SQLInputValue[]) as { id: number }[]);
		return result.map(c => c.id);
	};
	assert.deepEqual(await read({ chatStatus: "available" }), [5, 6, 7, 8]);
	assert.deepEqual(await read({ chatStatus: "mine" }), [1, 9]);
	assert.deepEqual(await read({ chatStatus: "others" }), [2, 3]);
	assert.deepEqual(await read({ agentId: 8, walletId: 80 }), [2]);
	assert.deepEqual(await read({ walletId: "none" }), [3]);
	await assert.rejects(read({ walletId: 81 }), /Carteira indisponível/);
	assert.deepEqual(await read({ idleDays: "never" }), [8]);
	assert.deepEqual(await read({ idleDays: 10 }), [5]);
	db.exec("UPDATE contacts SET instance='nunes' WHERE instance='sample'; UPDATE chats SET instance='nunes' WHERE instance='sample'");
	const scoped = { ...actor, instance: "nunes" };
	assert.deepEqual(await read({ chatStatus: "mine" }, scoped), [1]);
	assert.deepEqual(await read({ chatStatus: "available" }, scoped), [5, 6, 7, 8]);
});
