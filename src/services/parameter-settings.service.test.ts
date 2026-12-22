import "express-async-errors";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express from "express";
import type { AddressInfo } from "node:net";
import { Prisma } from "@prisma/client";
import { Logger } from "@in.pulse-crm/utils";
import { handleRequestError } from "@rgranatodutra/http-errors";
import prisma from "./prisma.service";
import authService from "./auth.service";
import controller from "../controllers/parameters.controller";
import settingsService from "./parameter-settings.service";
import instances from "./instances.service";
import targets from "./parameter-settings-targets.service";
import parametersService from "./parameters.service";
import { isChatClosureCalendarEnabled } from "../utils/chat-closure-calendar";
import { CHAT_REASSIGN_ON_INBOUND, parseChatReassignOnInbound } from "../parameters/chat-reassign-on-inbound";
import { TELEPHONY_RECORDINGS_CENTER_ACCESS } from "../parameters/telephony-recordings-center";

type Row = {
	id: number;
	scope: string;
	instance: string | null;
	sectorId: number | null;
	userId: number | null;
	key: string;
	value: string;
};
let rows: Row[] = [];
const whereMatches = (row: Row, where: Record<string, unknown>): boolean =>
	Object.entries(where).every(([key, value]) => {
		if (key === "OR") return (value as Record<string, unknown>[]).some((branch) => whereMatches(row, branch));
		if (key === "key" && typeof value === "object" && value !== null)
			return (value as { in: string[] }).in.includes(row.key);
		return row[key as keyof Row] === value;
	});
