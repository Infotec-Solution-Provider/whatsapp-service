import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import mysql from "mysql2/promise";
import { createTenantSqlRouter } from "../tenant-sql/router";
import type { TemplateMessage } from "../adapters/template.adapter";

const port = Number(process.env["META_TEMPLATE_VARIABLES_MYSQL_PORT"]);
test("WABA matches a unique recent request and keeps the original button action across retries", { skip: !port }, async () => {
	assert.ok(port > 1024 && port !== 3306 && port !== 3307);
	const schema = "meta_replies_" + randomUUID().replaceAll("-", "");
	const config = { host: "127.0.0.1", port, user: "root", password: "", timezone: "Z" };
	const root = await mysql.createConnection(config);
	const pool = mysql.createPool({ ...config, database: schema });
	const client = createTenantSqlRouter(new Map([["one", pool], ["two", pool]]));
	const path = require.resolve("./prisma.service");
	const previous = require.cache[path];
	try {
		await root.query("CREATE DATABASE " + schema);
		const sql = await readFile("prisma/tenant-sql/20261222233000_meta_template_replies.sql", "utf8");
		for (const statement of sql.split(";").map(s => s.trim()).filter(Boolean)) await pool.query(statement);
		await pool.query("CREATE TABLE wpp_runtime_clients (id INT PRIMARY KEY,instance VARCHAR(20),type VARCHAR(16),is_active BOOLEAN,waba_account_id VARCHAR(32))");
		await pool.query("INSERT INTO wpp_runtime_clients VALUES (5,'one','WABA',1,'100')");
		await pool.query("CREATE TABLE wpp_runtime_messages (id INT PRIMARY KEY,instance VARCHAR(20),client_id INT,status VARCHAR(20),waba_id VARCHAR(191))");
		require.cache[path] = { id: path, filename: path, loaded: true, exports: { __esModule: true, default: client } } as NodeModule;
		const { prepareTemplateDelivery, resolveTemplateReply, getRecordedTemplateReply } = require("./meta-template-delivery.service") as typeof import("./meta-template-delivery.service");
		const rules = { fallback: { type: "origin" }, buttons: [{ index: 0, text: "Não", target: { type: "record" } }] };
		await pool.execute("INSERT INTO wpp_runtime_meta_template_reply_rules VALUES ('one',5,'100','22',?,7,NOW())", [JSON.stringify(rules)]);
		const template: TemplateMessage = {
			source: "waba", id: "lembrete", name: "lembrete", language: "pt_BR", status: "APPROVED", category: "MARKETING", text: "Teste",
			raw: { id: "22", components: [{ type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Não" }] }] }
		};
		const at = new Date("2026-12-22T10:00:00Z");
		const deliver = async (id: number, waiting = true) => {
			const prepared = await prepareTemplateDelivery({ instance: "one", clientId: 5, sectorId: 3, contactId: 8, userId: 2, template, waiting });
			await pool.execute("INSERT INTO wpp_runtime_messages VALUES (?, 'one', 5, 'SENT', ?)", [id, "wamid." + id]);
			await prepared.save({ id, wabaId: "wamid." + id, sentAt: at });
			return prepared.payloads[0]!;
		};
		const free = { instance: "one", clientId: 5, contactId: 8, incomingId: 51, receivedAt: new Date(at.valueOf() + 1000), allowSpontaneous: true };
		assert.equal(await resolveTemplateReply(free), null);
		const payload = await deliver(1);
		await deliver(2);
		assert.equal(await resolveTemplateReply(free), null);
		const click = { ...free, payload, allowSpontaneous: false, quotedWabaId: "wamid.1" };
		for (const variant of [{ contactId: 10 }, { instance: "two" }, { clientId: 4 }, { quotedWabaId: "wamid.2" }, { payload: "Não" }]) {
			assert.equal(await resolveTemplateReply({ ...click, ...variant }), null);
		}
		await pool.query("DELETE FROM wpp_runtime_meta_template_reply_rules");
		const first = await resolveTemplateReply(click);
		assert.equal(first?.target.type, "record");
		assert.deepEqual(await getRecordedTemplateReply("one", 5, 51), first);
		assert.deepEqual(await resolveTemplateReply(click), first);
		assert.equal((await resolveTemplateReply({ ...free, incomingId: 52 }))?.target.type, "origin");
		assert.equal(await resolveTemplateReply({ ...free, incomingId: 53 }), null);
		assert.equal((await resolveTemplateReply({ ...click, incomingId: 54, quotedWabaId: null }))?.originalMessageId, 1);
		await deliver(3, false);
		assert.equal(await resolveTemplateReply({ ...free, incomingId: 55 }), null);
		await deliver(4);
		assert.equal(await resolveTemplateReply({ ...free, incomingId: 56, receivedAt: new Date(at.valueOf() + 86_400_000) }), null);
		await pool.query("UPDATE wpp_runtime_messages SET status='ERROR' WHERE id=4");
		assert.equal(await resolveTemplateReply({ ...free, incomingId: 57 }), null);
		const { templateHistory } = require("./meta-template-history.service") as typeof import("./meta-template-history.service");
		const admin = { userId: 10, instance: "one", role: "ADMIN", name: "Admin", sectorId: 3 };
		const message = { id: 10, clientId: 5, instance: "one", contactId: 8, chatId: null, type: "template" };
		const input = { instance: "one", clientId: 5, sectorId: 3, contactId: 8, userId: 2, waiting: true };
		const cards = ["A", "B"].map(text => ({ components: [
			{ type: "BODY", text }, { type: "BUTTONS", buttons: [{ type: "QUICK_REPLY", text: "Quero" }] }
		] }));
		const carousel = await prepareTemplateDelivery({ ...input, template: {
			...template, raw: { id: "23", components: [{ type: "CAROUSEL", cards }] }
		} });
		await pool.query("INSERT INTO wpp_runtime_messages VALUES (10,'one',5,'SENT','wamid.10'),(11,'one',5,'SENT','wamid.11')");
		await carousel.save({ id: 10, wabaId: "wamid.10", sentAt: at });
		const selected = { ...free, incomingId: 58, payload: carousel.cardPayloads[1]![0]!, quotedWabaId: "wamid.10" };
		assert.equal((await resolveTemplateReply(selected))?.cardTitle, "B");
		assert.equal(await resolveTemplateReply({ ...selected, contactId: 42 }), null);
		assert.equal(await templateHistory({ ...admin, role: "USER" }, message), null);
		assert.equal(await templateHistory(admin, { ...message, clientId: 7 }), null);
		const history = await templateHistory(admin, message);
		assert.ok(history && "cards" in history);
		assert.equal(history.selectedIndex, 1);
		assert.equal(history.cards[1]?.body, "B");
		assert.equal((await resolveTemplateReply({ ...selected, payload: carousel.cardPayloads[0]![0]!, incomingId: 60 }))?.cardTitle, "A");
		const original = await templateHistory(admin, { ...message, type: "button", id: selected.incomingId });
		assert.ok(original && "cards" in original && original.selectedIndex === 1);
		const fields = [
			{ key: "email", label: "E-mail", operator: true, crm: "EMAIL" },
			{ key: "private", ai: true }, { key: "plan", bot: true, equals: "A", sectorId: 4 }
		];
		await pool.execute("INSERT INTO wpp_runtime_meta_template_reply_rules VALUES ('one',5,'100','24',?,7,NOW())", [
			JSON.stringify({ ...rules, flowId: "88", fields })
		]);
		const form = await prepareTemplateDelivery({ ...input, template: {
			...template, raw: { id: "24", components: [{ type: "BUTTONS", buttons: [{ type: "FLOW", flow_id: "88" }] }] }
		} });
		await form.save({ id: 11, wabaId: "wamid.11", sentAt: at });
		const second = await prepareTemplateDelivery({ ...input, template: {
			...template, raw: { id: "24", components: [{ type: "BUTTONS", buttons: [{ type: "FLOW", flow_id: "88" }] }] }
		} });
		await pool.query("INSERT INTO wpp_runtime_messages VALUES (12,'one',5,'SENT','wamid.12')");
		await second.save({ id: 12, wabaId: "wamid.12", sentAt: at });
		assert.notEqual(second.flowToken, form.flowToken);
		const filled = { ...free, incomingId: 59, payload: form.flowToken, flowFields: {
			email: "cliente@example.org", private: "interno", plan: "A", unknown: "ignorar"
		} };
		const resolved = await resolveTemplateReply(filled);
		assert.equal(resolved?.originalMessageId, 11);
		assert.equal((await resolveTemplateReply({ ...filled, payload: second.flowToken, incomingId: 61 }))?.originalMessageId, 12);
		assert.equal(await resolveTemplateReply({ ...filled, payload: second.flowToken, quotedWabaId: "wamid.11", incomingId: 62 }), null);
		assert.deepEqual(resolved?.target, { type: "sector", sectorId: 4 });
		assert.deepEqual(resolved?.flow, { ai: { private: "interno" }, bot: { plan: "A" } });
		await pool.query("CREATE TABLE wpp_runtime_contacts (id INT PRIMARY KEY, instance VARCHAR(20), is_deleted BOOLEAN, customer_id INT)");
		await pool.query("INSERT INTO wpp_runtime_contacts VALUES (8, 'one', 0, 92)");
		const response = { ...message, id: 59, type: "interactive" };
		await pool.query("DELETE FROM wpp_runtime_meta_template_reply_rules");
		assert.equal(await templateHistory({ ...admin, role: "USER" }, response), null);
		assert.equal(await templateHistory(admin, { ...message, id: 11 }), null);
		assert.deepEqual(await templateHistory(admin, response), {
			cards: [], selectedIndex: undefined, customerId: 92,
			review: [{ label: "E-mail", value: "cliente@example.org", crm: "EMAIL" }]
		});
	} finally {
		if (previous) require.cache[path] = previous;
		else delete require.cache[path];
		await pool.end();
		await root.query("DROP DATABASE IF EXISTS " + schema);
		await root.end();
	}
});
