import "express-async-errors";
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import express, { type ErrorRequestHandler } from "express";
import { handleRequestError } from "@rgranatodutra/http-errors";
import type { Pool } from "mysql2/promise";
import { createTenantSqlRouter } from "../tenant-sql/router";

test("the agent trigger catalog is token-only and reads only names and IDs from the requested tenant", async (t) => {
	const token = "fixture-service-token";
	const previousToken = process.env["INTERNAL_SERVICE_TOKEN"];
	t.after(() => {
		if (previousToken === undefined) delete process.env["INTERNAL_SERVICE_TOKEN"];
		else process.env["INTERNAL_SERVICE_TOKEN"] = previousToken;
	});

	const reads: Array<{ tenant: string; table: string }> = [];
	const pool = (tenant: string, id: number) => ({
		getConnection: async () => ({
			execute: async ({ sql, values }: { sql: string; values: unknown[] }) => {
				const normalizedSql = sql.trim().replace(/\s+/g, " ");
				const table = /FROM `wpp_runtime_(clients|sectors)`/.exec(normalizedSql)?.[1];
				assert.ok(table, normalizedSql);
				assert.equal(normalizedSql, `SELECT id, name FROM \`wpp_runtime_${table}\` WHERE instance = ? AND id > 0 ORDER BY name, id`);
				assert.deepEqual(values, [tenant]);
				reads.push({ tenant, table });
				const name = table === "clients" ? "Canal" : "Setor";
				return [[{ id, name: tenant === "beta" && table === "clients" ? " " : `${name} ${tenant}` }], []];
			},
			release: () => undefined
		})
	}) as unknown as Pool;

	const db = createTenantSqlRouter(new Map([["acme", pool("acme", 10)], ["beta", pool("beta", 20)]]));
	const filename = require.resolve("../services/prisma.service");
	const cached = require.cache[filename];
	require.cache[filename] = { exports: { __esModule: true, default: db }, loaded: true } as NodeModule;
	t.after(() => { if (cached) require.cache[filename] = cached; else delete require.cache[filename]; });

	const controller = (require("./sectors.controller") as typeof import("./sectors.controller")).default;
	const server = express()
		.use(controller.router)
		.use(handleRequestError as unknown as ErrorRequestHandler)
		.listen(0, "127.0.0.1");
	t.after(() => server.close());
	await once(server, "listening");
	const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/internal/whatsapp/agent-trigger-options`;
	const headers = { "X-Internal-Service-Token": token };

	delete process.env["INTERNAL_SERVICE_TOKEN"];
	assert.equal((await fetch(url + "?instance=acme", { headers })).status, 403);
	process.env["INTERNAL_SERVICE_TOKEN"] = token;
	assert.equal((await fetch(url + "?instance=acme")).status, 403);
	assert.equal((await fetch(url + "?instance=acme", { headers: { "X-Internal-Service-Token": "invalid" } })).status, 403);
	assert.equal((await fetch(url, { headers })).status, 400);
	assert.equal((await fetch(url + "?instance=acme&instance=beta", { headers })).status, 400);
	assert.equal((await fetch(url + "?instance=acme%2Fbeta", { headers })).status, 400);
	assert.deepEqual(reads, []);

	const acme = await fetch(url + "?instance=acme", { headers });
	assert.equal(acme.status, 200);
	assert.deepEqual((await acme.json()).data, {
		channels: [{ id: 10, name: "Canal acme" }],
		sectors: [{ id: 10, name: "Setor acme" }]
	});
	assert.deepEqual(reads, [{ tenant: "acme", table: "clients" }, { tenant: "acme", table: "sectors" }]);

	const beta = await fetch(url + "?instance=beta", { headers });
	assert.equal(beta.status, 200);
	assert.deepEqual((await beta.json()).data, {
		channels: [{ id: 20, name: "Canal #20" }],
		sectors: [{ id: 20, name: "Setor beta" }]
	});
	assert.deepEqual(reads.slice(2), [{ tenant: "beta", table: "clients" }, { tenant: "beta", table: "sectors" }]);
});