const delegate = {
	async findMany({ where }: { where: Record<string, unknown> }) {
		return rows.filter((row) => whereMatches(row, where));
	},
	async deleteMany({ where }: { where: Record<string, unknown> }) {
		rows = rows.filter((row) => !whereMatches(row, where));
	},
	async updateMany({ where, data }: { where: Record<string, unknown>; data: { value: string } }) {
		rows.forEach((row) => {
			if (whereMatches(row, where)) row.value = data.value;
		});
	},
	async create({ data }: { data: Omit<Row, "id"> }) {
		rows.push({ id: rows.length + 1, ...data });
	}
};
const originalFindMany = prisma.parameter.findMany;
const originalFindFirst = prisma.parameter.findFirst;
const originalTransaction = prisma.$transaction;
const originalSession = authService.fetchSessionData;
const originalSectorFirst = prisma.wppSector.findFirst;
const originalSectorMany = prisma.wppSector.findMany;
const originalWalletFirst = prisma.wppWallet.findFirst;
const originalWalletMany = prisma.wppWallet.findMany;
const originalQuery = instances.executeQuery;
const originalRawRead = prisma.$queryRaw;
const originalRawWrite = prisma.$executeRaw;
const originalLoggerWarning = Logger.warning;
const previousDatabaseUrl = process.env["WHATSAPP_DATABASE_URL"];
const previousG02 = process.env["G02_ENABLED_INSTANCES"];
const previousFence = process.env["G02_MIGRATING_INSTANCES"];
process.env["WHATSAPP_DATABASE_URL"] = "mysql://fixture:fixture@127.0.0.1/whatsapp_calendar_fixture";
delete process.env["G02_ENABLED_INSTANCES"];
delete process.env["G02_MIGRATING_INSTANCES"];
const closedDateDelegate = prisma.chatAutoFinishClosedDate;
const originalClosedDates = {
	findMany: closedDateDelegate.findMany,
	createMany: closedDateDelegate.createMany,
	deleteMany: closedDateDelegate.deleteMany
};
let closedDates: { instance: string; date: Date; name?: string | null }[] = [
	{ instance: "tenant-b", date: new Date("2026-12-25") }
];
let failCrmCalendar = false;
let legacySchema: "raw-error" | "missing" | "nonconforming" | "ready" | "old" = "old";
let rejectAlter = false;
let countAlter = 0;
const legacyWarnings: string[] = [];
Logger.warning = (message: string) => legacyWarnings.push(message);
const closureDateColumn = {
	databaseName: "whatsapp_calendar_fixture", tableType: "BASE TABLE", engine: "InnoDB", isNullable: "NO",
	columnKey: "PRI"
};
Object.assign(prisma, {
	async $queryRaw(strings: TemplateStringsArray, ...params: unknown[]) {
		const sql = strings.join("?");
		if (sql.includes("information_schema.TABLES")) {
			assert.deepEqual(params, ["chat_auto_finish_closed_dates"]);
			if (legacySchema === "raw-error") throw new Error("CRM test could not read calendar schema");
			if (legacySchema === "missing") return [];
			return [
				{ ...closureDateColumn, columnName: "instance", columnType: "varchar(191)", characterSet: "utf8mb4" },
				{ ...closureDateColumn, columnName: "date", columnType: legacySchema === "nonconforming" ? "datetime" : "date", characterSet: null },
				...(legacySchema === "ready" ? [{
					...closureDateColumn, columnName: "name", columnType: "varchar(60)", isNullable: "YES",
					characterSet: "latin1", columnKey: ""
				}] : [])
			];
		}
		assert.match(sql, /FROM chat_auto_finish_closed_dates WHERE instance/);
		assert.equal(legacySchema, "ready");
		return closedDates.filter(({ instance }) => instance === params[0])
			.map(({ date, name }) => ({ date: date.toISOString().slice(0, 10), name: name ?? null }));
	},
	async $executeRaw(strings: TemplateStringsArray, ...params: unknown[]) {
		const sql = strings.join("?");
		if (sql.includes("ALTER TABLE chat_auto_finish_closed_dates")) {
			countAlter++;
			if (rejectAlter) throw new Error("Test ALTER was refused");
			legacySchema = "ready";
			return 0;
		}
		assert.match(sql, /ON DUPLICATE KEY UPDATE name = VALUES\(name\)/);
		const [instance, day, name] = params as [string, string, string | null];
		const date = new Date(day);
		const row = closedDates.find(item => item.instance === instance && +item.date === +date);
		if (row) row.name = name;
		else closedDates.push({ instance, date, name });
		return 1;
	}
});
Object.assign(closedDateDelegate, {
	async findMany({ where }: { where: { instance: { in: string[] } } }) {
		return closedDates.filter(({ instance }) => where.instance.in.includes(instance));
	},
	async createMany({ data, skipDuplicates }: { data: typeof closedDates; skipDuplicates: boolean }) {
		assert.equal(skipDuplicates, true);
		for (const entry of data) {
			if (!closedDates.some(({ instance, date }) => instance === entry.instance && +date === +entry.date)) {
				closedDates.push(entry);
			}
		}
	},
	async deleteMany({ where }: { where: (typeof closedDates)[number] }) {
		closedDates = closedDates.filter(({ instance, date }) => instance !== where.instance || +date !== +where.date);
	}
});
const sectors = [
	{ id: 11, instance: "tenant-a", name: "Comercial" },
	{ id: 22, instance: "tenant-b", name: "Suporte" },
	{ id: 1, instance: "tenant-a", name: "Setor de outra empresa" },
	{ id: 138, instance: "odim", name: "Setor WhatsApp mapeado" }
];
const wallets = [
	{ instance: "tenant-a", id: 21, name: "Equipe Comercial", memberRules: null, WppWalletUser: [{ userId: 9 }] },
	{ instance: "tenant-a", id: 22, name: "Somente origem", memberRules: null, WppWalletUser: [{ userId: 7 }] },
	{ instance: "tenant-b", id: 23, name: "Outra empresa", memberRules: null, WppWalletUser: [{ userId: 9 }] },
	{ instance: "tenant-a", id: 24, name: "Equipe dinâmica", memberRules: '[{"sectorId":11,"role":"ADMIN"}]', WppWalletUser: [] }
];
Object.assign(prisma.wppWallet, {
	findFirst: async ({ where }: { where: { id: number; instance: string } }) =>
		wallets.find(wallet => wallet.id === where.id && wallet.instance === where.instance) ?? null,
	findMany: async ({ where }: { where: { instance: string } }) => wallets.filter(wallet => wallet.instance === where.instance)
});
Object.assign(prisma.wppSector, {
	findFirst: async ({ where }: { where: { id: number; instance: string } }) =>
		sectors.find((sector) => sector.id === where.id && sector.instance === where.instance) ?? null,
	findMany: async ({ where }: { where: { instance: string } }) =>
		sectors.filter((sector) => sector.instance === where.instance)
});
Object.assign(instances, {
	executeQuery: async (instance: string, query: string, values: unknown[]) => {
		assert.ok(!query.includes("SELECT *"), "target queries must exclude credentials");
		if (query.includes("FROM feriados")) {
			assert.equal(instance, "tenant-a");
			if (failCrmCalendar) throw new Error("CRM unavailable");
			return [{ date: "0000-00-00" }, { date: "2026-02-30" }, { date: "2026-12-31" }];
		}
		if (query.includes("information_schema.COLUMNS")) return [{ present: instance === "tenant-a" ? 1 : 0 }];
		const users =
			instance === "tenant-a"
				? [
					{ CODIGO: 7, NOME: "Ana", SETOR: 11, ATIVO: "SIM" },
					{ CODIGO: 8, NOME: "Bruno", SETOR: 999, ATIVO: "NAO" },
					{ CODIGO: 9, NOME: "Camila", SETOR: 11, ATIVO: "SIM", NIVEL: "ADMIN", hidden: 0 },
					{ CODIGO: 10, NOME: "Diego", SETOR: 11, ATIVO: "SIM", hidden: 1 }
					]
				: instance === "odim"
					? [
						{ CODIGO: 7, NOME: "Pessoa na Odim", SETOR: 1, ATIVO: "SIM" },
						{ CODIGO: 8, NOME: "Pessoa sem vínculo", SETOR: 2, ATIVO: "SIM" }
					]
					: [];
		return query.includes("WHERE CODIGO = ?") ? users.filter((user) => user.CODIGO === values[0]) : users;
	}
});
Object.assign(prisma.parameter, {
	findMany: delegate.findMany,
	findFirst: async ({ where }: { where: Partial<Row> }) => (await delegate.findMany({ where })).at(-1) ?? null
});
Object.assign(prisma, {
	$transaction: async (
		callback: (tx: { parameter: typeof delegate }) => Promise<unknown>,
		options: { isolationLevel: string }
	) => {
		assert.equal(options.isolationLevel, Prisma.TransactionIsolationLevel.Serializable);
		const previous = structuredClone(rows);
		try {
			return await callback({ parameter: delegate });
		} catch (error) {
			rows = previous;
			throw error;
		}
	}
});
Object.assign(authService, {
	fetchSessionData: async (token: string) => ({
		instance: token === "admin-b" ? "tenant-b" : token === "admin-odim" ? "odim" : "tenant-a",
		role: ["admin", "admin-b", "admin-odim", "simulated-admin"].includes(token)
			? "ADMIN" : token === "supervisor" ? "SUPERVISOR" : "USER",
		userId: 7,
		...(token === "simulated-admin" ? { impersonatorId: 6 } : {})
	})
});

