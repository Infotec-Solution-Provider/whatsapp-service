import assert from "node:assert/strict";
import test from "node:test";
import type { SessionData } from "../sdk-local/types/auth.types";
import { MetaManagementGraph } from "./meta-management.graph";
import { parseMetaTemplateFilters, parseTemplateAction } from "./meta-management.validation";

const session = { instance: "tenant-a", userId: 15 } as SessionData;
const version = { id: "990", name: "lembrete", language: "pt_BR", status: "APPROVED", category: "UTILITY", body: "Aviso", rejectionReason: null };
const french = { ...version, id: "991", language: "fr" };
const other = { ...version, id: "992", language: "es", status: "ARCHIVED" };
const removals: string[] = [];
const rows = new Map<string, { templateId: string; name: string; scope: string; language: string; archivedAt: Date }>();
let dependencies: { confirmed: string[]; possible: string[] } = { confirmed: [], possible: [] };
const database = {
	async $queryRawUnsafe(_sql: string, instance: string, account: string) {
		return [...rows.entries()].filter(([id]) => id.startsWith(instance + "-" + account + "-")).map(([, row]) => row);
	},
	async $executeRawUnsafe(sql: string, instance: string, account: string, templateId: string, scope: string, name: string, language: string) {
		const prefix = [instance, account, templateId].join("-") + "-";
		if (sql.includes("INSERT INTO")) rows.set(prefix + scope, { templateId, name, language, scope, archivedAt: new Date() });
		else if (scope === "both") {
			rows.delete(prefix + "local");
			rows.delete(prefix + "meta");
		} else rows.delete(prefix + scope);
	}
};

const stubs = new Map<string, NodeModule | undefined>();
function stub(name: string, exports: unknown) {
	const id = require.resolve(name);
	stubs.set(id, require.cache[id]);
	require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
}
stub("./prisma.service", { __esModule: true, default: database });
stub("./meta-template-dependencies.service", { findTemplateDependencies: async () => dependencies });
const { managedTemplates, templateImpact, applyTemplateAction } = require("./meta-template-management") as typeof import("./meta-template-management");
for (const [id, old] of stubs) {
	if (old) require.cache[id] = old;
	else delete require.cache[id];
}

function account() {
	let all = [{ ...version }, french, other];
	const graph = new MetaManagementGraph("fixture", async (input, init) => {
		const url = new URL(input.toString());
		const status = url.searchParams.get("status");
		if (init?.method === "DELETE") {
			assert.equal(url.searchParams.get("hsm_id"), version.id);
			assert.equal(url.searchParams.get("name"), version.name);
			removals.push(version.id);
			all = all.filter(row => row.id !== version.id);
			return Response.json({ success: true });
		}
		if (init?.method === "POST") {
			const archive = url.pathname.endsWith("/archive");
			all[0]!.status = archive ? "ARCHIVED" : "APPROVED";
			return Response.json({ [archive ? "archived_templates" : "unarchived_templates"]: [version.id] });
		}
		const filtered = all.filter(row => status ? row.status === status : row.status !== "ARCHIVED");
		return Response.json({ data: filtered });
	});
	return { graph, accountId: "30", channels: [{ id: 7, name: "Vendas", phone: null }, { id: 9, name: "Financeiro", phone: null }], pricingOnly: false };
}

test("validates the version, the action, filters and explicit acknowledgement", () => {
	for (const id of ["", "0", "1/4", null, "1e6", "9999999999999999999999999999999999"]) {
		assert.throws(() => parseTemplateAction(id, { ...version, action: "delete" }), { status: 400 });
	}
	assert.throws(() => parseTemplateAction(version.id, { ...version, action: "delete-all" }), { status: 400 });
	assert.throws(() => parseMetaTemplateFilters({ view: "all" }), { status: 400 });
	assert.equal(parseTemplateAction(version.id, { ...version, action: "delete", acceptPossible: "true" }).acceptPossible, false);
});

test("local and Meta archives remain independent across numbers, accounts, tenants and languages", async () => {
	const target = account();
	const apply = async (action: string) => {
		const input = parseTemplateAction(version.id, { ...version, action });
		const preview = await templateImpact(session, target, input);
		assert.deepEqual(preview.channels.map(c => c.id), [7, 9]);
		await applyTemplateAction(session, target, { ...input, confirmation: preview.confirmation });
	};
	const list = async (view: "active" | "archived", instance = session.instance, id = target.accountId) =>
		managedTemplates(instance, id, target.graph, { view });
	await apply("archive-local");
	assert.deepEqual((await list("active")).templates.map(x => x.id), [french.id]);
	assert.deepEqual((await list("archived")).templates.map(x => x.id), [version.id, other.id]);
	assert.equal((await list("archived")).nextCursor, null);
	assert.equal((await list("active", "tenant-b")).templates.length, 2);
	assert.equal((await list("active", session.instance, "31")).templates.length, 2);
	await apply("archive-meta");
	const both = await list("archived");
	assert.equal(both.templates.filter(x => x.id === version.id).length, 1);
	assert.ok(both.templates[0]?.metaArchivedAt && both.templates[0].localArchivedAt);
	await apply("restore-meta");
	assert.equal((await list("active")).templates.length, 1);
	await apply("restore-local");
	assert.equal((await list("active")).templates.length, 2);
	assert.equal(rows.size, 0);
});

test("a destructive operation rechecks the full impact and never uses stale confirmation", async () => {
	const target = account();
	const input = parseTemplateAction(version.id, { ...version, action: "delete" });
	await assert.rejects(templateImpact(session, { ...target, pricingOnly: true }, input), { status: 403 });
	await assert.rejects(applyTemplateAction(session, target, input), { status: 409 });
	const before = await templateImpact(session, target, input);
	dependencies = { confirmed: ["Ativo"], possible: ["Possível"] };
	await assert.rejects(applyTemplateAction(session, target, { ...input, acceptPossible: true, confirmation: before.confirmation }), { code: "META_TEMPLATE_IN_USE" });
	dependencies.confirmed = [];
	await assert.rejects(applyTemplateAction(session, target, { ...input, acceptPossible: true, confirmation: before.confirmation }), { code: "META_TEMPLATE_CHANGED" });
	const { confirmation } = await templateImpact(session, target, input);
	await assert.rejects(applyTemplateAction(session, target, { ...input, confirmation }), { code: "META_TEMPLATE_CONFIRM_USAGE" });
	assert.equal(removals.length, 0);
	await applyTemplateAction(session, target, { ...input, confirmation, acceptPossible: true });
	assert.deepEqual(removals, [version.id]);
	await assert.rejects(applyTemplateAction(session, target, { ...input, confirmation, acceptPossible: true }), { code: "META_TEMPLATE_CHANGED" });
	assert.deepEqual((await managedTemplates(session.instance, target.accountId, target.graph, {})).templates.map(x => x.id), [french.id]);
});
