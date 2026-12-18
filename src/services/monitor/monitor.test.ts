import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Request, Response } from "express";
import isAdmin from "../../middlewares/is-admin.middleware";
import type { SessionData } from "../../sdk-local";
import { parseMonitorRequest, parseSlaMinutes } from "./monitor-contract";
import { buildMonitorQuery, type MonitorQueryContext } from "./monitor-query";
import { crmMatchesQuery, monitorLike, searchesCrm } from "./monitor-search";
import {
	compareMonitorRows,
	mapMonitorRow,
	monitorPage,
	monitorSources,
	monitorSummary,
	type MonitorExecute,
	type MonitorRow
} from "./monitor-reader";
import { readOptimizedMonitorSearch } from "./optimized-search";
import { readOptimizedMonitorSummary, type SummaryExecute } from "./optimized-summary";
import { readMonitorMessages } from "./monitor-history";
import { monitorChannelQuery } from "./monitor-channels";
import { resolveMonitorCriticalMinutes } from "../../parameters/monitor-wait-thresholds";

// SQL semantics are exercised on disposable in-memory databases. Only MySQL's epoch
// functions and charset conversion are adapted; no application database is contacted.
const now = new Date("2026-09-25T12:00:00.000Z");
const when = (minutes: number) => new Date(now.getTime() + minutes * 60000).toISOString();
const session: SessionData = { instance: "nunes", sectorId: 2, userId: 2, name: "Supervisor", role: "ADMIN" };
const central = new DatabaseSync(":memory:"),
	tenant = new DatabaseSync(":memory:");
function prepare(db: DatabaseSync, local: boolean) {
	db.function("TIMESTAMPDIFF", (_unit, start, end) =>
		end === null ? null : (Date.parse(String(end).replace(/Z?$/, "Z")) - Date.parse(String(start).replace(/Z?$/, "Z"))) * 1000
	);
	db.function("CONCAT", { varargs: true }, (...values) => values.join(""));
	db.function("LEFT", (value, count) => (value === null ? null : String(value).slice(0, Number(count))));
	db.function("REGEXP", (pattern, value) => Number(new RegExp(String(pattern)).test(String(value))));
	const prefix = local ? "wpp_" : "";
	db.exec(`
		CREATE TABLE ${prefix}chats (id INTEGER, original_id INTEGER, instance TEXT, contact_id INTEGER, user_id INTEGER, sector_id INTEGER, bot_id INTEGER, type TEXT, avatar_url TEXT, is_finished INTEGER, is_schedule INTEGER, started_at TEXT, finished_at TEXT, finished_by INTEGER, result_id INTEGER);
		CREATE TABLE ${prefix}contacts (id INTEGER, instance TEXT, name TEXT, phone TEXT, customer_id INTEGER);
		CREATE TABLE ${prefix}messages (id INTEGER, instance TEXT, chat_id INTEGER, contact_id INTEGER, "from" TEXT, "to" TEXT, body TEXT, type TEXT, timestamp TEXT, sent_at TEXT, status TEXT, client_id INTEGER, quoted_id INTEGER, file_name TEXT);
		CREATE TABLE ${prefix}schedules (id INTEGER, instance TEXT, chat_id INTEGER, contact_id INTEGER, description TEXT, scheduled_at TEXT, schedule_date TEXT, scheduled_by INTEGER, scheduled_for INTEGER, sector_id INTEGER);
		CREATE TABLE clientes (CODIGO INTEGER, RAZAO TEXT, FANTASIA TEXT, CPF_CNPJ TEXT, COD_ERP TEXT);
		CREATE TABLE internalchats (id INTEGER, instance TEXT, user_id INTEGER, sector_id INTEGER, is_finished INTEGER, started_at TEXT, finished_at TEXT, finished_by INTEGER, is_group INTEGER, group_name TEXT, group_description TEXT, group_image_file_id INTEGER, wpp_group_id TEXT);
		CREATE TABLE internalmessages (id INTEGER, instance TEXT, internalchat_id INTEGER, "from" TEXT, type TEXT, body TEXT, timestamp TEXT, status TEXT, client_id INTEGER, quoted_id INTEGER, file_name TEXT);
		CREATE TABLE internal_chat_members (internalchatId INTEGER, internalcontactId INTEGER, joined_at TEXT, last_read_at TEXT);
	`);
}
function insert(db: DatabaseSync, table: string, values: MonitorRow) {
	db.prepare(
		`INSERT INTO ${table} (${Object.keys(values)
			.map((key) => `"${key}"`)
			.join(",")}) VALUES (${Object.keys(values)
			.map(() => "?")
			.join(",")})`
	).run(...(Object.values(values) as (string | number | null)[]));
}
function seed(db: DatabaseSync, local: boolean) {
	const p = local ? "wpp_" : "";
	insert(db, `${p}contacts`, { id: 10, instance: "nunes", name: "Alice", phone: "5511999990000", customer_id: 100 });
	insert(db, "clientes", { CODIGO: 100, RAZAO: "Cliente Alfa", CPF_CNPJ: "12345678000199", COD_ERP: "ERP_109" });
	for (const id of [1, 2, 3, 4, 5, 6, 7, 8])
		insert(db, `${p}chats`, {
			id: local ? id + 100 : id,
			original_id: id,
			instance: id === 7 ? "other" : "nunes",
			sector_id: id === 6 ? 9 : 2,
			contact_id: 10,
			user_id: id === 5 ? null : 2,
			bot_id: id === 4 ? 8 : null,
			type: "DEFAULT",
			is_finished: id === 2 ? 1 : 0,
			is_schedule: id === 1 ? 1 : 0,
			started_at: when(-120),
			finished_at: id === 2 ? when(-100) : null
		});
	const message = (
		id: number,
		chat: number,
		from: string,
		minutes: number,
		status = "SENT",
		quoted: number | null = null
	) =>
		insert(db, `${p}messages`, {
			id,
			instance: "nunes",
			chat_id: chat,
			contact_id: 10,
			from,
			to: "customer",
			body: `message ${id}`,
			timestamp: String(now.getTime() + minutes * 60000),
			sent_at: when(minutes),
			status,
			client_id: 1,
			type: "chat",
			quoted_id: quoted
		});
	message(11, 1, "customer", -50);
	message(12, 1, "customer", -40, "SENT", 20);
	message(13, 1, "bot:1", -10);
	message(14, 1, "system:notice", -5);
	message(20, 2, "me:1", -110, "READ");
	message(30, 3, "user:2", -20);
	message(40, 4, "customer", -10);
	message(60, 6, "customer", -2);
	message(80, 8, "user:2", -1, "UNKNOWN");
	for (const [id, minutes] of [
		[1, 60],
		[2, 72 * 60],
		[3, -30],
		[4, 40]
	])
		insert(db, `${p}schedules`, {
			id,
			instance: "nunes",
			sector_id: 2,
			chat_id: id === 4 ? 1 : null,
			contact_id: 10,
			description: "Retorno da proposta",
			scheduled_at: when(-60),
			schedule_date: when(minutes!),
			scheduled_by: 2,
			scheduled_for: 3
		});
}
prepare(central, false);
prepare(tenant, true);
seed(central, false);
seed(tenant, true);
insert(central, "internalchats", {
	id: 1,
	instance: "nunes",
	user_id: 2,
	sector_id: 2,
	is_finished: 0,
	started_at: when(-100),
	is_group: 1,
	group_name: "Equipe"
});
insert(central, "internal_chat_members", { internalchatId: 1, internalcontactId: 2, last_read_at: when(-30) });
for (const [id, from, minutes] of [
	[1, "user:2", -20],
	[2, "user:3", -10]
] as const)
	insert(central, "internalmessages", {
		id,
		instance: "nunes",
		internalchat_id: 1,
		from,
		body: "Mensagem interna",
		timestamp: String(now.getTime() + minutes * 60000),
		status: "READ",
		type: "chat"
	});
