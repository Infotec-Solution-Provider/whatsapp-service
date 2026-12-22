import assert from "node:assert/strict";
import { test } from "node:test";
import { Prisma, type Parameter } from "@prisma/client";
import { BadRequestError, ConflictError, UnauthorizedError } from "@rgranatodutra/http-errors";
import db from "./prisma.service";
import { startChatCardSettings as settings } from "./start-chat-card-settings.service";
import { startChatCardModels } from "./start-chat-cards.models";

const session = { instance: "alpha", userId: 7, role: "ATIVO", sectorId: 2, name: "Ana" };
const admin = { ...session, userId: 15, role: "ADMIN" };
const supervisor = { ...admin, role: "SUPERVISOR" };
const initial = { model: null, allowPersonal: null };
const company = { model: "timeline", allowPersonal: true };
const enable = { scope: "INSTANCE", previous: initial, value: company };
const choose = { scope: "USER", previous: null, value: "purchases" };

type Filter = Record<string, unknown>;
type Query = { where: Filter };
function matches(row: Parameter, where: Filter): boolean {
	return Object.entries(where).every(([key, value]) => {
		if (key === "OR") return (value as Filter[]).some(branch => matches(row, branch));
		if (key === "key" && typeof value === "object") return (value as { in: string[] }).in.includes(row.key);
		return row[key as keyof Parameter] === value;
	});
}

function fixture(t: import("node:test").TestContext) {
	const rows: Parameter[] = [];
	const sectors = [
		{ id: 2, name: "Comercial", instance: "alpha" },
		{ id: 3, name: "Suporte", instance: "alpha" },
		{ id: 4, name: "Outro", instance: "beta" }
	];
	let id = 0;
	const parameter = {
		async findMany({ where }: Query) { return rows.filter(row => matches(row, where)); },
		async findFirst({ where }: Query) { return rows.find(row => matches(row, where)); },
		async create({ data }: { data: Omit<Parameter, "id"> }) { rows.push({ ...data, id: ++id }); },
		async updateMany({ where, data }: Query & { data: { value: string } }) {
			for (const row of rows) if (matches(row, where)) row.value = data.value;
		},
		async deleteMany({ where }: Query) {
			for (let i = rows.length - 1; i >= 0; i--) if (matches(rows[i]!, where)) rows.splice(i, 1);
		}
	};
	const wppSector = {
		async findMany({ where }: Query) {
			return sectors.filter(s => s.instance === where["instance"] && (!("id" in where) || s.id === where["id"]))
				.map(({ id, name }) => ({ id, name }));
		}
	};
	const original = { $transaction: db.$transaction, sectors: db.wppSector.findMany, parameters: db.parameter.findMany };
	t.after(() => {
		Object.assign(db, { $transaction: original.$transaction });
		Object.assign(db.parameter, { findMany: original.parameters });
		Object.assign(db.wppSector, { findMany: original.sectors });
	});
	Object.assign(db.parameter, { findMany: parameter.findMany });
	Object.assign(db.wppSector, wppSector);
	Object.assign(db, {
		$transaction: (run: (tx: unknown) => unknown, options: { isolationLevel: string }) => {
			assert.equal(options.isolationLevel, Prisma.TransactionIsolationLevel.Serializable);
			return run({ parameter, wppSector });
		}
	});
	return rows;
}

test("uses the effective policy per key and restores the saved preference after a temporary lock", async t => {
	const rows = fixture(t);
	assert.deepEqual(await settings.get(session), {
		model: "team", defaultModel: "team", allowPersonal: false, preference: null
	});
	await assert.rejects(settings.save(session, choose), UnauthorizedError);
	const saved = await settings.save(supervisor, enable);
	assert.deepEqual(saved.management?.sectors.map(s => s.id), [2, 3]);
	assert.equal((await settings.get(session)).model, "timeline");
	assert.equal((await settings.save(session, choose)).model, "purchases");
	const target = { scope: "SECTOR", sectorId: 2 };
	const blocked = { model: null, allowPersonal: false };
	await settings.save(admin, { ...target, previous: initial, value: blocked });
	assert.deepEqual(await settings.get(session), {
		model: "timeline", defaultModel: "timeline", allowPersonal: false, preference: null
	});
	assert.equal((await settings.get({ ...session, sectorId: 3 })).model, "purchases");
	await assert.rejects(settings.save(session, { scope: "USER", previous: "purchases", value: null }), UnauthorizedError);
	assert.equal(rows.filter(row => row.scope === "USER").length, 1);
	const different = { model: "agenda", allowPersonal: null };
	await settings.save(admin, { ...target, previous: blocked, value: different });
	assert.deepEqual(await settings.get(session), {
		model: "purchases", defaultModel: "agenda", allowPersonal: true, preference: "purchases"
	});
	assert.equal((await settings.get({ ...session, userId: 19 })).model, "agenda");
	assert.equal((await settings.save(session, { scope: "USER", previous: "purchases", value: null })).model, "agenda");
	await settings.save(supervisor, { ...target, previous: different, value: initial });
	assert.equal((await settings.get(session)).model, "timeline");
	assert.equal(rows.filter(row => row.scope !== "INSTANCE").length, 0);
});

test("limits edits to the actor and their company, checks both management roles and rejects stale edits", async t => {
	const rows = fixture(t);
	await assert.rejects(settings.save(session, enable), UnauthorizedError);
	await assert.rejects(settings.save({ ...admin, impersonatorId: 3 }, enable), UnauthorizedError);
	await assert.rejects(settings.save(admin, { ...enable, scope: "SECTOR", sectorId: 4 }), BadRequestError);
	await settings.save(admin, enable);
	await assert.rejects(settings.save(admin, enable), ConflictError);
	await settings.save(session, choose);
	await assert.rejects(settings.save(session, { ...choose, value: "profile" }), ConflictError);
	await assert.rejects(settings.save({ ...session, impersonatorId: 9 }, choose), UnauthorizedError);
	assert.equal((await settings.get({ ...session, instance: "beta", sectorId: 4 })).model, "team");
	assert.equal((await settings.get({ ...session, userId: 8 })).preference, null);
	assert.equal((await settings.get({ ...admin, impersonatorId: 3 })).management, undefined);
	assert.equal(rows.length, 3);
	assert.ok(rows.every(row => row.instance === "alpha"));
});

test("accepts all ten models, never accepts a user or company override in the request", async t => {
	fixture(t);
	await settings.save(supervisor, enable);
	for (const request of [
		null, { ...choose, userId: 3 }, { ...choose, instance: "beta" }, { ...choose, sectorId: 2 },
		{ ...choose, value: "unknown" }, { ...choose, previous: undefined },
		{ ...enable, scope: "SECTOR" }, { ...enable, scope: "SECTOR", sectorId: -2 },
		{ ...enable, value: { model: "compact", allowPersonal: "true" } },
		{ ...enable, value: { ...company, key: "other" } }
	]) await assert.rejects(settings.save(admin, request), BadRequestError);
	assert.equal(startChatCardModels.length, 10);
	let previous: string | null = null;
	for (const model of startChatCardModels) {
		const saved = await settings.save(session, { scope: "USER", previous, value: model });
		assert.equal(saved.model, model);
		previous = model;
	}
});
