import assert from "node:assert/strict";
import { test } from "node:test";
import type { SessionData } from "../sdk-local";

type Row = Record<string, unknown>;
type Query = { where: Row; orderBy?: Record<string, string>[]; take?: number };
const orderValue = (value: unknown) => value instanceof Date ? value.getTime() : value;

function matches(row: Row, where: Row): boolean {
	return Object.entries(where).every(([key, filter]) => {
		if (key === "AND") return (filter as Row[]).every(part => matches(row, part));
		if (key === "OR") return (filter as Row[]).some(part => matches(row, part));
		const value = orderValue(row[key]);
		if (filter !== null && typeof filter === "object" && !(filter instanceof Date)) {
			const condition = filter as Row;
			if ("gt" in condition) return Number(value) > Number(condition["gt"]);
			if ("gte" in condition) return Number(value) >= Number(condition["gte"]);
			if ("in" in condition) return (condition["in"] as unknown[]).includes(value);
			if ("not" in condition) return value !== condition["not"];
			if ("startsWith" in condition) return (value as string).startsWith(condition["startsWith"] as string);
		}
		return value === orderValue(filter);
	});
}

const chatRows: Row[] = [], actionRows: Row[] = [], transferRows: Row[] = [], messageRows: Row[] = [];
let historyReads = 0;
let canReadWallet = false;
let transferReasonSetting: string | null = null;
const crmLookups: { sql: string; params: number[] }[] = [];

function delegate(rows: Row[], isHistory = false) {
	const queryRows = ({ where, orderBy = [], take }: Query) => {
		if (isHistory) historyReads++;
		const scoped = rows.filter(row => matches(row, where));
		return scoped.sort((a, b) => {
			for (const sort of orderBy) {
				const key = Object.keys(sort)[0]!;
				const order = (Number(a[key]) - Number(b[key])) * (sort[key] === "desc" ? -1 : 1);
				if (order) return order;
			}
			return 0;
		}).slice(0, take);
	};
	return {
		findFirst: async (query: Query) => queryRows({ ...query, take: 1 })[0] ?? null,
		findMany: async (query: Query) => queryRows(query)
	};
}

const saved = new Map<string, NodeModule | undefined>();
function stub(path: string, value: unknown) {
	const filename = require.resolve(path);
	saved.set(filename, require.cache[filename]);
	require.cache[filename] = {
		id: filename, filename, loaded: true, exports: { __esModule: true, default: value }
	} as NodeModule;
}

stub("./prisma.service", {
	wppChat: delegate(chatRows),
	async $queryRawUnsafe(sql: string, ...params: unknown[]) {
		assert.match(sql, /FROM chat_actions WHERE instance = \? AND chat_id = \?/);
		const [instance, chatId] = params.splice(0, 2);
		const actions = delegate(actionRows, true);
		if (sql.startsWith("SELECT id FROM")) {
			const [type, occurredAt] = params;
			return actions.findMany({ where: { instance, chatId, type, occurredAt }, take: 1 });
		}
		const match = /type IN \(([^)]*)\)/.exec(sql);
		assert.ok(match?.[1]);
		const types = params.splice(0, match[1].split(",").length);
		const and: Row[] = [];
		for (const _condition of sql.matchAll(/occurred_at >= \?/g)) and.push({ occurredAt: { gte: params.shift() } });
		if (sql.includes("OR (occurred_at = ? AND id > ?))")) {
			const [at, same, id] = params.splice(0, 3);
			and.push({ OR: [{ occurredAt: { gt: at } }, { occurredAt: same, id: { gt: id } }] });
		} else if (sql.includes("occurred_at > ?")) and.push({ occurredAt: { gt: params.shift() } });
		const [take] = params;
		assert.equal(typeof take, "number");
		assert.match(sql, /ORDER BY occurred_at ASC, id ASC LIMIT \?$/);
		return actions.findMany({ where: { instance, chatId, type: { in: types }, AND: and },
			orderBy: [{ occurredAt: "asc" }, { id: "asc" }], take: Number(take) });
	},
	wppChatTransferHistory: delegate(transferRows, true),
	wppMessage: delegate(messageRows, true),
	wppSector: delegate([{ instance: "demo", id: 4, name: "Financeiro" }, { instance: "other", id: 5, name: "Reservado" }])
});
stub("./parameters.service", { getTransferReason: async () => transferReasonSetting });
stub("./wallets.service", {
	getUserWallets: async () => canReadWallet ? [{ id: 9 }] : []
});
stub("./instances.service", {
	executeQuery: async (instance: string, sql: string, params: number[]) => {
		assert.equal(instance, "demo");
		crmLookups.push({ sql, params });
		return sql.includes("operadores") ? [{ CODIGO: 1, NOME: "Ana" }, { CODIGO: 2, NOME: "Bruno" }] : [{ CODIGO: 9, NOME: "Concluído" }];
	}
});
const { listChatActions } = require("./chat-actions-reader") as typeof import("./chat-actions-reader");
for (const [filename, previous] of saved) {
	if (previous) require.cache[filename] = previous;
	else delete require.cache[filename];
}

