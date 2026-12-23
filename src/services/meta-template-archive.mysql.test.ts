import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import mysql from "mysql2/promise";
import { PrismaClient } from "@prisma/client";
import { createTenantSqlRouter } from "../tenant-sql/router";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import type { DatabaseClient } from "./prisma.service";

const port = Number(process.env["META_TEMPLATE_VARIABLES_MYSQL_PORT"]);

test("archive persists by tenant, account and ID in central and tenant MySQL, without crossing scopes", { skip: !port }, async () => {
	assert.ok(port > 1024 && port !== 3306 && port !== 3307);
	const schema = "meta_archives_test_" + randomUUID().replaceAll("-", "");
	const config = { host: "127.0.0.1", port, user: "root", password: "", timezone: "Z" };
	const admin = await mysql.createConnection(config);
	const pool = mysql.createPool({ ...config, database: schema });
	const client = new PrismaClient({ datasourceUrl: `mysql://root@127.0.0.1:${port}/${schema}` });
	const tenant = createTenantSqlRouter(new Map([["one", pool], ["two", pool]])) as unknown as DatabaseClient;
	const dbPath = require.resolve("./prisma.service");
	const previous = require.cache[dbPath];
	let current = tenant;
	try {
		await admin.query("CREATE DATABASE " + schema);
		const migration = "20261222230000_meta_template_archives";
		await pool.query(await readFile(`prisma/tenant-sql/${migration}.sql`, "utf8"));
		await pool.query(await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8"));
		require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
			__esModule: true, get default() { return current; }
		} } as NodeModule;
		const service = require("./meta-template-archive.service") as typeof import("./meta-template-archive.service");
		const template = { id: "145", name: "lembrete", language: "pt_BR" };
		for (const db of [tenant, client]) {
			current = db;
			assert.equal((await service.loadLocalArchives("one", "170")).size, 0);
			await service.saveArchive("one", "170", template, "local", 1);
			await service.saveArchive("one", "170", template, "meta", 1);
			await service.saveArchive("one", "170", template, "local", 2);
			const saved = await service.loadArchiveState("one", "170");
			assert.ok(saved.local.get(template.id)?.archivedAt);
			assert.ok(saved.meta.get(template.id));
			assert.equal((await service.loadLocalArchives("two", "170")).size, 0);
			assert.equal((await service.loadLocalArchives("one", "171")).size, 0);
			assert.deepEqual(await service.listLocalArchivesByName("one", template.name, null),
				[{ accountId: "170", templateId: template.id, language: template.language }]);
			assert.deepEqual(await service.listLocalArchivesByName("one", template.name, "fr"), []);
			await assert.rejects(withDatabaseTenant("two", () => service.removeArchive("one", "170", template.id, "both")), { status: 403 });
			await service.removeArchive("one", "170", template.id, "local");
			assert.equal((await service.loadArchiveState("one", "170")).meta.size, 1);
			assert.equal((await service.loadLocalArchives("one", "170")).size, 0);
			await service.removeArchive("one", "170", template.id, "both");
			assert.equal((await service.loadArchiveState("one", "170")).meta.size, 0);
			// Leave a row in each table so that the second run detects incorrect physical mapping.
			await service.saveArchive("one", "170", template, "local", 1);
		}
	} finally {
		if (previous) require.cache[dbPath] = previous;
		else delete require.cache[dbPath];
		await client.$disconnect();
		await pool.end();
		await admin.query("DROP DATABASE IF EXISTS " + schema);
		await admin.end();
	}
});
