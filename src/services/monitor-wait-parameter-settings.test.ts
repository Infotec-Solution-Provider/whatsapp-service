import "express-async-errors";
import assert from "node:assert/strict";
import express from "express";
import type { AddressInfo } from "node:net";
import { handleRequestError } from "@rgranatodutra/http-errors";
import prisma from "./prisma.service";
import auth from "./auth.service";
import instances from "./instances.service";
import parameters from "./parameters.service";
import settings from "./parameter-settings.service";
import controller from "../controllers/parameters.controller";

type Row = { id: number; scope: string; instance: string | null; sectorId: number | null; userId: number | null; key: string; value: string };
const warning = "monitor:wait_warning_minutes", critical = "monitor:wait_critical_minutes";
let rows: Row[] = [];
const matches = (row: Row, where: Record<string, any>): boolean => Object.entries(where).every(([key, value]) =>
	key === "OR" ? value.some((part: Record<string, any>) => matches(row, part)) : key === "key" && typeof value === "object" ? value.in.includes(row.key) : row[key as keyof Row] === value);
const delegate = {
	findMany: async ({ where }: { where: Record<string, any> }) => rows.filter(row => matches(row, where)),
	deleteMany: async ({ where }: { where: Record<string, any> }) => { rows = rows.filter(row => !matches(row, where)); },
	updateMany: async ({ where, data }: { where: Record<string, any>; data: { value: string } }) => { rows.forEach(row => { if (matches(row, where)) row.value = data.value; }); },
	create: async ({ data }: { data: Omit<Row, "id"> }) => { rows.push({ id: Math.max(0, ...rows.map(row => row.id)) + 1, ...data }); }
};
Object.assign(prisma.parameter, { findMany: delegate.findMany });
Object.assign(prisma, { $transaction: async (run: (tx: any) => Promise<unknown>) => {
	const prior = structuredClone(rows);
	try { return await run({ parameter: delegate }); } catch (error) { rows = prior; throw error; }
} });
Object.assign(prisma.wppSector, {
	findFirst: async ({ where }: { where: { instance: string; id: number } }) => where.instance === "infotec" && where.id === 11 ? { id: 11, name: "Fixture" } : null,
	findMany: async ({ where }: { where: { instance: string } }) => where.instance === "infotec" ? [{ id: 11, name: "Fixture" }] : []
});
Object.assign(instances, { executeQuery: async (instance: string, sql: string, values: unknown[]) => {
	assert(!sql.includes("SELECT *"), "target search cannot expose credentials");
	return instance === "infotec" && (!sql.includes("WHERE CODIGO = ?") || values[0] === 7)
		? [{ CODIGO: 7, NOME: "Fixture", SETOR: 11, ATIVO: "SIM" }] : [];
} });
Object.assign(auth, { fetchSessionData: async (token: string) => ({ instance: "infotec", userId: 7, sectorId: 11, role: token === "admin" ? "ADMIN" : "USER" }) });
const change = (key: string, value: string | null, previousValue: string | null = null) => ({ key, value, previousValue });

