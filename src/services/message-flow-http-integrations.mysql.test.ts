import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PrismaClient } from "@prisma/client";
import mysql, { type Pool } from "mysql2/promise";
import { createTenantSqlRouter } from "../tenant-sql/router";
import type { DatabaseClient } from "./prisma.service";

require.cache[require.resolve("./prisma.service")] = { exports: { __esModule: true, default: {} } } as NodeModule;
const { FlowHttpIntegrationError, MessageFlowHttpIntegrations } = require("./message-flow-http-integrations") as typeof import("./message-flow-http-integrations");

const port = Number(process.env["FLOW_HTTP_TEST_MYSQL_PORT"] || "13418");
assert(Number.isSafeInteger(port) && port > 1024 && port < 65536);
const endpoint = "https://integracao.example/consulta";
const input = {
	name: "Cadastro", url: endpoint, method: "GET", authMode: "apiKey",
	parameters: [{ name: "customerId", required: true }], credential: "fixture-token"
};
const env = {
	WHATSAPP_FLOW_HTTP_ALLOWED_ENDPOINTS: JSON.stringify({
		alpha: [{ url: endpoint, method: "GET" }], beta: [{ url: endpoint, method: "GET" }]
	}),
	WHATSAPP_FLOW_HTTP_CREDENTIAL_KEYS: JSON.stringify({ active: "v1", keys: { v1: "01".repeat(32) } })
};

async function main() {
	const options = { host: "127.0.0.1", port, user: "root", password: "" };
	const admin = await mysql.createConnection(options);
	const base = "flow_http_qa_" + randomBytes(6).toString("hex");
	const created: string[] = [];
	const pools = new Map<string, Pool>();
	let client: PrismaClient | undefined;
	try {
		for (const owner of ["central", "alpha", "beta"]) {
			const schema = base + "_" + owner;
			assert.match(schema, /^flow_http_qa_[a-f0-9]{12}_(central|alpha|beta)$/);
			await admin.query("CREATE DATABASE " + schema);
			created.push(schema);
			await admin.changeUser({ database: schema });
			const path = owner === "central" ? "prisma/migrations/20261209120000_message_flow_http_integrations/migration.sql"
				: "prisma/tenant-sql/20261209120000_message_flow_http_integrations.sql";
			const ddl = readFileSync(resolve(path), "utf8");
			await admin.query(ddl);
			await admin.query(ddl);
			if (owner !== "central") pools.set(owner, mysql.createPool({ ...options, database: schema, timezone: "Z" }));
		}
		client = new PrismaClient({ datasources: { db: { url: "mysql://root@127.0.0.1:" + port + "/" + base + "_central" } } });
		const native = createTenantSqlRouter(pools) as DatabaseClient;
		for (const db of [client, native]) {
			const service = new MessageFlowHttpIntegrations(db, env, async request => {
				assert.deepEqual(request.authorization, { header: "X-API-Key", value: "fixture-token" });
				assert.deepEqual(request.parameters, { customerId: 42 });
				return { contract: "active" };
			});
			const alpha = await service.create("alpha", input);
			assert.deepEqual((await service.list("alpha")).integrations, [alpha]);
			assert.deepEqual((await service.list("beta")).integrations, []);
			assert.deepEqual(await service.lookup("alpha", alpha.id, { customerId: 42 }), { contract: "active" });
			const beta = await service.create("beta", { ...input, name: "Outra empresa" });
			if (db === native) assert.equal(beta.id, alpha.id);
			assert.deepEqual((await service.list("beta")).integrations, [beta]);
			assert.deepEqual((await service.update("alpha", alpha.id, { enabled: false, name: "Desativada" })).enabled, false);
			await assert.rejects(service.lookup("alpha", alpha.id, { customerId: 42 }), error =>
				error instanceof FlowHttpIntegrationError && error.code === "HTTP_INTEGRATION_DISABLED");
			const stored = await db.messageFlowHttpIntegration.findFirst({ where: { id: alpha.id, instance: "alpha" } });
			assert(stored?.credential?.startsWith("v1."));
			assert.equal(stored?.credential?.includes(input.credential), false);
			assert.equal(stored?.name, "Desativada");
		}
	} finally {
		try {
			await Promise.all([client?.$disconnect(), ...[...pools.values()].map(pool => pool.end())]);
		} finally {
			try { for (const schema of created) await admin.query("DROP DATABASE " + schema); }
			finally { await admin.end(); }
		}
	}
}

main().catch(error => { console.error(error); process.exitCode = 1; });