const calls: Array<{ local: boolean; sql: string; params: unknown[] }> = [];
const execute: MonitorExecute = async (local, query) => {
	calls.push({ local, ...query });
	const sql = query.sql
		.replace(/TIMESTAMPDIFF\(MICROSECOND,/g, "TIMESTAMPDIFF('MICROSECOND',")
		.replace(/CONVERT\(/g, "(")
		.replace(/ USING utf8mb4\)/g, ")");
	const params = query.params.map((value) => (value instanceof Date ? value.toISOString() : value)) as (
		| string
		| number
		| null
	)[];
	return (local ? tenant : central).prepare(sql).all(...params) as MonitorRow[];
};
function context(local: boolean, filters: unknown = {}): MonitorQueryContext {
	const parsed = parseMonitorRequest({ filters }).filters;
	const query = searchesCrm(parsed) ? crmMatchesQuery(parsed) : null;
	return {
		local,
		session,
		now,
		slaMinutes: 30,
		criticalWaitMinutes: 50,
		customerMatches: !local && query
			? tenant.prepare(query.sql).all(...(query.params as Array<string | number>)) as
				Array<{ customer_id: unknown; search_score: unknown }>
			: [],
		localTimezoneOffsetMinutes: 0,
		filters: parseMonitorRequest({ filters }).filters
	};
}
let passed = 0;
async function test(name: string, run: () => unknown | Promise<unknown>) {
	await run();
	passed++;
	console.log(`ok ${passed} - ${name}`);
}

async function run() {
	await test("channel catalog is bounded, scoped and selects no credentials, including inactive historical channels", () => {
		const query = monitorChannelQuery(session, { page: "2", search: "Comercial" });
		assert.equal(query.skip, 20);
		assert.equal(query.take, 20);
		assert.deepEqual(query.select, { id: true, name: true, phone: true, isActive: true });
		assert.equal(query.where.instance, "nunes");
		assert.deepEqual(query.where.sectors, { some: { instance: "nunes", id: 2 } });
		assert.equal("isActive" in query.where, false);
		assert.equal(monitorChannelQuery({ ...session, instance: "other" }, {}).where.sectors, undefined);
		assert.equal(monitorChannelQuery({ ...session, sectorId: 3 }, {}).where.sectors, undefined);
		for (const input of [{ page: "0" }, { page: "1.5" }, { page: ["1"] }, { search: ["x"] }, { search: "x".repeat(101) }])
			assert.throws(() => monitorChannelQuery(session, input));
	});
	await test("reject invalid pages, oversized limits, booleans and sort injection", () => {
		for (const input of [
			{ page: 0 },
			{ page: -1 },
			{ page: 1.5 },
			{ pageSize: 101 },
			{ filters: { sortOrder: "desc; DROP TABLE chats" } },
			{ filters: { showBots: "false" } },
			{ filters: { lastMessageChannelId: "1 OR 1=1" } },
			{ filters: { lastMessageChannelId: -1 } },
			{ filters: { lastMessageChannelId: 1.5 } },
			{ filters: { startedAt: { from: "bad" } } }
		])
			assert.throws(() => parseMonitorRequest(input));
		assert.equal(parseMonitorRequest({}).pageSize, 20);
		assert.equal(parseMonitorRequest({}).filters.sortBy, "urgency");
		assert.equal(parseMonitorRequest({}).filters.sectorId, null);
		assert.equal(parseMonitorRequest({}).filters.unassignedOnly, false);
		assert.equal(parseMonitorRequest({}).filters.criticalWaitOnly, false);
		assert.equal(monitorLike("50%_="), "%50=%=_==%");
		assert.equal(parseSlaMinutes(undefined), null);
		assert.equal(parseSlaMinutes("bad"), null);
		assert.equal(parseSlaMinutes("0"), null);
		assert.equal(parseSlaMinutes("30"), 30);
	});
	await test("validate sector and work queue filters with the existing critical threshold defaults", () => {
		for (const sectorId of ["2", 0, -1, 1.5, 2147483648]) assert.throws(() => parseMonitorRequest({ filters: { sectorId } }));
		for (const filters of [{ unassignedOnly: "true" }, { criticalWaitOnly: 1 }]) assert.throws(() => parseMonitorRequest({ filters }));
		assert.equal(parseMonitorRequest({ filters: { sectorId: 2 } }).filters.sectorId, 2);
		assert.equal(resolveMonitorCriticalMinutes({}), 1440);
		assert.equal(resolveMonitorCriticalMinutes({ "monitor:wait_critical_minutes": " 50 " }), 50);
		for (const critical of ["", "30", "25", "30.5", "525601"]) {
			assert.equal(resolveMonitorCriticalMinutes({ "monitor:wait_critical_minutes": critical }), 1440);
		}
		assert.equal(resolveMonitorCriticalMinutes({ "monitor:wait_warning_minutes": "60", "monitor:wait_critical_minutes": "60" }), 1440);
	});
	await test("monitor reads require authenticated ADMIN and keep the session tenant and sector", async () => {
		let allowed = false;
		assert.throws(() =>
			isAdmin({ session: { ...session, role: "USER" } } as Request, {} as Response, () => {
				allowed = true;
			})
		);
		assert.equal(allowed, false);
		isAdmin({ session } as Request, {} as Response, () => {
			allowed = true;
		});
		assert.equal(allowed, true);
		const controller = readFileSync(join(__dirname, "../../controllers/monitor.controller.ts"), "utf8").replace(
			/\r\n/g,
			"\n"
		);
		for (const route of [
			"/api/whatsapp/monitor/search",
			"/api/whatsapp/monitor/summary",
			"/api/whatsapp/monitor/channels",
			"/api/whatsapp/monitor/chats/:type/:id/messages",
			"/api/whatsapp/monitor/chats/wpp/:id/actions"
		]) {
			assert.ok(controller.includes(`"${route}",\n\t\t\tisAuthenticated,\n\t\t\tisAdmin,`));
		}
		const scoped = buildMonitorQuery("wpp", context(false, { instance: "other", sectorId: 9 }));
		assert.deepEqual(scoped.params.slice(0, 2), ["nunes", 2]);
		const rows = await execute(false, scoped);
		assert.ok(rows.every((row) => row["instance"] === "nunes" && Number(row["sector_id"]) === 2));
	});
	await test("date-only range covers the whole civil day and rejects rolled dates", () => {
		const filters = parseMonitorRequest({
			filters: { startedAt: { from: "2026-09-25", to: "2026-09-25" } }
		}).filters;
		const start = new Date(filters.startedAt.from!),
			end = new Date(filters.startedAt.to!);
		assert.equal(start.getHours(), 0);
		assert.equal(end.getHours(), 23);
		assert.equal(end.getMilliseconds(), 999);
		assert.equal(end.getTime() - start.getTime(), 86400000 - 1);
		assert.throws(() => parseMonitorRequest({ filters: { startedAt: { from: "2026-02-31" } } }));
	});
	for (const local of [false, true]) {
		await test(`${local ? "local" : "standard"}: channel filters the latest message before paging and summary`, async () => {
			const db = local ? tenant : central;
			const messages = local ? "wpp_messages" : "messages";
			db.exec(`UPDATE ${messages} SET client_id = 2 WHERE id IN (14, 60)`);
			try {
				const request = parseMonitorRequest({ pageSize: 1, filters: { lastMessageChannelId: 2 } });
				const ctx = context(local, request.filters);
				const page = await monitorPage(execute, monitorSources(ctx), request);
				assert.equal(page.totalCount, 1);
				assert.equal(Number(page.rows[0]?.["id"]), 1);
				assert.equal(mapMonitorRow(page.rows[0]!).lastMessage?.clientId, 2);
				assert.equal((await monitorSummary(execute, monitorSources(ctx), 30)).inProgress, 1);
				const previous = await execute(local, buildMonitorQuery("wpp", context(local, { lastMessageChannelId: 1 })));
				assert.ok(previous.every(row => Number(row["id"]) !== 1));
				const missing = await monitorPage(execute, monitorSources(context(local, { lastMessageChannelId: 999 })), parseMonitorRequest({ filters: { lastMessageChannelId: 999 } }));
				assert.equal(missing.totalCount, 0);
				assert.equal((await execute(false, buildMonitorQuery("internal", context(false, request.filters)))).length, 0);
			} finally {
				db.exec(`UPDATE ${messages} SET client_id = 1 WHERE id IN (14, 60)`);
			}
		});
		await test(`${local ? "local" : "standard"}: last message and unread stay within chat; bot/system do not end human wait`, async () => {
			const ctx = context(local);
			const rows = await execute(local, buildMonitorQuery("wpp", ctx));
			assert.deepEqual(rows.map((row) => Number(row["id"])).sort(), [1, 2, 3, 5, 8]);
			const waiting = mapMonitorRow(rows.find((row) => Number(row["id"]) === 1)!);
			assert.equal(waiting.operational.status, "waiting_agent");
			assert.equal(waiting.operational.waitingSince, when(-50));
			assert.equal(waiting.operational.unreadCount, 0);
			assert.equal(waiting.operational.slaBreached, true);
			assert.equal(waiting.lastMessage?.id, 14);
			const historical = mapMonitorRow(rows.find((row) => Number(row["id"]) === 2)!);
			assert.equal(historical.lastMessage?.id, 20);
			assert.equal(historical.operational.unreadCount, 0);
			assert.equal(
				mapMonitorRow(rows.find((row) => Number(row["id"]) === 3)!).operational.status,
				"waiting_customer"
			);
			assert.equal(
				mapMonitorRow(rows.find((row) => Number(row["id"]) === 8)!).operational.deliveryStatus,
				"UNKNOWN"
			);
		});
		await test(`${local ? "local" : "standard"}: aggregate counts equal operational filters and preserve all other filters`, async () => {
			const ctx = context(local);
			const summary = await monitorSummary(execute, monitorSources(ctx), 30);
			assert.deepEqual(summary, {
				inProgress: 5,
				waitingAgent: 2,
				waitingCustomer: 1,
				unread: 1,
				overdue: 2,
				scheduled: 2,
				slaMinutes: 30
			});
			for (const [status, count] of [
				["in_progress", 5],
				["waiting_agent", 2],
				["waiting_customer", 1],
				["unread", 1],
				["overdue", 2],
				["scheduled", 2]
			] as const) {
				const request = parseMonitorRequest({ filters: { operationalStatus: status }, pageSize: 100 });
				const page = await monitorPage(execute, monitorSources({ ...ctx, filters: request.filters }), request);
				assert.equal(page.totalCount, count, status);
				assert.equal(page.rows.length, count, status);
			}
			const noSla = await monitorSummary(execute, monitorSources({ ...ctx, slaMinutes: null }), null);
			assert.equal(noSla.overdue, 0);
			assert.equal(noSla.slaMinutes, null);
		});
		await test(`${local ? "local" : "standard"}: latest message controls WhatsApp unread across list, channel and summary`, async () => {
			const db = local ? tenant : central;
			const messages = local ? "wpp_messages" : "messages";
			const filters = { showUnreadOnly: true, lastMessageChannelId: 2 };
			const request = parseMonitorRequest({ pageSize: 1, filters });
			const ctx = context(local, request.filters);
			const latest = db.prepare(`UPDATE ${messages} SET "from" = ?, status = ?, client_id = 2 WHERE id = 14`);
			try {
				for (const [from, status, expected] of [
					["customer", "RECEIVED", 1], ["customer", "READ", 0], ["user:2", "SENT", 0],
					["bot:1", "SENT", 0], ["system:notice", "SENT", 0], ["thirdparty:notice", "SENT", 0]
				] as const) {
					latest.run(from, status);
					const page = await monitorPage(execute, monitorSources(ctx), request);
					const summary = await monitorSummary(execute, monitorSources(ctx), 30);
					assert.equal(page.totalCount, expected, from);
					assert.equal(summary.unread, expected, from);
					if (expected) assert.equal(mapMonitorRow(page.rows[0]!).operational.unreadCount, 1);
				}
			} finally {
				db.exec(`UPDATE ${messages} SET "from" = 'system:notice', status = 'SENT', client_id = 1 WHERE id = 14`);
			}
		});
		await test(`${local ? "local" : "standard"}: queue filters apply before count and paging and respect allowed sectors`, async () => {
			const db = local ? tenant : central;
			const chats = local ? "wpp_chats" : "chats";
			try {
				db.exec(`UPDATE ${chats} SET user_id = 0 WHERE original_id = 5`);
				const search = async (filters: unknown, actor = session, page = 1) => {
					const request = parseMonitorRequest({ page, pageSize: 1, filters });
					const sources = monitorSources({ ...context(local, request.filters), session: actor, slaMinutes: null });
					return { page: await monitorPage(execute, sources, request), summary: await monitorSummary(execute, sources, null) };
				};
				const critical = await search({ criticalWaitOnly: true, sectorId: 2 }, session, 2);
				assert.equal(critical.page.totalCount, 2);
				assert.equal(critical.summary.waitingAgent, 2);
				assert.equal(critical.summary.overdue, 0);
				assert.equal(critical.summary.scheduled, 0);
				assert.equal(Number(critical.page.rows[0]?.["id"]), 1, "the exact wait threshold is inclusive");
				const unassigned = await search({ unassignedOnly: true, sectorId: 2 });
				assert.equal(unassigned.page.totalCount, 1);
				assert.equal(Number(unassigned.page.rows[0]?.["id"]), 5);
				assert.equal((await search({ unassignedOnly: true, showOngoing: false })).page.totalCount, 0);
				assert.equal((await search({ sectorId: 9 })).page.totalCount, 0);
				assert.equal((await search({ sectorId: 9 }, { ...session, sectorId: 3 })).page.totalCount, 1);
				const configured = await search({ sectorId: 2 });
				assert.equal(configured.page.totalCount, 9);
				assert.equal(configured.summary.scheduled, 2);
			} finally {
				db.exec(`UPDATE ${chats} SET user_id = NULL WHERE original_id = 5`);
			}
		});
	}
	await test("local ERP code searches Cliente and Todos in conversations and schedules", async () => {
		for (const searchColumn of ["all", "customer", "message"]) {
			const request = parseMonitorRequest({ filters: { searchText: "ERP_109", searchColumn } });
			const sources = monitorSources(context(true, request.filters));
			const page = await monitorPage(execute, sources, request);
			if (searchColumn === "message") assert.equal(page.totalCount, 0);
			else {
				assert.equal(page.totalCount, 8);
				assert.deepEqual([...new Set(page.rows.map(row => row["category"]))].sort(), ["schedule", "wpp"]);
				assert.equal((await monitorSummary(execute, sources, 30)).scheduled, 2);
			}
		}
	});
	await test("failed, pending and ambiguous outbound attempts do not reset the customer's waiting time", async () => {
		for (const local of [false, true]) {
			const database = local ? tenant : central,
				table = local ? "wpp_messages" : "messages";
			for (const status of ["ERROR", "PENDING", "UNKNOWN"]) {
				insert(database, table, {
					id: 15,
					instance: "nunes",
					chat_id: 1,
					contact_id: 10,
					from: "user:2",
					body: "Tentativa de resposta",
					timestamp: String(now.getTime() - 60000),
					sent_at: when(-1),
					status,
					type: "chat"
				});
				const rows = await execute(local, buildMonitorQuery("wpp", context(local)));
				const item = mapMonitorRow(rows.find((row) => Number(row["id"]) === 1)!);
				assert.equal(item.operational.status, "waiting_agent", status);
				assert.equal(item.operational.waitingSince, when(-50), status);
				assert.equal(item.operational.slaBreached, true);
				assert.equal(item.operational.deliveryStatus, status);
				database.exec(`DELETE FROM ${table} WHERE id = 15`);
			}
		}
	});
	await test("local wall-clock dates and absolute message epochs give consistent UTC-3 SLA and schedule bounds", async () => {
		tenant.exec(
			"UPDATE wpp_chats SET started_at = datetime(started_at, '-3 hours'), finished_at = datetime(finished_at, '-3 hours'); UPDATE wpp_schedules SET scheduled_at = datetime(scheduled_at, '-3 hours'), schedule_date = datetime(schedule_date, '-3 hours'); UPDATE wpp_messages SET sent_at = datetime(sent_at, '-3 hours')"
		);
		const ctx = { ...context(true), localTimezoneOffsetMinutes: 180 };
		const rows = await execute(true, buildMonitorQuery("wpp", ctx));
		const item = mapMonitorRow(rows.find((row) => Number(row["id"]) === 1)!);
		assert.equal(item.startedAt, when(-120));
		assert.equal(item.operational.waitingSince, when(-50));
		assert.equal(item.operational.lastMessageAt, when(-5));
		const summary = await monitorSummary(execute, monitorSources(ctx), 30);
		assert.equal(summary.scheduled, 2);
		assert.equal(summary.overdue, 2);
		const ranged = buildMonitorQuery("schedule", {
			...ctx,
			filters: parseMonitorRequest({ filters: { scheduledTo: { from: when(0), to: when(120) } } }).filters
		});
		assert.ok(ranged.params.includes("2026-09-25 09:00:00.000"));
		assert.deepEqual(
			(await execute(true, ranged)).map((row) => Number(row["id"])),
			[1]
		);
		tenant.exec(
			"UPDATE wpp_chats SET started_at = datetime(started_at, '+3 hours'), finished_at = datetime(finished_at, '+3 hours'); UPDATE wpp_schedules SET scheduled_at = datetime(scheduled_at, '+3 hours'), schedule_date = datetime(schedule_date, '+3 hours'); UPDATE wpp_messages SET sent_at = datetime(sent_at, '+3 hours')"
		);
	});
	await test("category-specific filters apply without returning unrelated rows", async () => {
		const scenarios = [
			[{ showOngoing: false, showFinished: false }, ["schedule:1", "schedule:2", "schedule:3"]],
			[{ showOngoing: false, showFinished: true }, ["schedule:1", "schedule:2", "schedule:3", "wpp:2"]],
			[{ showOnlyScheduled: true }, ["schedule:1", "schedule:2", "schedule:3", "wpp:1"]],
			[{ scheduledFor: 3, scheduledBy: 2 }, ["schedule:1", "schedule:2", "schedule:3", "wpp:1"]],
			[{ user: 3 }, ["schedule:1", "schedule:2", "schedule:3"]],
			[{ searchText: "Equipe", searchColumn: "name" }, ["internal:1"]],
			[{ searchText: "Retorno", searchColumn: "message" }, ["schedule:1", "schedule:2", "schedule:3"]],
			[
				{
					showBots: true,
					categories: {
						showCustomerChats: true,
						showInternalChats: false,
						showInternalGroups: false,
						showSchedules: false
					}
				},
				["wpp:1", "wpp:2", "wpp:3", "wpp:4", "wpp:5", "wpp:8"]
			]
		] as const;
		for (const [filters, expected] of scenarios) {
			const request = parseMonitorRequest({ filters, pageSize: 100 });
			const page = await monitorPage(execute, monitorSources(context(true, filters)), request);
			assert.deepEqual(
				page.rows.map((row) => `${row["category"]}:${row["id"]}`).sort(),
				expected,
				JSON.stringify(filters)
			);
		}
	});
	await test("search explains code, document, name and phone matches consistently across sources", async () => {
		const fixtures = [
			{ id: 2100, customer: 123, sector: 2, name: "Contato CRM", phone: null },
			{ id: 2200, customer: 124, sector: 2, name: "Contato ERP", phone: null },
			{ id: 2300, customer: 125, sector: 2, name: "Contato Documento", phone: "55 (12) 3000-0000" },
			{ id: 2400, customer: 126, sector: 9, name: "Contato outro setor", phone: null }
		];
		for (const [db, prefix] of [[central, ""], [tenant, "wpp_"]] as const) {
			for (const fixture of fixtures) {
				insert(db, prefix + "contacts", {
					id: fixture.id, instance: "nunes", customer_id: fixture.customer, name: fixture.name, phone: fixture.phone
				});
				insert(db, prefix + "chats", {
					id: fixture.id, original_id: fixture.id, instance: "nunes", contact_id: fixture.id,
					sector_id: fixture.sector, user_id: 2, started_at: when(-20), is_finished: 0
				});
			}
		}
		insert(tenant, "clientes", { CODIGO: 123, RAZAO: "João Serviços", COD_ERP: "A%_1" });
		insert(tenant, "clientes", { CODIGO: 124, FANTASIA: "ERP para 123", COD_ERP: "00123" });
		insert(tenant, "clientes", { CODIGO: 125, CPF_CNPJ: "123.456.789-00", COD_ERP: "AXB1" });
		insert(tenant, "clientes", { CODIGO: 126, COD_ERP: "00123" });
		try {
			for (const local of [false, true]) {
				const read = async (searchText: string, searchColumn = "all", page = 1, pageSize = 100) => {
					const filters = { searchText, searchColumn, sortBy: "name", sortOrder: "desc" };
					const sources = monitorSources(context(local, filters));
					const result = await monitorPage(execute, sources, parseMonitorRequest({ filters, page, pageSize }));
					return { ...result, items: result.rows.map(mapMonitorRow), sources };
				};
				const first = await read("123", "all", 1, 1);
				assert.equal(first.items[0]?.id, 2100);
				assert.deepEqual(first.items[0]?.searchMatches, ["customerCode"]);
				const second = await read("123", "all", 2, 1);
				assert.equal(second.items[0]?.id, 2300);
				assert.deepEqual(second.items[0]?.searchMatches, ["phone", "document"]);
				const all = await read("123");
				assert.deepEqual(all.items.filter(item => [2100, 2200, 2300].includes(Number(item.id))).map(item => item.id), [2100, 2300, 2200]);
				assert.deepEqual(all.items.find(item => item.id === 2200)?.searchMatches, ["tradeName", "erpCode"]);
				assert.equal(first.totalCount, second.totalCount);
				assert.deepEqual((await read("00123", "erpCode")).items.map((item) => item.id), [2200]);
				assert.deepEqual((await read("123", "erpCode")).items, []);
				assert.deepEqual((await read("123", "customerCode")).items.map((item) => item.id), [2100]);
				assert.deepEqual((await read("A%_1", "erpCode")).items.map((item) => item.id), [2100]);
				assert.deepEqual((await read("João", "name")).items[0]?.searchMatches, ["legalName"]);
				assert.deepEqual((await read("12345678900", "document")).items[0]?.searchMatches, ["document"]);
				assert.deepEqual((await read("+55 12 3000 0000", "phone")).items[0]?.searchMatches, ["phone"]);
				const erp = await read("00123", "erpCode");
				assert.equal((await monitorSummary(execute, erp.sources, 30)).inProgress, erp.totalCount);
			}
		} finally {
			central.exec("DELETE FROM chats WHERE id >= 2100; DELETE FROM contacts WHERE id >= 2100");
			tenant.exec("DELETE FROM wpp_chats WHERE id >= 2100; DELETE FROM wpp_contacts WHERE id >= 2100; DELETE FROM clientes WHERE CODIGO BETWEEN 123 AND 126");
		}
	});
	await test("optimized page ranks archived exact matches before active partial matches and shares predicates with summary", async () => {
		const instance = "odim";
		insert(tenant, "clientes", { CODIGO: 2300, COD_ERP: "00123" });
		insert(central, "contacts", { id: 2300, instance, name: "Exato", phone: "", customer_id: 2300 });
		insert(central, "contacts", { id: 2301, instance, name: "Trecho", phone: "55900123900", customer_id: null });
		for (const id of [2300, 2301]) {
			insert(central, "chats", { id, instance, contact_id: id, sector_id: 2, user_id: 9,
				is_finished: Number(id === 2300), started_at: when(-120), finished_at: id === 2300 ? when(-100) : null });
		}
		insert(central, "messages", { id: 2300, instance, chat_id: 2300, from: "contact:2300",
			status: "RECEIVED", body: "Última mensagem", timestamp: String(now.getTime() - 60000), sent_at: when(-1) });
		central.function("DATE_FORMAT", (date, _format) => date === null ? null : String(date).replace(/\D/g, "").padEnd(20, "0"));
		central.function("LPAD", (value, width, padding) => String(value).padStart(Number(width), String(padding)));
		central.function("RIGHT_VALUE", (value, length) => value === null ? null : String(value).slice(-Number(length)));
		const runSql = (sql: string, ...params: unknown[]) => execute(false, { sql: sql.replace(/\bRIGHT\(/g, "RIGHT_VALUE("), params });
		const summarize: SummaryExecute = async (...args) => (await runSql(...args)) as Record<string, bigint | number | null>[];
		try {
			const request = parseMonitorRequest({ pageSize: 1, filters: {
				searchText: "00123", sortBy: "urgency",
				categories: { showCustomerChats: true, showInternalChats: false, showInternalGroups: false, showSchedules: false }
			} });
			const scope = { ...context(false, request.filters), session: { ...session, instance } };
			const first = await readOptimizedMonitorSearch(scope, request, false, runSql);
			const second = await readOptimizedMonitorSearch(scope, { ...request, page: 2 }, false, runSql);
			assert.equal(first.totalCount, 2);
			assert.equal(second.totalCount, 2);
			assert.deepEqual(first.rows.map(mapMonitorRow).map(row => [row.id, row.searchMatches]), [[2300, ["erpCode"]]]);
			assert.deepEqual(second.rows.map(mapMonitorRow).map(row => [row.id, row.searchMatches]), [[2301, ["phone"]]]);
			const summary = await readOptimizedMonitorSummary(scope, false, summarize);
			assert.equal(summary.inProgress, 1);
			assert.equal(summary.unread, 1);
			const exactRequest = { ...request, filters: { ...request.filters, searchColumn: "erpCode" as const } };
			const exactScope = { ...scope, ...context(false, exactRequest.filters), session: scope.session };
			const exact = await readOptimizedMonitorSearch(exactScope, exactRequest, false, runSql);
			assert.equal(exact.totalCount, 1);
			const exactSummary = await readOptimizedMonitorSummary(exactScope, false, summarize);
			assert.equal(exactSummary.inProgress, 0);
			assert.equal(exactSummary.unread, 1);
		} finally {
			central.exec("DELETE FROM messages WHERE instance = 'odim'; DELETE FROM chats WHERE instance = 'odim'; DELETE FROM contacts WHERE instance = 'odim'");
			tenant.exec("DELETE FROM clientes WHERE CODIGO = 2300");
		}
	});
	await test("internal unread belongs to current member, excludes self, and never invents customer SLA", async () => {
		const ctx = context(false);
		const rows = await execute(false, buildMonitorQuery("internal", ctx));
		const item = mapMonitorRow(rows[0]!);
		assert.equal(item.operational.unreadCount, 1);
		assert.equal(item.operational.slaBreached, null);
		const nonmember = await execute(
			false,
			buildMonitorQuery("internal", { ...ctx, session: { ...session, userId: 9 } })
		);
		assert.equal(mapMonitorRow(nonmember[0]!).operational.unreadCount, null);
	});
	await test("all sort modes merge sources in the same order as full sorted reference", async () => {
		for (const sortBy of ["urgency", "startedAt", "finishedAt", "lastMessage", "scheduledAt", "name"] as const) {
			for (const sortOrder of ["asc", "desc"] as const) {
				const request = parseMonitorRequest({ filters: { sortBy, sortOrder }, pageSize: 3 });
				const sources = monitorSources(context(true, request.filters));
				const all = await monitorPage(execute, sources, { ...request, pageSize: 100 });
				assert.deepEqual(
					all.rows,
					[...all.rows].sort((a, b) => compareMonitorRows(a, b, request.filters))
				);
				const paged: MonitorRow[] = [];
				for (let page = 1; page <= 3; page++)
					paged.push(...(await monitorPage(execute, sources, { ...request, page })).rows);
				assert.deepEqual(paged, all.rows, `${sortBy} ${sortOrder}`);
			}
		}
	});
	await test("selected history validates scope before reading, limits rows, keeps quotes within chat, never marks read", async () => {
		calls.length = 0;
		const first = await readMonitorMessages(execute, session, true, { type: "wpp", id: "1", limit: "3" });
		assert.deepEqual(
			first.messages.map((message) => message["id"]),
			[12, 13, 14]
		);
		assert.equal(first.nextCursor, 12);
		assert.deepEqual(first.quotedMessages, []);
		const older = await readMonitorMessages(execute, session, true, {
			type: "wpp",
			id: 1,
			limit: 3,
			beforeId: first.nextCursor
		});
		assert.deepEqual(
			older.messages.map((message) => message["id"]),
			[11]
		);
		assert.equal(older.nextCursor, null);
		const before = calls.length;
		await assert.rejects(readMonitorMessages(execute, session, true, { type: "wpp", id: 6 }));
		assert.equal(calls.length, before + 1);
		await assert.rejects(readMonitorMessages(execute, session, true, { type: "wpp", id: 1, limit: 101 }));
		assert.ok(calls.every((call) => call.sql.startsWith("SELECT")));
		const internal = await readMonitorMessages(execute, session, true, { type: "internal", id: 1 });
		assert.equal(internal.messages[0]?.["internalChatId"], 1);
		assert.equal(calls.at(-1)?.local, false);
	});
	await test("user monitor history checks the resolved sector and guards reads if a chat transfers during authorization", async () => {
		const staleTenantAdmin = { ...session, sectorId: 3 };
		const authorization = { sectorId: 2 };
		const allowed = await readMonitorMessages(execute, staleTenantAdmin, false, { type: "wpp", id: 1, limit: 2 }, authorization);
		assert.equal(allowed.messages.length, 2);
		calls.length = 0;
		await assert.rejects(readMonitorMessages(execute, staleTenantAdmin, false, { type: "wpp", id: 6 }, authorization));
		assert.equal(calls.length, 1);
		await assert.rejects(readMonitorMessages(execute, staleTenantAdmin, false, { type: "wpp", id: 1, limit: 51 }, authorization));
		assert.equal(calls.length, 1);

		let transferred = false;
		const transferDuringRead: MonitorExecute = async (local, query) => {
			const rows = await execute(local, query);
			if (!transferred) {
				transferred = true;
				central.exec("UPDATE chats SET sector_id=9 WHERE instance='nunes' AND id=1");
			}
			return rows;
		};
		try {
			const result = await readMonitorMessages(transferDuringRead, staleTenantAdmin, false, { type: "wpp", id: 1 }, authorization);
			assert.deepEqual(result, { messages: [], quotedMessages: [], nextCursor: null });
		} finally {
			central.exec("UPDATE chats SET sector_id=2 WHERE instance='nunes' AND id=1");
		}
	});
	await test("history pages follow event time across insertion IDs, ties and scoped cursors in both databases", async () => {
		for (const local of [false, true]) {
			const db = local ? tenant : central, prefix = local ? "wpp_" : "";
			insert(db, `${prefix}chats`, { id: 900, original_id: 900, instance: "nunes", sector_id: 2 });
			for (const [id, seconds, timestamp] of [[901, 6, null], [902, 2, null], [903, 2, null], [904, 5, null], [905, 1, null], [906, 3, String(now.getTime()/1000+3)], [907, 4, "invalid"]] as const) {
				insert(db, `${prefix}messages`, { id, instance: "nunes", chat_id: 900, timestamp: timestamp ?? String(now.getTime()+seconds*1000), sent_at: new Date(now.getTime()+seconds*1000-(local ? new Date().getTimezoneOffset()*60000 : 0)).toISOString(), body: encodeURIComponent("test body"), quoted_id: id === 904 ? 902 : null });
			}
			const pages: number[][] = [], cursors: Array<number|null> = [];
			let cursor: number | null = null;
			do {
				const page = await readMonitorMessages(execute, session, local, { type: "wpp", id: 900, limit: 2, ...(cursor === null ? {} : { beforeId: cursor }) });
				pages.push(page.messages.map(message => Number(message["id"])));
				cursor = page.nextCursor;
				cursors.push(cursor);
				if (pages.length === 1) assert.deepEqual(page.quotedMessages.map(message => message["id"]), [902]);
			} while (cursor !== null);
			assert.deepEqual(pages, [[904,901],[906,907],[902,903],[905]]);
			assert.deepEqual(cursors, [904,906,902,null]);
			assert.deepEqual(await readMonitorMessages(execute, session, local, { type: "wpp", id: 900, beforeId: 11 }), { messages: [], quotedMessages: [], nextCursor: null });
			db.exec(`DELETE FROM ${prefix}messages WHERE chat_id=900; DELETE FROM ${prefix}chats WHERE original_id=900`);
		}
	});
	await test("large histories never enter list responses and cross-source batches stay bounded", async () => {
		for (let id = 1000; id < 1340; id++)
			insert(tenant, "wpp_schedules", {
				id,
				instance: "nunes",
				sector_id: 2,
				chat_id: null,
				contact_id: 10,
				scheduled_at: when(0),
				schedule_date: when(id),
				scheduled_by: 2,
				scheduled_for: 3
			});
		calls.length = 0;
		const request = parseMonitorRequest({
			page: 5,
			pageSize: 50,
			filters: { sortBy: "scheduledAt", sortOrder: "asc" }
		});
		const page = await monitorPage(execute, monitorSources(context(true, request.filters)), request);
		assert.equal(page.totalCount, 349);
		assert.equal(page.rows.length, 50);
		const pageCalls = calls.filter((call) => call.sql.includes("LIMIT ? OFFSET ?"));
		assert.ok(pageCalls.length >= 4 && pageCalls.length <= 24);
		assert.ok(pageCalls.every((call) => Number(call.params.at(-2)) <= 50));
		assert.ok(page.rows.every((row) => mapMonitorRow(row).messages.length === 0));
	});
	central.close();
	tenant.close();
	console.log(`${passed} monitor tests passed (in-memory SQL only).`);
}
void run().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
