import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { crmWindowEnabled, prepareCrmWindow, writeCrmWindow } from "./crm-schedule-window";
import { parseRepurchaseConfirmation } from "./crm-repurchase";

test("o cliente pode enviar só confirmação e motivo opcional, nunca o aprovador ou o modo", () => {
	assert.equal(parseRepurchaseConfirmation(undefined), undefined);
	assert.deepEqual(parseRepurchaseConfirmation({ confirmed: true, reason: "  " }), { confirmed: true });
	assert.deepEqual(parseRepurchaseConfirmation({ confirmed: true, reason: "  A pedido  " }), { confirmed: true, reason: "A pedido" });
	for (const input of [null, "yes", [], { confirmed: 1 }, { confirmed: false }, { confirmed: true, actorId: 42 },
		{ confirmed: true, mode: "ALLOW" }, { confirmed: true, reason: "a".repeat(501) }]) {
		assert.throws(() => parseRepurchaseConfirmation(input), /inválida/);
	}
});

test("retorno no CRM valida o relógio civil, assina e não repete gravação incerta", async t => {
	const key = "a".repeat(32);
	const env = { ADMIN_ENVIRONMENT: "homolog", SCHEDULE_WINDOW_ENABLED_INSTANCES: "infotec,suprimaxxi",
		TENANT_TRANSACTION_SECRET: key, INSTANCES_API_URL: "http://fixture.invalid" };
	for (const [name, value] of Object.entries(env)) {
		const original = process.env[name];
		t.after(() => { if (original === undefined) delete process.env[name]; else process.env[name] = original; });
		process.env[name] = value;
	}
	assert.equal(crmWindowEnabled("outra"), false);
	const calls: Array<Record<string, unknown>> = [];
	const last = { CODIGO: 11, CONCLUIDO: "NAO", OPERADOR: 7, originalDate: "2026-12-14 12:20:00" };
	const when = new Date("2026-12-16T01:15:00.000Z");
	const mock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
		const path = "/api/instances/infotec/transactions";
		assert.equal(url, env.INSTANCES_API_URL + path);
		const headers = new Headers(init.headers);
		const expected = createHmac("sha256", key).update([headers.get("x-tenant-timestamp"),
			headers.get("x-tenant-nonce"), path, init.body].join("\n")).digest("hex");
		assert.equal(headers.get("x-tenant-signature"), expected);
		calls.push(JSON.parse(String(init.body)));
		return Response.json({ data: { enabled: true, allowed: calls.length !== 1, scheduleId: 11 } });
	});
	await assert.rejects(prepareCrmWindow("infotec", 4, 7, when, last), /horário/);
	const target = await prepareCrmWindow("infotec", 4, 7, when, last);
	assert.equal(target.scheduledAt, "2026-12-15T22:15:00");
	assert.equal(target.expectedCompleted, false);
	assert.equal(target.expectedScheduledAt, "2026-12-14T12:20:00");
	assert.equal(target.expectedOperatorId, 7);
	await assert.rejects(prepareCrmWindow("infotec", 4, 7, when, { ...last, originalDate: "invalid" }), /original/);
	await writeCrmWindow("infotec", target);
	assert.deepEqual(calls[2], { operation: "crm.schedule.whatsapp", ...target });
	mock.mock.mockImplementation(async () => { throw new Error("offline"); });
	await assert.rejects(writeCrmWindow("infotec", target), /Monitoria/);
	assert.equal(mock.mock.callCount(), 4);
	process.env["ADMIN_ENVIRONMENT"] = "production";
	assert.equal(crmWindowEnabled("infotec"), false);
});
