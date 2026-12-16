import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import "express-async-errors";
import { currentDatabaseTenant } from "../utils/database-tenant-context";

async function main() {
	const auth = require.resolve("../services/auth.service");
	const report = require.resolve("../services/active-users-report.service");
	const calls: Array<[string, string | undefined, string | undefined]> = [];
	require.cache[auth] = { exports: { __esModule: true, default: { fetchSessionData: async (token: string) => {
		if (token === "Bearer bad") throw new Error("invalid");
		return {
			instance: token === "Bearer other" ? "other" : "nunes",
			role: token === "Bearer user" ? "USER" : "ADMIN"
		};
	} } } } as NodeModule;
	require.cache[report] = { exports: { activeUsersReport: async (instance: string, to?: Date, from?: Date) => {
		await new Promise(resolve => setImmediate(resolve));
		assert.equal(currentDatabaseTenant(), instance);
		calls.push([instance, from?.toISOString(), to?.toISOString()]);
		return { users: [{ name: instance }] };
	} } } as NodeModule;
	const { createActiveUsersReportRouter } = require("./active-users-report.controller") as typeof import("./active-users-report.controller");
	const app = express(); app.use(createActiveUsersReportRouter());
	const server = app.listen(0, "127.0.0.1");
	try {
		await once(server, "listening");
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/whatsapp/reports/active-users`;
		const get = (token?: string, instance?: string, search = "") => fetch(url + search, { headers: { ...(token ? { Authorization: token } : {}), ...(instance ? { "X-CRM-Instance": instance } : {}) } });
		assert.equal((await get()).status, 401);
		assert.equal((await get("Bearer bad")).status, 401);
		assert.equal((await get("Bearer user")).status, 403);
		assert.equal((await get("Bearer other", "nunes")).status, 409);
		for (const search of [
			"?startDate=2026-11-01",
			"?startDate=2026-02-29&endDate=2026-03-01",
			"?startDate=2026-11-02&endDate=2026-11-01",
			"?startDate=2026-11-01&startDate=2026-11-02&endDate=2026-11-03",
		]) assert.equal((await get("Bearer other", "other", search)).status, 400);
		assert.deepEqual(calls, []);
		const response = await get("Bearer other", "other");
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("cache-control"), "no-store");
		assert.equal((await get("Bearer allowed", "nunes", "?startDate=2026-11-30&endDate=2026-11-30")).status, 200);
		assert.equal((await get("Bearer other", "other", "?startDate=2018-11-04&endDate=2018-11-04")).status, 200);
		assert.deepEqual(calls, [
			["other", undefined, undefined],
			["nunes", "2026-11-30T03:00:00.000Z", "2026-12-01T02:59:59.999Z"],
			["other", "2018-11-04T03:00:00.000Z", "2018-11-05T01:59:59.999Z"],
		]);
	} finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
