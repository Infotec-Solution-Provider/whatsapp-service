import assert from "node:assert/strict";
import { test } from "node:test";
import { MetaChannels } from "./meta-channels.service";
import { MetaManagementGraph } from "./meta-management.graph";
import type { DatabaseClient } from "./prisma.service";

const draft = { name: "Loja", accountId: "111", phoneId: "222", token: "fake", isActive: true };
function fixture() {
	const rows: Record<string, unknown>[] = [];
	const credentials: string[] = [];
	const reloads: number[] = [];
	const state = { status: "CONNECTED", shared: false, failReload: false };
	type Fields = Record<string, unknown>;
	const wppClient = {
		findMany: async ({ where, select }: { where: Fields; select: Fields }) => {
			assert.deepEqual(where, { instance: "a", type: "WABA", id: { not: 88 } });
			return rows.map(row => Object.fromEntries(Object.keys(select).map(key => [key, row[key]])));
		},
		findFirst: async ({ where }: { where: Fields }) => rows.find(row => {
			if (row["instance"] !== where["instance"]) return false;
			if (where["OR"]) return row["id"] !== (where["id"] as { not: number } | undefined)?.not &&
				(where["OR"] as Fields[]).some(filter => Object.entries(filter).every(([key,value]) => row[key] === value));
			return row["id"] === where["id"] && where["type"] === row["type"];
		}) ?? null,
		create: async ({ data }: { data: Fields }) => { rows.push({ ...data, id: 1 }); return { id: 1 }; },
		update: async ({ data }: { data: Fields }) => Object.assign(rows[0]!, data)
	};
	const db = { wppClient, $transaction: (fn: (tx: unknown) => unknown) => fn({ wppClient }) };
	const service = new MetaChannels(db as unknown as DatabaseClient, async () => 88,
		async () => new Set(state.shared ? ["111"] : []),
		async (instance, id) => {
			assert.equal(instance, "a");
			reloads.push(id);
			if (state.failReload) throw new Error();
		},
		token => new MetaManagementGraph(token, async input => {
			assert.ok(String(input).includes("/111/phone_numbers?"));
			credentials.push(token);
			return Response.json({ data: [{ id: "222", display_phone_number: "+55 11 99999-9999", status: state.status }] });
		}));
	return { service, rows, credentials, reloads, state };
}

test("cadastro usa a sessão e o número da Meta, preserva e troca o token sem devolvê-lo", async () => {
	const { service, credentials, reloads } = fixture();
	assert.deepEqual(await service.save("a", null, { ...draft, instance: "b", type: "REMOTE", phone: "1" }), { id: 1, applied: true });
	assert.deepEqual(await service.list("a"), [{ id: 1, name: "Loja", phone: "5511999999999",
		isActive: true, WABAAccountId: "111", WABAPhoneId: "222" }]);
	await service.save("a", 1, { ...draft, name: "Matriz", token: undefined });
	await service.save("a", 1, { ...draft, token: "new" });
	await service.save("a", 1, { ...draft, token: undefined });
	await service.save("a", 1, { ...draft, token: undefined, isActive: false });
	assert.deepEqual(credentials, ["fake", "fake", "new", "new"]);
	assert.deepEqual(reloads, [1,1,1,1,1]);
});

test("bloqueia vínculos reservados, duplicados, de outra empresa ou incompatíveis", async () => {
	const { service, state, reloads } = fixture();
	await assert.rejects(service.save("a", null, { ...draft, token: undefined }), /token/);
	await assert.rejects(service.save("a", null, { ...draft, accountId: "../" }), /IDs/);
	await assert.rejects(service.save("a", null, { ...draft, phoneId: "123" }), /localizado/);
	state.shared = true;
	await assert.rejects(service.save("a", null, draft), /indisponível/);
	state.shared = false;
	await service.save("a", null, draft);
	await assert.rejects(service.save("a", null, { ...draft, name: "Outra" }), /indisponível/);
	await assert.rejects(service.save("b", 1, draft), /indisponível/);
	await assert.rejects(service.save("a", 88, draft), /indisponível/);
	await assert.rejects(service.save("a", 1, { ...draft, accountId: "123" }), /novo canal/);
	assert.deepEqual(reloads, [1]);
});

test("número pendente só permite cadastro inativo e informa falha de recarga após gravar", async () => {
	const { service, state } = fixture();
	state.status = "PENDING";
	await assert.rejects(service.save("a", null, draft), /inativo/);
	state.failReload = true;
	assert.deepEqual(await service.save("a", null, { ...draft, isActive: false }), { id: 1, applied: false });
});