const actor: SessionData = { instance: "demo", userId: 1, sectorId: 4, role: "ADMIN", name: "Ana" };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 8, 13, minute));

test("combines sources oldest first, suppresses duplicate lifecycle rows and filters before paging", async () => {
	chatRows.push({ id: 10, instance: "demo", sectorId: 4, walletId: null, userId: 1, startedAt: at(0),
		isFinished: true, finishedAt: at(3), finishedBy: 1, resultId: 9 });
	actionRows.push(
		{ id: 11, chatId: 10, instance: "demo", type: "OPENED", occurredAt: at(0), source: "client" },
		{ id: 16, chatId: 10, instance: "demo", type: "ASSIGNED", occurredAt: at(0), source: "manual" },
		{ id: 12, chatId: 10, instance: "demo", type: "PRIORITY_CHANGED", occurredAt: at(2), source: "manual",
			actorUserId: 1, previousPriority: "NORMAL", priority: "HIGH" },
		{ id: 13, chatId: 10, instance: "demo", type: "FINISHED", occurredAt: at(3), source: "manual", actorName: "Ana" },
		{ id: 14, chatId: 10, instance: "other", type: "PRIORITY_CHANGED", occurredAt: at(4), source: "manual" },
		{ id: 15, chatId: 11, instance: "demo", type: "PRIORITY_CHANGED", occurredAt: at(4), source: "manual" }
	);
	transferRows.push({ id: 19, chatId: 10, instance: "demo", transferredAt: at(2), fromSectorId: 5,
		toSectorId: 4, initiatedByUserId: 1, fromUserId: -1, toUserId: 2, reason: "Encaminhamento", source: "manual" });

	const first = await listChatActions(actor, { id: 10, limit: 3 }, "attendance");
	assert.deepEqual(first.events.map(event => event.type), ["OPENED", "ASSIGNED", "TRANSFERRED"]);
	assert.equal(first.events[2]?.fromSectorName, null);
	assert.equal(first.events[2]?.toSectorName, "Financeiro");
	assert.equal(first.events[2]?.toUserName, "Bruno");
	assert.equal(first.events[2]?.fromUserName, "Supervisão");
	assert.equal(first.events[2]?.reason, null);
	assert.deepEqual(crmLookups.at(-1), { sql: "SELECT CODIGO, NOME FROM operadores WHERE CODIGO IN (?, ?)", params: [1, 2] });
	assert.ok(first.nextCursor);
	const next = await listChatActions(actor, { id: 10, limit: 2, cursor: first.nextCursor }, "attendance");
	assert.deepEqual(next.events.map(event => event.type), ["PRIORITY_CHANGED", "FINISHED"]);
	assert.equal(next.events[0]?.actorName, "Ana");
	assert.equal(next.nextCursor, null);
	const filtered = await listChatActions(actor, { id: 10, limit: 1, type: "TRANSFERRED" }, "attendance");
	assert.deepEqual(filtered.events.map(event => event.id), ["transfer:19"]);
	transferReasonSetting = "optional";
	try {
		const withReason = await listChatActions(actor, { id: 10, type: "TRANSFERRED" }, "attendance");
		assert.equal(withReason.events[0]?.reason, "Encaminhamento");
	} finally {
		transferReasonSetting = null;
	}
	await assert.rejects(listChatActions(actor, { id: 10, cursor: first.nextCursor, type: "TRANSFERRED" }, "attendance"), /Cursor/);
	await assert.rejects(listChatActions(actor, { id: 10, cursor: first.nextCursor }, "monitor"), /Cursor/);
	const oldCursor = Buffer.from(JSON.stringify([1, "demo", 10, null, "attendance", at(2).toISOString(), "transfer", 19])).toString("base64url");
	await assert.rejects(listChatActions(actor, { id: 10, cursor: oldCursor }, "attendance"), /Cursor/);
	await assert.rejects(listChatActions(actor, { id: 10, limit: "101" }, "attendance"), /limite/);
});