async function run() {
	const key = "chat_auto_finish_enabled";
	rows = [
		{ id: 1, scope: "INSTANCE", instance: "tenant-b", sectorId: null, userId: null, key, value: "true" },
		{ id: 2, scope: "USER", instance: "tenant-a", sectorId: null, userId: 7, key, value: "true" },
		{
			id: 3,
			scope: "INSTANCE",
			instance: "tenant-a",
			sectorId: null,
			userId: null,
			key: "custom_integration",
			value: "keep"
		}
	];
	const change = { key, value: "true", previousValue: null };
	await settingsService.save("tenant-a", { changes: [change] });
	assert.equal(rows.length, 4);
	await assert.rejects(() => settingsService.save("tenant-a", { changes: [change] }), /outra pessoa/);
	assert.equal(rows.length, 4, "stale save must not create duplicates");
	await settingsService.save("tenant-a", { changes: [{ ...change, value: null, previousValue: "true" }] });
	assert.equal(rows.length, 3, "restore removes only this instance's override");
	assert.equal(rows.find((row) => row.key === "custom_integration")?.value, "keep");
	assert.equal(rows.find((row) => row.scope === "USER")?.value, "true");
	await assert.rejects(
		() => settingsService.save("tenant-a", { changes: [{ ...change, key: "is_official" }] }),
		/desconhecida/
	);
	await assert.rejects(() => settingsService.save("tenant-a", { changes: [{ ...change, value: "yes" }] }), /ativado/);
	await assert.rejects(
		() =>
			settingsService.save("tenant-a", {
				changes: [{ key: "chat_auto_finish_idle_time", value: "0", previousValue: null }]
			}),
		/intervalo/
	);
	await assert.rejects(
		() =>
			settingsService.save("tenant-a", {
				changes: [change, { key: "feature_ai_enabled", value: "true", previousValue: "stale" }]
			}),
		/outra pessoa/
	);
	assert.equal(rows.length, 3, "entire batch rolls back on conflict");

	const sectorTarget = { scope: "SECTOR", sectorId: 11 };
	const userTarget = { scope: "USER", userId: 7 };
	const centerGrant = { key: TELEPHONY_RECORDINGS_CENTER_ACCESS, value: "true", previousValue: null };
	const previousCenter = process.env["TELEPHONY_RECORDINGS_CENTRAL_INSTANCE"];
	try {
		process.env["TELEPHONY_RECORDINGS_CENTRAL_INSTANCE"] = "tenant-a";
		const session = { instance: "tenant-a", sectorId: 11, userId: 7 };
		rows = [{ id: 1, scope: "SECTOR", instance: "tenant-a", sectorId: 11, userId: null, ...centerGrant }];
		assert.deepEqual((await settingsService.get("tenant-a", userTarget)).inherited[centerGrant.key], { value: "false", source: "DEFAULT" });
		await assert.rejects(() => settingsService.save("tenant-a", { target: sectorTarget, changes: [centerGrant] }), /escopo/);
		await settingsService.save("tenant-a", { target: userTarget, changes: [centerGrant] });
		assert.equal((await parametersService.getSessionParams(session))[centerGrant.key], "true");
		await settingsService.save("tenant-a", { target: userTarget, changes: [{ ...centerGrant, value: null, previousValue: "true" }] });
		assert.equal((await parametersService.getSessionParams(session))[centerGrant.key], "false");
		delete process.env["TELEPHONY_RECORDINGS_CENTRAL_INSTANCE"];
		assert.ok(!(await settingsService.get("tenant-a", userTarget)).catalog.some(setting => setting.key === centerGrant.key));
		await assert.rejects(() => settingsService.save("tenant-a", { target: userTarget, changes: [centerGrant] }), /indisponível/);
	} finally {
		if (previousCenter === undefined) delete process.env["TELEPHONY_RECORDINGS_CENTRAL_INSTANCE"];
		else process.env["TELEPHONY_RECORDINGS_CENTRAL_INSTANCE"] = previousCenter;
	}
	rows = [
		{ id: 1, scope: "INSTANCE", instance: "tenant-a", sectorId: null, userId: null, key, value: "true" },
		{ id: 2, scope: "SECTOR", instance: null, sectorId: 11, userId: null, key, value: "false" },
		{ id: 3, scope: "USER", instance: "tenant-b", sectorId: null, userId: 7, key, value: "false" }
	];
	const userSnapshot = await settingsService.get("tenant-a", userTarget);
	assert.equal(userSnapshot.values[key], null);
	assert.deepEqual(userSnapshot.inherited[key], { value: "false", source: "SECTOR" });
	assert.ok(
		!userSnapshot.catalog.some((setting) => setting.key === "require_supervisor_approval_for_contact_deletion")
	);
	assert.ok(!userSnapshot.catalog.some((setting) => setting.key === "customer_linking_bot_enabled"));
	assert.equal(
		(await settingsService.get("tenant-a", sectorTarget)).values[key],
		"false",
		"legacy sector rows remain editable"
	);
	await settingsService.save("tenant-a", {
		target: userTarget,
		changes: [{ key, value: "true", previousValue: null }]
	});
	assert.equal(
		(await parametersService.getSessionParams({ instance: "tenant-a", sectorId: 11, userId: 7 }))[key],
		"true"
	);
	await settingsService.save("tenant-a", {
		target: userTarget,
		changes: [{ key, value: null, previousValue: "true" }]
	});
	assert.equal(
		(await parametersService.getSessionParams({ instance: "tenant-a", sectorId: 11, userId: 7 }))[key],
		"false"
	);
	assert.equal(rows.find((row) => row.scope === "USER" && row.instance === "tenant-b")?.value, "false");
	await settingsService.save("tenant-a", {
		target: sectorTarget,
		changes: [{ key, value: null, previousValue: "false" }]
	});
	assert.deepEqual((await settingsService.get("tenant-a", userTarget)).inherited[key], {
		value: "true",
		source: "INSTANCE"
	});
	await settingsService.save("tenant-a", {
		target: sectorTarget,
		changes: [{ key, value: "false", previousValue: null }]
	});
	assert.equal(
		rows.find((row) => row.scope === "SECTOR")?.instance,
		"tenant-a",
		"new scoped records are tenant-bound"
	);
	await assert.rejects(
		() =>
			settingsService.save("tenant-a", {
				target: sectorTarget,
				changes: [{ key, value: "true", previousValue: null }]
			}),
		/outra pessoa/
	);
	for (const input of [
		{ scope: "SECTOR", sectorId: 22 },
		{ scope: "USER", userId: 999 },
		{ scope: "USER", userId: "1x" },
		{ scope: "USER", userId: 0 },
		{ scope: "OTHER" },
		{ scope: "INSTANCE", sectorId: 11 }
	])
		await assert.rejects(() => settingsService.get("tenant-a", input));
	await assert.rejects(
		() =>
			settingsService.save("tenant-a", {
				target: sectorTarget,
				changes: [
					{ key: "require_supervisor_approval_for_contact_deletion", value: "true", previousValue: null }
				]
			}),
		/escopo/
	);
	assert.deepEqual(
		await parametersService.getSectorParams("tenant-a", 22),
		[],
		"foreign sector cannot participate in session inheritance"
	);
	assert.equal(
		(await settingsService.get("tenant-a", { scope: "USER", userId: 8 })).inherited[key]!.source,
		"INSTANCE"
	);
	assert.deepEqual((await targets.list("tenant-a", "Ana")).users[0], { id: 7, name: "Ana", active: true });
	assert.deepEqual((await targets.list("tenant-a", "", "SECTOR")).users, []);
	rows.push({ id: 99, scope: "SECTOR", instance: null, sectorId: 11, userId: null, key, value: "true" });
	assert.equal(
		(await settingsService.get("tenant-a", sectorTarget)).values[key],
		"true",
		"latest legacy duplicate wins"
	);
	await settingsService.save("tenant-a", {
		target: sectorTarget,
		changes: [{ key, value: "false", previousValue: "true" }]
	});
	assert.deepEqual(
		rows.filter((row) => row.scope === "SECTOR" && row.sectorId === 11).map((row) => row.value),
		["false", "false"]
	);
	await settingsService.save("tenant-a", {
		target: sectorTarget,
		changes: [{ key, value: null, previousValue: "false" }]
	});
	assert.equal(
		rows.filter((row) => row.scope === "SECTOR" && row.sectorId === 11).length,
		0,
		"reset removes duplicates without leaving a hidden override"
	);

	const app = express();
	// Wait markers use the effective inherited pair and reject invalid edits atomically.
	const warning = "monitor:wait_warning_minutes", critical = "monitor:wait_critical_minutes";
	rows = [];
	const defaults = await settingsService.get("tenant-a");
	assert.equal(defaults.inherited[warning]!.value, "30");
	assert.equal(defaults.inherited[critical]!.value, "1440");
	for (const value of ["0", "-1", "1.5", "Infinity", "525601"]) {
		await assert.rejects(() => settingsService.save("tenant-a", {
			changes: [{ key: warning, value, previousValue: null }]
		}), /intervalo/);
	}
	await assert.rejects(() => settingsService.save("tenant-a", {
		changes: [{ key: warning, value: "1440", previousValue: null }]
	}), /vermelho.*maior/);
	assert.equal(rows.length, 0, "invalid wait pair rolls back its write");
	await settingsService.save("tenant-a", { changes: [
		{ key: warning, value: "60", previousValue: null },
		{ key: critical, value: "120", previousValue: null }
	] });
	await assert.rejects(() => settingsService.save("tenant-a", {
		target: sectorTarget, changes: [{ key: critical, value: "60", previousValue: null }]
	}), /vermelho.*maior/);
	assert.equal((await settingsService.get("tenant-a", sectorTarget)).values[critical], null);
	await settingsService.save("tenant-a", {
		target: sectorTarget, changes: [{ key: warning, value: "90", previousValue: null }]
	});
	await assert.rejects(() => settingsService.save("tenant-a", {
		target: userTarget, changes: [{ key: critical, value: "80", previousValue: null }]
	}), /vermelho.*maior/);
	await settingsService.save("tenant-a", {
		target: userTarget, changes: [{ key: critical, value: "180", previousValue: null }]
	});
	assert.equal((await parametersService.getSessionParams({ instance: "tenant-a", sectorId: 11, userId: 7 }))[critical], "180");
	await settingsService.save("tenant-a", { target: userTarget, changes: [{ key: critical, value: null, previousValue: "180" }] });
	assert.equal((await parametersService.getSessionParams({ instance: "tenant-a", sectorId: 11, userId: 7 }))[critical], "120");
	rows = rows.filter((row) => row.scope !== "INSTANCE" || row.instance !== "tenant-a");
	const handoff = CHAT_REASSIGN_ON_INBOUND;
	const supervision = '{"type":"supervision"}';
	const saveHandoff = (value: string | null, previousValue: string | null, userId = 7) => settingsService.save("tenant-a", {
		target: { scope: "USER", userId }, changes: [{ key: handoff, value, previousValue }]
	});
	const irrelevantSector = { id: 101, scope: "USER", instance: "tenant-a", sectorId: 11, userId: 7, key: handoff, value: supervision };
	rows.push(irrelevantSector);
	assert.equal((await settingsService.get("tenant-a")).catalog.some(setting => setting.key === handoff), false);
	assert.equal((await settingsService.get("tenant-a", userTarget)).catalog.find(setting => setting.key === handoff)?.type, "handoff-destination");
	assert.equal((await settingsService.get("tenant-a", userTarget)).values[handoff], null);
	for (const value of ["true", '{"type":"wallet","walletId":0}', '{"type":"user","userId":"9"}', '{"type":"supervision","effectiveFrom":"1900-01-01"}'])
		await assert.rejects(() => saveHandoff(value, null), /destino válido/);
	for (const userId of [7, 8, 10, 999])
		await assert.rejects(() => saveHandoff(JSON.stringify({ type: "user", userId }), null), /outro usuário ativo/);
	for (const walletId of [22, 23])
		await assert.rejects(() => saveHandoff(JSON.stringify({ type: "wallet", walletId }), null), /carteira com operadores/);
	let raw = (await saveHandoff(supervision, null)).values[handoff]!;
	assert.ok(Math.abs(Date.now() - parseChatReassignOnInbound(raw)!.effectiveFrom.getTime()) < 10_000);
	await assert.rejects(() => saveHandoff(null, null), /outra pessoa/);
	assert.equal((await saveHandoff(supervision, raw)).values[handoff], raw, "saving the same choice retains its date of effect");
	assert.equal((await parametersService.getSessionParams({ instance: "tenant-a", userId: 7 }))[handoff], undefined);
	raw = (await saveHandoff('{"type":"wallet","walletId":24}', raw)).values[handoff]!;
	assert.equal(parseChatReassignOnInbound(raw)?.type, "wallet");
	raw = (await saveHandoff('{"type":"user","userId":9}', raw)).values[handoff]!;
	assert.equal(parseChatReassignOnInbound(raw)?.type, "user");
	const markedDestination = (await saveHandoff(supervision, null, 9)).values[handoff]!;
	await assert.rejects(() => saveHandoff('{"type":"user","userId":9}', raw), /outro usuário ativo/);
	assert.equal((await saveHandoff(null, raw)).values[handoff], null);
	assert.equal(rows.find(row => row.id === irrelevantSector.id)?.value, supervision);
	await saveHandoff(null, markedDestination, 9);

	app.use(express.json());
	app.use(controller.router);
	app.use(handleRequestError as unknown as express.ErrorRequestHandler);
	const server = app.listen(0, "127.0.0.1");
	await new Promise<void>((resolve) => server.once("listening", resolve));
	try {
		const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/whatsapp/parameter-settings`;
		for (const method of ["GET", "PATCH"]) {
			assert.equal((await fetch(url, { method })).status, 401);
			assert.equal((await fetch(url, { method, headers: { Authorization: "operator" } })).status, 403);
		}
		const response = await fetch(`${url}?instance=tenant-b`, { headers: { Authorization: "admin" } });
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("cache-control"), "no-store");
		const data = (await response.json()) as { data: { values: Record<string, string | null> } };
		assert.equal(data.data.values[key], null, "query tenant must not override authenticated tenant");
		assert.equal(data.data.values["custom_integration"], undefined);
		assert.equal(
			(await fetch(`${url}?scope=SECTOR&sectorId=22`, { headers: { Authorization: "admin" } })).status,
			400
		);
		const userUrl = `${url}/users/9`;
		const userHeaders = { Authorization: "admin", "x-crm-instance": "tenant-a" };
		const patchUser = (body: object, headers = userHeaders) => fetch(userUrl, {
			method: "PATCH", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body)
		});
		const beforeScopedEdit = structuredClone(rows);
		const userSnapshot = await fetch(userUrl, { headers: userHeaders });
		assert.equal(userSnapshot.status, 200);
		assert.equal(userSnapshot.headers.get("cache-control"), "no-store");
		const scoped = await userSnapshot.json();
		assert.equal(scoped.data.target.scope, "USER");
		assert.equal(scoped.data.target.userId, 9);
		assert.equal(scoped.data.target.inheritedSectorId, 11);
		assert.equal((await fetch(userUrl, { headers: { Authorization: "admin" } })).status, 409);
		assert.equal((await fetch(userUrl, { headers: { ...userHeaders, Authorization: "operator" } })).status, 403);
		assert.equal((await fetch(userUrl, { headers: { ...userHeaders, Authorization: "admin-b" } })).status, 409);
		assert.equal((await fetch(userUrl, {
			headers: { Authorization: "admin-b", "x-crm-instance": "tenant-b" }
		})).status, 400);
		assert.equal((await fetch(`${userUrl}?scope=INSTANCE`, { headers: userHeaders })).status, 400);
		assert.equal((await fetch(`${url}/users/1e1`, { headers: userHeaders })).status, 400);

		assert.equal((await patchUser({ changes: [change], target: { scope: "INSTANCE" } })).status, 400);
		assert.equal((await patchUser({ changes: [change] }, { ...userHeaders, Authorization: "simulated-admin" })).status, 403);
		assert.equal((await patchUser({ changes: [change] }, { ...userHeaders, "x-crm-instance": "tenant-b" })).status, 409);
		assert.deepEqual(rows, beforeScopedEdit);
		assert.equal((await patchUser({ changes: [change] })).status, 200);
		assert.equal(rows.filter(row => row.scope === "USER" && row.userId === 9 && row.key === key).length, 1);
		assert.equal((await patchUser({ changes: [change] })).status, 409);
		const restored = await patchUser({ changes: [{ key, value: null, previousValue: "true" }] });
		assert.equal(restored.status, 200);
		assert.equal((await restored.json()).data.values[key], null);
		assert.deepEqual(rows, beforeScopedEdit);

		const scopedDestinations = `${userUrl}/handoff-destinations?type=user&selectedId=9`;
		const scopedOptions = await fetch(scopedDestinations, { headers: userHeaders });
		assert.equal(scopedOptions.status, 200);
		assert.deepEqual((await scopedOptions.json()).data.selected, { id: 9, name: "Camila", available: false });
		assert.equal((await fetch(`${scopedDestinations}&userId=7`, { headers: userHeaders })).status, 400);

		const pilotVars = ["ODIM_HOMOLOG_PILOT_ENABLED", "ODIM_HOMOLOG_PILOT_POLICY_FILE", "ODIM_HOMOLOG_PILOT_POLICY_SHA256"];
		const pilotBefore = pilotVars.map(name => process.env[name]);
		const pilotDir = mkdtempSync(join(tmpdir(), "wa-user-settings-"));
		const policyFile = join(pilotDir, "policy.json");
		const beforeOdim = structuredClone(rows);
		try {
			rows.push(
				{ id: 200, scope: "SECTOR", instance: "odim", sectorId: 138, userId: null, key, value: "true" },
				{ id: 201, scope: "SECTOR", instance: "tenant-a", sectorId: 1, userId: null, key, value: "false" }
			);
			const policy = JSON.stringify({
				instance: "odim", enabled: true, revision: "fixture-mapped",
				sectorIds: [138], crmSectorByWhatsappSector: { 138: 1 },
				evidence: { crmHost: "127.0.0.1", crmDatabase: "homolog-crm-odim" }
			});
			writeFileSync(policyFile, policy, "utf8");
			process.env[pilotVars[0]!] = "true";
			process.env[pilotVars[1]!] = policyFile;
			process.env[pilotVars[2]!] = createHash("sha256").update(policy).digest("hex");
			const odimHeaders = { Authorization: "admin-odim", "x-crm-instance": "odim" };
			const odimResponse = await fetch(`${url}/users/7`, { headers: odimHeaders });
			assert.equal(odimResponse.status, 200);
			const odim = (await odimResponse.json()).data;
			assert.equal(odim.target.inheritedSectorId, 138);
			assert.deepEqual(odim.inherited[key], { value: "true", source: "SECTOR" });
			assert.equal((await fetch(`${url}/users/8`, { headers: odimHeaders })).status, 409);
			process.env[pilotVars[2]!] = "0".repeat(64);
			assert.equal((await fetch(`${url}/users/7`, { headers: odimHeaders })).status, 500);
		} finally {
			rows = beforeOdim;
			for (const [index, name] of pilotVars.entries()) {
				const value = pilotBefore[index];
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
			}
			unlinkSync(policyFile);
			rmdirSync(pilotDir);
		}
		for (const authorization of [undefined, "operator"]) {
			const response = await fetch(`${url}/targets`, {
				headers: authorization ? { Authorization: authorization } : {}
			});
			assert.equal(response.status, authorization ? 403 : 401);
		}
		const transferReason = `${url}/transfer-reason?instance=tenant-b`;
		const saveTransferReason = (token: string, value: string, previousValue: string | null) =>
			fetch(transferReason, { method: "PATCH",
				headers: { Authorization: token, "Content-Type": "application/json" },
				body: JSON.stringify({ value, previousValue, target: { scope: "USER", userId: 9 } }) });
		assert.equal((await fetch(transferReason)).status, 401);
		assert.equal((await saveTransferReason("operator", "required", null)).status, 403);
		assert.equal((await saveTransferReason("supervisor", "invalid", null)).status, 400);
		assert.equal((await saveTransferReason("supervisor", "required", null)).status, 200);
		assert.equal((await saveTransferReason("supervisor", "disabled", null)).status, 409);
		assert.equal((await parametersService.getSessionParams({ instance: "tenant-a" }))["whatsapp_transfer_reason"], "required");
		assert.equal((await parametersService.getSessionParams({ instance: "tenant-b" }))["whatsapp_transfer_reason"], "disabled");
		assert.deepEqual(await (await fetch(transferReason, { headers: { Authorization: "admin-b" } })).json(), { value: null });
		assert.equal((await saveTransferReason("supervisor", "optional", "required")).status, 200);
		const calendar = `${url}/closed-dates`;
		for (const method of ["GET", "PUT", "DELETE"]) {
			const route = method === "GET" ? calendar : `${calendar}/2026-12-25`;
			assert.equal((await fetch(route, { method })).status, 401);
			assert.equal((await fetch(route, { method, headers: { Authorization: "operator" } })).status, 403);
		}
		const admin = { Authorization: "admin" };
		const handoffOptions = `${url}/handoff-destinations`;
		assert.equal((await fetch(`${handoffOptions}?userId=7&type=user`)).status, 401);
		assert.equal((await fetch(`${handoffOptions}?userId=7&type=user`, { headers: { Authorization: "operator" } })).status, 403);
		assert.equal((await fetch(`${handoffOptions}?userId=7&type=user`, { headers: { Authorization: "admin-b" } })).status, 400);
		assert.equal((await fetch(`${handoffOptions}?userId=7&type=unsupported`, { headers: admin })).status, 400);
		const readOptions = async (query: string) => (await fetch(`${handoffOptions}?userId=7&${query}`, { headers: admin })).json();
		assert.deepEqual(await readOptions("type=user&selectedId=10&instance=tenant-b"), {
			data: { options: [{ id: 9, name: "Camila" }], hasMore: false, selected: { id: 10, name: "Diego", available: false } }
		});
		assert.deepEqual(await readOptions("type=wallet&search=21&selectedId=22"), {
			data: { options: [{ id: 21, name: "Equipe Comercial" }], hasMore: false, selected: { id: 22, name: "Somente origem", available: false } }
		});
		const readCalendar = (headers: typeof admin) => fetch(`${calendar}?instance=tenant-b`, { headers }).then((result) => result.json());
		const enabled = isChatClosureCalendarEnabled();
		const oldCalendar = { data: ["2026-12-25"], enabled, calendarSource: "whatsapp" };
		for (const invalidSchema of ["raw-error", "missing", "nonconforming"] as const) {
			legacySchema = invalidSchema;
			assert.deepEqual(await readCalendar({ Authorization: "admin-b" }), oldCalendar);
			assert.match(legacyWarnings.at(-1)!, /could not read calendar schema|Unexpected WhatsApp closure dates table/);
		}
		assert.equal(legacyWarnings.length, 3, "raw and schema errors fall back only for names and log a cause");
		assert.equal(countAlter, 0, "missing or unexpected tables must not be altered");
		legacySchema = "old";
		rejectAlter = true;
		assert.deepEqual(await readCalendar({ Authorization: "admin-b" }), oldCalendar);
		assert.match(legacyWarnings.at(-1)!, /Test ALTER was refused/);
		rejectAlter = false;
		for (const result of await Promise.all([readCalendar(admin), readCalendar(admin)])) {
			assert.deepEqual(result, { data: [], enabled, calendarSource: "whatsapp", namedDates: [] });
		}
		assert.equal(countAlter, 2, "failed readiness is retried and concurrent requests share one ALTER");
		assert.equal((await fetch(`${calendar}/2026-02-30`, { method: "PUT", headers: admin })).status, 400);
		const namedDate = (name: unknown) => fetch(`${calendar}/2026-12-25?instance=tenant-b`, {
			method: "PUT", headers: { ...admin, "Content-Type": "application/json" }, body: JSON.stringify({ name })
		});
		for (const invalidName of ["  ", "a".repeat(61), "Dia 🎁", "Dia\u0000", 23]) {
			assert.equal((await namedDate(invalidName)).status, 400);
		}
		assert.equal((await namedDate("  Confraternização  ")).status, 204);
		assert.deepEqual((await readCalendar(admin)).namedDates, [{ date: "2026-12-25", name: "Confraternização" }]);
		assert.equal((await fetch(`${calendar}/2026-12-25`, { method: "PUT", headers: admin })).status, 204);
		assert.deepEqual((await readCalendar(admin)).namedDates, [{ date: "2026-12-25", name: "Confraternização" }]);
		assert.equal((await namedDate(null)).status, 204);
		assert.deepEqual((await readCalendar(admin)).namedDates, [{ date: "2026-12-25", name: null }]);
		for (const method of ["PUT", "PUT", "DELETE", "DELETE"]) {
			const result = await fetch(`${calendar}/2026-12-25?instance=tenant-b`, { method, headers: admin });
			assert.equal(result.status, 204);
			assert.deepEqual(await readCalendar(admin), {
				data: method === "PUT" ? ["2026-12-25"] : [], enabled, calendarSource: "whatsapp",
				namedDates: method === "PUT" ? [{ date: "2026-12-25", name: null }] : []
			});
			assert.deepEqual(await readCalendar({ Authorization: "admin-b" }), {
				...oldCalendar, namedDates: [{ date: "2026-12-25", name: null }]
			});
		}

		const changeDate = (method: string) => fetch(`${calendar}/2026-12-31`, { method, headers: admin });
		process.env["G02_MIGRATING_INSTANCES"] = "tenant-a";
		for (const method of ["PUT", "DELETE"]) {
			const response = await changeDate(method);
			assert.equal(response.status, 503);
			assert.equal((await response.json()).code, "G02_CALENDAR_MIGRATING");
		}
		delete process.env["G02_MIGRATING_INSTANCES"];
		process.env["G02_ENABLED_INSTANCES"] = "tenant-a";
		assert.deepEqual(await readCalendar(admin), { data: ["2026-12-31"], enabled, calendarSource: "crm" });
		assert.deepEqual(await readCalendar({ Authorization: "admin-b" }), {
			...oldCalendar, namedDates: [{ date: "2026-12-25", name: null }]
		});
		for (const method of ["PUT", "DELETE"]) {
			const response = await changeDate(method);
			assert.equal(response.status, 410);
			assert.equal((await response.json()).code, "G02_CALENDAR_MOVED");
		}
		assert.deepEqual(closedDates.map(row => row.instance), ["tenant-b"], "fenced or retired writes do not touch the old calendar");
		failCrmCalendar = true;
		assert.equal((await fetch(calendar, { headers: admin })).status, 503);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	console.log(
		"Parameter settings: validation, tenant isolation, authorization, restore and atomic batch tests passed"
	);
}

run()
	.catch((error) => {
		console.error(error);
		process.exitCode = 1;
	})
	.finally(async () => {
		Object.assign(prisma.parameter, { findMany: originalFindMany, findFirst: originalFindFirst });
		Object.assign(closedDateDelegate, originalClosedDates);
		Object.assign(prisma, { $transaction: originalTransaction });
		Object.assign(authService, { fetchSessionData: originalSession });
		Object.assign(prisma.wppSector, { findFirst: originalSectorFirst, findMany: originalSectorMany });
		Object.assign(prisma.wppWallet, { findFirst: originalWalletFirst, findMany: originalWalletMany });
		Object.assign(instances, { executeQuery: originalQuery });
		Object.assign(prisma, { $queryRaw: originalRawRead, $executeRaw: originalRawWrite });
		Logger.warning = originalLoggerWarning;
		if (previousDatabaseUrl === undefined) delete process.env["WHATSAPP_DATABASE_URL"];
		else process.env["WHATSAPP_DATABASE_URL"] = previousDatabaseUrl;
		if (previousG02 === undefined) delete process.env["G02_ENABLED_INSTANCES"];
		else process.env["G02_ENABLED_INSTANCES"] = previousG02;
		if (previousFence === undefined) delete process.env["G02_MIGRATING_INSTANCES"];
		else process.env["G02_MIGRATING_INSTANCES"] = previousFence;
		await prisma.$disconnect();
	});