async function run() {
	const initial = await settings.get("infotec");
	assert.deepEqual(initial.catalog.map(field => field.key), [warning, critical]);
	assert.equal(initial.inherited[warning]!.value, "30");
	assert.equal(initial.inherited[critical]!.value, "1440");
	assert.equal((await parameters.getSessionParams({ instance: "infotec", sectorId: 11, userId: 7 }))[critical], "1440");
	for (const value of ["0", "-1", "0.5", "525601", "Infinity"]) await assert.rejects(settings.save("infotec", { changes: [change(warning, value)] }), /intervalo/);
	await assert.rejects(settings.save("infotec", { changes: [change("feature_ai_enabled", "true")] }), /desconhecida/);
	await assert.rejects(settings.save("infotec", { changes: [change(warning, "1440")] }), /vermelho.*maior/);
	assert.equal(rows.length, 0, "invalid pair must roll back all writes");
	await settings.save("infotec", { changes: [change(warning, "60"), change(critical, "180")] });
	const sector = { scope: "SECTOR", sectorId: 11 }, user = { scope: "USER", userId: 7 };
	rows.push({ id: 99, scope: "SECTOR", instance: null, sectorId: 11, userId: null, key: warning, value: "500" });
	assert.equal((await settings.get("infotec", sector)).inherited[warning]!.value, "60");
	assert.equal((await settings.get("infotec", sector)).values[warning], null, "production does not read unbound legacy sector rows");
	await settings.save("infotec", { target: sector, changes: [change(warning, "90")] });
	await assert.rejects(settings.save("infotec", { target: sector, changes: [change(critical, "90")] }), /vermelho.*maior/);
	assert.equal((await settings.get("infotec", sector)).values[critical], null);
	await settings.save("infotec", { target: user, changes: [change(critical, "120")] });
	assert.equal((await parameters.getSessionParams({ instance: "infotec", sectorId: 11, userId: 7 }))[critical], "120");
	await assert.rejects(settings.save("infotec", { target: user, changes: [change(critical, "80", "120")] }), /vermelho.*maior/);
	await settings.save("infotec", { target: user, changes: [change(critical, null, "120")] });
	assert.equal((await parameters.getSessionParams({ instance: "infotec", sectorId: 11, userId: 7 }))[critical], "180");
	await settings.save("infotec", { target: sector, changes: [change(warning, null, "90")] });
	assert.equal(rows.find(row => row.id === 99)!.value, "500", "unbound legacy row is not modified");
	assert.equal((await parameters.getSessionParams({ instance: "infotec", sectorId: 11, userId: 7 }))[warning], "60");
	await assert.rejects(settings.get("infotec", { scope: "SECTOR", sectorId: 22 }), /Setor/);
	await assert.rejects(settings.get("infotec", { scope: "USER", userId: 999 }), /Usuário/);
	await assert.rejects(settings.save("infotec", { changes: [change(warning, "70")] }), /outra pessoa/);
	rows.push({ id: 100, scope: "INSTANCE", instance: "infotec", sectorId: null, userId: null, key: "feature_new_frontend_enabled", value: "true" });
	const app = express(); app.use(express.json()); app.use(controller.router); app.use(handleRequestError as unknown as express.ErrorRequestHandler);
	const server = app.listen(0, "127.0.0.1"); await new Promise<void>(resolve => server.once("listening", resolve));
	try {
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/whatsapp`;
		for (const path of ["parameter-settings", "parameter-settings/targets"]) {
			assert.equal((await fetch(`${base}/${path}`)).status, 401);
			assert.equal((await fetch(`${base}/${path}`, { headers: { Authorization: "operator" } })).status, 403);
		}
		for (const token of [undefined, "operator"]) assert.equal((await fetch(`${base}/parameter-settings`, { method: "PATCH", headers: token ? { Authorization: token } : {} })).status, token ? 403 : 401);
		const response = await fetch(`${base}/parameter-settings?instance=other`, { headers: { Authorization: "admin" } });
		assert.equal(response.status, 200); assert.equal(response.headers.get("cache-control"), "no-store");
		const body = await response.json() as any; assert.deepEqual(body.data.catalog.map((field: any) => field.key), [warning, critical]);
		assert.equal(body.data.target.name, "infotec"); assert.equal(body.data.values["feature_new_frontend_enabled"], undefined);
		const rejected = await fetch(`${base}/parameter-settings`, { method: "PATCH", headers: { Authorization: "admin", "Content-Type": "application/json" }, body: JSON.stringify({ changes: [change("feature_ai_enabled", "true")] }) });
		assert.equal(rejected.status, 400);
		const saved = await fetch(`${base}/parameter-settings`, { method: "PATCH", headers: { Authorization: "admin", "Content-Type": "application/json" }, body: JSON.stringify({ instance: "other", changes: [change(warning, "80", "60")] }) });
		assert.equal(saved.status, 200);
		assert.equal((await saved.json() as any).data.values[warning], "80");
		assert.equal(rows.filter(row => row.instance === "other").length, 0, "body tenant cannot redirect an authenticated save");
		const targets = await fetch(`${base}/parameter-settings/targets?scope=USER`, { headers: { Authorization: "admin" } });
		assert.equal(targets.status, 200); assert.equal((await targets.json() as any).data.users.length, 1);
		const session = await (await fetch(`${base}/session/parameters`, { headers: { Authorization: "admin" } })).json() as any;
		assert.equal(session.tenantPolicy, null, "modern native tenantPolicy contract remains intact");
		assert.equal(session.parameters[warning], "80"); assert.equal(session.parameters[critical], "180");
	} finally { await new Promise<void>(resolve => server.close(() => resolve())); }
	console.log("Monitor wait parameters production: exact two-key catalog, scope inheritance, numeric/pair validation, rollback, auth and tenantPolicy passed");
}
run().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => prisma.$disconnect());