test("the monitor cursor preserves all equal-time events, including legacy opening and closing", async () => {
	const time = at(6);
	chatRows.push({ id: 17, instance: "demo", walletId: null, startedAt: time, isFinished: true, finishedAt: time });
	transferRows.push(
		{ id: 23, chatId: 17, instance: "demo", transferredAt: time, source: "manual" },
		{ id: 22, chatId: 17, instance: "demo", transferredAt: time, source: "manual" }
	);
	actionRows.push(
		{ id: 28, chatId: 17, instance: "demo", type: "PRIORITY_CHANGED", occurredAt: time, source: "manual" },
		{ id: 27, chatId: 17, instance: "demo", type: "ASSIGNED", occurredAt: time, source: "manual" }
	);
	const ids: string[] = [];
	let cursor: string | undefined;
	do {
		const page = await listChatActions(actor, { id: 17, limit: 1, cursor }, "monitor");
		ids.push(...page.events.map(event => event.id));
		cursor = page.nextCursor ?? undefined;
		assert.ok(ids.length <= 6, "pagination must terminate without duplicating events");
	} while (cursor);
	assert.deepEqual(ids, ["snapshot:1", "transfer:22", "transfer:23", "action:27", "action:28", "snapshot:2"]);
	const transfers = await listChatActions(actor, { id: 17, limit: 1, type: "TRANSFERRED" }, "monitor");
	assert.deepEqual(transfers.events.map(event => event.id), ["transfer:22"]);
	assert.ok(transfers.nextCursor);
	const next = await listChatActions(actor, {
		id: 17, limit: 1, type: "TRANSFERRED", cursor: transfers.nextCursor
	}, "monitor");
	assert.deepEqual(next.events.map(event => event.id), ["transfer:23"]);
	assert.equal(next.nextCursor, null);
});

test("uses actual legacy opening and closing data when this chat has no structured lifecycle events", async () => {
	chatRows.push({ id: 20, instance: "demo", walletId: null, startedAt: at(0),
		isFinished: true, finishedAt: at(8), finishedBy: 1, resultId: 9 });
	const { events } = await listChatActions(actor, { id: 20 }, "monitor");
	assert.deepEqual(events.map(({ type, actorName, result }) => ({ type, actorName, result })), [
		{ type: "OPENED", actorName: null, result: null },
		{ type: "FINISHED", actorName: "Ana", result: "Concluído" }
	]);
});

test("enforces tenant, Nunes sector and wallet access before reading events", async () => {
	const nunes = { ...actor, instance: "nunes" };
	chatRows.push(
		{ id: 31, instance: "nunes", sectorId: 4, walletId: 9 },
		{ id: 32, instance: "nunes", sectorId: 5, walletId: null, userId: 1 },
		{ id: 33, instance: "other", sectorId: 4, walletId: null, userId: 1 },
		{ id: 34, instance: "nunes", sectorId: 5, walletId: 9, userId: 2 }
	);
	const before = historyReads;
	await assert.rejects(listChatActions(nunes, { id: 31 }, "attendance"), /indisponível/);
	await assert.rejects(listChatActions(nunes, { id: 32 }, "attendance"), /indisponível/);
	await assert.rejects(listChatActions(nunes, { id: 32 }, "monitor"), /indisponível/);
	await assert.rejects(listChatActions(nunes, { id: 33 }, "attendance"), /indisponível/);
	assert.equal(historyReads, before);
	canReadWallet = true;
	assert.deepEqual(await listChatActions(nunes, { id: 31 }, "attendance"), { events: [], nextCursor: null });
	assert.deepEqual(await listChatActions(nunes, { id: 34 }, "attendance"), { events: [], nextCursor: null });
	await assert.rejects(listChatActions(nunes, { id: 34 }, "monitor"), /indisponível/);
	canReadWallet = false;
});

