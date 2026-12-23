import assert from "node:assert/strict";
import { test } from "node:test";
import type { Request, Response } from "express";
import { withDatabaseTenant } from "../utils/database-tenant-context";

test("o arquivo é da conta e da versão, inclusive quando o nome é reutilizado", async t => {
	const saved = { accountId: "123", templateId: "900", language: "pt_BR" };
	const references = [saved];
	const database = {
		$queryRawUnsafe: async (_sql: string, tenant: string, name: string) => {
			assert.equal(tenant, "empresa");
			assert.equal(name, "aviso");
			return references;
		},
		wppClient: { findFirst: async ({ where }: { where: { instance: string; id: number } }) => {
			assert.equal(where.instance, "empresa");
			if (where.id === 50) return null;
			return { id: where.id, type: "WABA", isActive: true, WABAToken: "fixture", WABAAccountId: where.id < 3 ? "123" : "456" };
		} }
	};
	for (const [path, exports] of [
		["../services/prisma.service", { __esModule: true, default: database }],
		["../services/meta-template-selection.service", {
			selectableWabaTemplates: async (_instance: string, account: string, _token: string, mode: string) => {
				assert.equal(mode, "manual");
				return [{ raw: { id: account === "123" ? "901" : "902" }, language: "pt_BR" }];
			}
		}]
	] as const) {
		const key = require.resolve(path);
		const original = require.cache[key];
		require.cache[key] = { exports, loaded: true } as NodeModule;
		t.after(() => { if (original) require.cache[key] = original; else delete require.cache[key]; });
	}
	const { templateAvailability } = require("./meta-template-availability.controller") as typeof import("./meta-template-availability.controller");
	const check = async (params: Record<string, string>) => {
		const req = { session: { instance: "empresa" }, query: { name: "aviso", language: "pt_BR", instance: "outra", ...params } } as unknown as Request;
		let body: unknown;
		const res = { set() { return this; }, json(value: unknown) { body = value; } } as unknown as Response;
		await withDatabaseTenant("empresa", () => templateAvailability(req, res));
		return body;
	};
	for (const channelId of ["1", "2"]) {
		assert.deepEqual(await check({ channelId, templateId: "900" }), { instance: "empresa", archived: true });
		assert.deepEqual(await check({ channelId, templateId: "901" }), {
			instance: "empresa", archived: false, templateId: "901", accountId: "123"
		});
	}
	assert.deepEqual(await check({ channelId: "3", templateId: "902" }), {
		instance: "empresa", archived: false, templateId: "902", accountId: "456"
	});
	assert.deepEqual(await check({ channelId: "3", templateId: "901" }), { instance: "empresa", archived: false, unavailable: true });
	assert.deepEqual(await check({ savedId: "900" }), { instance: "empresa", archived: true });
	assert.deepEqual(await check({ savedId: "902" }), { instance: "empresa", archived: false });
	await assert.rejects(check({ channelId: "50", templateId: "900" }), /conta/);
	await assert.rejects(check({ channelId: "1,2", templateId: "900" }), /inval|invál/);
});