test("attendance excludes another operator's open or closed conversations in the same tenant and sector", async () => {
	const operator = { ...actor, role: "ATIVO" };
	chatRows.push(
		{ id: 35, instance: "demo", sectorId: 4, userId: 2, walletId: null, isFinished: false },
		{ id: 36, instance: "demo", sectorId: 4, userId: 2, walletId: null, isFinished: true, finishedBy: 2 },
		{ id: 37, instance: "demo", sectorId: 4, userId: -1, walletId: null, isFinished: false },
		{ id: 38, instance: "demo", sectorId: 4, userId: -1, walletId: null, isFinished: true }
	);
	const before = historyReads;
	await assert.rejects(listChatActions(operator, { id: 35 }, "attendance"), /indisponível/);
	await assert.rejects(listChatActions(operator, { id: 36 }, "attendance"), /indisponível/);
	await assert.rejects(listChatActions(operator, { id: 37 }, "attendance"), /indisponível/);
	await assert.rejects(listChatActions(actor, { id: 38 }, "attendance"), /indisponível/);
	assert.equal(historyReads, before);
	assert.deepEqual(await listChatActions(actor, { id: 37 }, "attendance"), { events: [], nextCursor: null });
	assert.deepEqual(await listChatActions(actor, { id: 35 }, "monitor"), { events: [], nextCursor: null });
});

test("Nunes attendance preserves the last transfer boundary, while its monitor keeps the authorized chat history", async () => {
	const nunes = { ...actor, instance: "nunes" };
	chatRows.push({ id: 40, instance: "nunes", sectorId: 4, userId: 1, walletId: null, startedAt: at(0) });
	transferRows.push({ id: 41, chatId: 40, instance: "nunes", transferredAt: at(1), source: "manual" });
	messageRows.push(
		{ id: 42, chatId: 40, instance: "nunes", from: "system", sentAt: at(2), body: "Atendimento transferido por Operador." },
		{ id: 43, chatId: 40, instance: "nunes", from: "customer", sentAt: at(4), body: "Atendimento transferido" }
	);
	actionRows.push({ id: 44, chatId: 40, instance: "nunes", occurredAt: at(3), type: "PRIORITY_CHANGED", source: "manual" });
	const { events } = await listChatActions(nunes, { id: 40 }, "attendance");
	assert.deepEqual(events.map(event => event.id), ["notice:42", "action:44"]);
	assert.equal(events[0]?.sourceMessageId, 42);
	assert.equal(events[0]?.legacyText, "Atendimento transferido por Operador.");
	const first = await listChatActions(nunes, { id: 40, limit: 1 }, "attendance");
	assert.deepEqual(first.events.map(event => event.id), ["notice:42"]);
	assert.ok(first.nextCursor);
	const next = await listChatActions(nunes, { id: 40, limit: 1, cursor: first.nextCursor }, "attendance");
	assert.deepEqual(next.events.map(event => event.id), ["action:44"]);
	assert.equal(next.nextCursor, null);
	const monitor = await listChatActions(nunes, { id: 40 }, "monitor");
	assert.deepEqual(monitor.events.map(event => event.id), ["snapshot:1", "transfer:41", "action:44"]);

	transferRows.push({ id: 45, chatId: 40, instance: "nunes", transferredAt: at(2), source: "manual" });
	const exact = await listChatActions(nunes, { id: 40, type: "TRANSFERRED" }, "attendance");
	assert.deepEqual(exact.events.map(event => event.id), ["transfer:45"]);
});
