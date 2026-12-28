import assert from "node:assert/strict";
import test from "node:test";
import type { WppSchedule } from "@prisma/client";

// Load real services against isolated storage/transport doubles. No env, network or workers.
const saved = new Map<string, NodeModule | undefined>();
const stub = (path: string, value: unknown, named: Record<string, unknown> = {}) => {
	const id = require.resolve(path);
	saved.set(id, require.cache[id]);
	require.cache[id] = { id, filename: id, loaded: true, exports: { __esModule: true, default: value, ...named } } as NodeModule;
};
type Row = { id: number; instance: string; userId: number | null; walletId?: number | null; contactId: number; sectorId: number; isFinished: boolean; botId?: number | null; agentId?: number | null };
let row: Row = { id: 1, instance: "exatron", userId: 2, contactId: 10, sectorId: 5, isFinished: false };
let prefs = new Map<string, { isPinned: boolean; isMarkedUnread: boolean }>();
let failPreference = false;
const key = (v: any) => `${v.instance}:${v.userId}:${v.chatType}:${v.chatId}`;
const emitted: any[] = [];
const startRooms: string[] = [];
const transferRooms: string[] = [];
const transferHistory: unknown[][] = [];
const notices: string[] = [];
const callNotices: any[] = [];
const actionHistory: Record<string, unknown>[] = [];
let failAction = false;
const templateCalls: unknown[][] = [];
const scheduledAvatars: { instance: string; clientId: number; contactId: number; address: string | undefined }[] = [];
let avatarFeature = false;
const contact = { id: 10, instance: "exatron", isOnlyAdmin: false, isDeleted: false, address: "5551999999999" };
let pendingSchedule: WppSchedule | undefined;
let rescheduleAfterRead: Date | undefined;
const syncedSchedules: WppSchedule[] = [];
const matchSchedule = (where: any) =>
	pendingSchedule?.id === where.id && pendingSchedule?.instance === where.instance &&
	pendingSchedule?.contactId === where.contactId &&
	pendingSchedule?.scheduleDate.getTime() === where.scheduleDate.getTime() &&
	(where.AND?.[0]?.chatId === null ? pendingSchedule?.chatId === null : pendingSchedule?.chatId != null);
let contactSectorIds = [5];
let moveContactAtLock = false;
const wallet = { id: 11, instance: "exatron", name: "Comercial", memberRules: null, WppWalletUser: [{ userId: 7 }] };
const sourceWallet = { ...wallet, id: 12, name: "Relacionamento" };
const wallets = [wallet, sourceWallet];
let startAsAdmin = false;
let failTemplate = false;
let crmReturn: { campaignCompleted: boolean; allowed: number[]; rejectWrite?: boolean; writeRows: number } | undefined;
let guardedScheduleWrites: { sql: string; parameters: unknown[] }[] = [];
const withFinishContact = () => crmReturn ? { ...row, contact: { ...contact, customerId: 42 } } : { ...row };
const db: any = {
	wppClient: { findUnique: async () => ({ sectors: [
		{ id: 3, instance: "exatron", defaultClientId: 7 },
		{ id: 5, instance: "exatron", defaultClientId: 9 }
	] }) },

	wppWallet: {
		findMany: async () => [],
		findFirst: async ({ where, include }: any) => {
			const matched = wallets.find(item => where.id === item.id && where.instance === item.instance);
			if (!matched || !include) return matched ?? null;
			return { ...matched, WppWalletUser: matched.WppWalletUser.filter(member => member.userId === include.WppWalletUser.where.userId) };
		}
	},
	wppContact: { findFirst: async ({ where }: any) => where.id === contact.id && where.instance === contact.instance &&
		(where.isDeleted === undefined || where.isDeleted === contact.isDeleted) &&
		(where.isOnlyAdmin === undefined || where.isOnlyAdmin === contact.isOnlyAdmin) &&
		(!where.sectors || (contactSectorIds.includes(where.sectors.some.sectorId) && where.sectors.some.sector.instance === contact.instance)) ? contact : null },
	wppSector: { findFirst: async ({ where }: any) => [3, 5].includes(where.id) && where.instance === contact.instance
		? { defaultClientId: 9, clients: [{ id: 9 }], name: "Comercial" } : null },
	wppSchedule: {
		findMany: async ({ where }: any) => {
			if (!pendingSchedule || pendingSchedule.chatId !== null || pendingSchedule.scheduleDate > where.scheduleDate.lte) return [];
			const observed = { ...pendingSchedule, contact };
			if (rescheduleAfterRead) pendingSchedule.scheduleDate = rescheduleAfterRead;
			return [observed];
		},
		findFirst: async ({ where }: any) => matchSchedule(where) ? { ...pendingSchedule } : null,
		update: async ({ where, data }: any) => {
			if (!pendingSchedule || !matchSchedule(where)) throw new Error("No matching pending schedule");
			pendingSchedule.chatId = data.chatId;
			return { ...pendingSchedule };
		}
	},
	wppChat: {
		findUnique: async () => withFinishContact(),
		findUniqueOrThrow: async () => ({ ...row }),
		findMany: async () => [{ ...row, contact: { id: 10, customerId: null }, schedule: null }],
		findFirst: async ({ where }: any) => where.messages?.some?.wwebjsId || where.instance !== row.instance ||
			(where.contactId?.in && !where.contactId.in.includes(row.contactId)) ||
			(where.OR?.some((part: any) => part.id !== undefined || part.contactId?.in) && !where.OR.some((part: any) =>
				part.id === row.id || (!row.isFinished && part.contactId?.in.includes(row.contactId)))) ||
			(where.id !== undefined && where.id !== row.id) || (where.isFinished === false && row.isFinished) ? null : withFinishContact(),
		update: async ({ data }: any) => Object.assign(row, data),
		updateMany: async ({ where, data }: any) => {
			if (row.isFinished || ("userId" in where && where.userId !== row.userId) || ("walletId" in where && where.walletId !== row.walletId)) return { count: 0 };
			Object.assign(row, data);
			return { count: 1 };
		},
		create: async ({ data }: any) => (row = { ...row, isFinished: false, ...data })
	},
	wppMessage: {
		groupBy: async () => [], findMany: async () => [],
		findUnique: async ({ where }: any) => callNotices.find(message => message.wwebjsId === where.wwebjsId) ?? null,
		create: async ({ data }: any) => {
			const notice = { id: callNotices.length + 1, ...data };
			callNotices.push(notice);
			return notice;
		},
		updateMany: async ({ where }: any) => { assert.equal(where.instance, "exatron"); return { count: 0 }; }
	},
	chatUserPreference: {
		findMany: async ({ where }: any) => { const pref = prefs.get(key({ ...where, chatId: 1 })); return pref ? [{ chatId: 1, ...pref }] : []; },
		upsert: async ({ where, create, update }: any) => {
			if (failPreference) throw new Error("preference write failed");
			const id = key(where.instance_userId_chatType_chatId);
			prefs.set(id, { isPinned: false, ...(prefs.get(id) ?? create), ...update });
		},
		updateMany: async ({ where, data }: any) => {
			const id = key(where);
			if (prefs.has(id)) prefs.set(id, { ...prefs.get(id)!, ...data });
		}
	},
	$queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
		if (sql.includes("FROM wallets")) {
			const match = wallets.find(item => item.id === params[0] && item.instance === params[1]);
			return match ? [{ id: match.id, name: match.name }] : [];
		}
		if (moveContactAtLock && sql.includes("FROM contacts")) contactSectorIds = [9];
		return contact.instance === params[0] && contact.id === params[1] ? [{ id: contact.id }] : [];
	},
	$executeRawUnsafe: async (sql: string, ...params: unknown[]) => {
		if (sql.startsWith("INSERT INTO chat_actions")) {
			if (failAction) throw new Error("action write failed");
			const [instance, chatId, type, occurredAt, actorUserId, actorName, fromUserId, toUserId, fromSectorId, toSectorId,
				previousPriority, priority, reason, result, source] = params;
			actionHistory.push({ instance, chatId, type, occurredAt, actorUserId, actorName, fromUserId, toUserId, fromSectorId,
				toSectorId, previousPriority, priority, reason, result, source });
			return 1;
		}

		assert.match(sql, /INSERT INTO chat_transfer_history/);
		transferHistory.push(params);
		return 1;
	},
	$transaction: async (write: (tx: any) => Promise<unknown>) => {
		const before = { ...row }; const beforePrefs = structuredClone(prefs);
		const beforeSchedule = pendingSchedule ? { ...pendingSchedule } : undefined;
		const historySize = transferHistory.length;
		const actionSize = actionHistory.length;
		try {
			return await write(db);
		} catch (error) {
			row = before;
			prefs = beforePrefs;
			pendingSchedule = beforeSchedule;
			transferHistory.length = historySize;
			actionHistory.length = actionSize;
			throw error;
		}
	}
};
const noop = async () => {};
const chatDouble = { syncChatToLocal: noop };
const distributionDouble: Pick<typeof import("./messages-distribution.service").default, "addSystemMessage" | "notifyChatStarted" | "notifyAssignedOperator"> = {
	addSystemMessage: async (_chat, body) => { notices.push(body); },
	notifyChatStarted: noop, notifyAssignedOperator: () => undefined
};
const logger = { log() {}, success() {}, failed() {} };
stub("./prisma.service", db);
stub("./schedules.service", { syncScheduleToLocal: async (schedule: WppSchedule) => { syncedSchedules.push(schedule); } });
stub("./socket.service", { emit: async (event: string, room: string, data: unknown) => {
	emitted.push(data);
	if (event === SocketEventType.WppChatStarted) startRooms.push(room);
	if (event === SocketEventType.WppChatTransfer) transferRooms.push(room);
} });
stub("./instances.service", { executeQuery: async (instance: string, query: string, parameters: unknown[]) => {
	if (query === "SELECT NOME FROM operadores WHERE CODIGO = ?") {
		assert.equal(instance, session.instance);
		if (parameters[0] === 2) return [{ NOME: "Bruno Costa" }];
		throw new Error("CRM indisponível no teste");
	}
	if (query.includes("FROM operadores")) return [{ CODIGO: 7, NOME: "Operator", SETOR: 5, NIVEL: "RECEP" }];
	if (crmReturn) {
		assert.equal(instance, "exatron");
		if (query.includes("FROM resultados")) return [{ CODIGO: 36, COD_ACAO: 2, FIDELIZARCOTACAO: "SIM", NOME: "Retorno" }];
		if (query.includes("FROM campanhas_clientes")) return [{ CODIGO: 21, CAMPANHA: 12, OPERADOR: 7, CONCLUIDO: crmReturn.campaignCompleted ? "SIM" : "NAO" }];
		if (query.includes("FROM feriados")) {
			assert.deepEqual(parameters, ["2026-12-07"], "the CRM field and policy use the São Paulo date");
			assert.match(query, /AGENDA_FERIADO/);
			const allowed = crmReturn.allowed.shift();
			if (allowed === undefined) throw new Error("Calendar transport failed.");
			return [{ allowed }];
		}
		if (query.includes("FROM clientes")) return [{ CODIGO: 42, RAZAO: "Cliente" }];
		if (query.includes("FROM campanhas")) return [{ CODIGO: 12, NOME: "Campanha" }];
		if (query.startsWith("INSERT INTO historico_cli") || query.startsWith("INSERT INTO fidelizacoes")) return { affectedRows: 1 };
	}
	throw new Error("wpp_messages doesn't exist");
}, executeQueryOnce: async (instance: string, sql: string, parameters: unknown[]) => {
	assert.equal(instance, "exatron");
	assert.ok(crmReturn);
	assert.equal(row.isFinished, true, "the CRM write follows the committed WhatsApp finish");
	assert.match(sql, /EXISTS \(SELECT 1 FROM feriados WHERE DATA = \?\)/);
	guardedScheduleWrites.push({ sql, parameters });
	if (crmReturn.rejectWrite) throw new Error("CRM write response lost.");
	return { affectedRows: crmReturn.writeRows };
} });
stub("./local-sync.service", { ensureLocalTables: noop });
const officialClient = { id: 9, get instance() { return contact.instance; } };
stub("./whatsapp.service", {
	getClient: () => officialClient,
	getProfilePictureUrl: async () => null,
	prepareManualTemplate: async (_client: unknown, data: { template: { id: string } }) => {
		if (data.template.id === "archived") throw new Error("Template arquivado.");
		if (data.template.id === "wait") return { client: officialClient, template: data.template };
		return undefined;
	},
	sendTemplate: async (...args: unknown[]) => {
		await (args[6] as { beforeProviderSubmit?: () => Promise<void> } | undefined)?.beforeProviderSubmit?.();
		templateCalls.push(args);
		if (failTemplate) throw new Error("Template rejeitado pelo provedor simulado.");
	}
});
stub("./contacts.service", {
	resolveContactAddress: (row: { address?: string }) => row.address ?? null,
	findContactByAddress: async () => ({ ...contact, phone: contact.address }),
});
stub("./contact-avatar-routing.service", undefined, {
	contactAvatarsEnabled: () => avatarFeature,
	presentContactAvatars: async (_session: unknown, chats: unknown[]) => chats,
	messageAvatarAddress: (message: { from: string; to: string }) => message.from.startsWith("me:") ? message.to : message.from,
	scheduleContactAvatar: (instance: string, clientId: number | null, contact: { id: number }, address: string | undefined) => {
		if (avatarFeature && clientId) scheduledAvatars.push({ instance, clientId, contactId: contact.id, address });
	}
});
let grant: number | null = null;
let transferReasonSetting: string | null = null;
stub("./parameters.service", {
	getTransferReason: async () => transferReasonSetting,
	canTransferFromContactSearch: async (_instance: string, userId: number) => userId === grant,
	getSessionParams: async () => ({ start_chats_as_admin: String(startAsAdmin) })
});
stub("./message-queue.service", { setProcessHandler() {} });
stub("./message-presentation.service", { hydrate: async (_instance: string, values: unknown[]) => values });
stub("./message-mentions.service", {});
stub("./public-report-fields.service", {});
stub("./users.service", () => ({ setAuth() {}, getUserById: async () => ({ NOME: "Operator" }) }));
stub("../utils/processing-logger", class { log() {} success() {} failed() {} });
stub("../message-flow/message-flow.factory", {});
stub("../bots/bots-registry", {});
stub("../bots/exatron-satisfaction.bot", {});
stub("./chats.service", chatDouble);
stub("./messages.service", { syncMessageToLocal: noop });
stub("./messages-distribution.service", distributionDouble);

function real<T>(path: string): T {
	const id = require.resolve(path); delete require.cache[id];
	return require(path).default as T;
}
const preferences = real<typeof import("./chat-user-preferences.service").default>("./chat-user-preferences.service");
const distribution = real<typeof import("./messages-distribution.service").default>("./messages-distribution.service");
const notifyChatStarted = distribution.notifyChatStarted.bind(distribution);
const { SocketEventType } = require("../sdk-local") as typeof import("../sdk-local");
// ChatsService imports only the side-effect-free distribution double.
stub("./messages-distribution.service", distributionDouble);
const chats = real<typeof import("./chats.service").default>("./chats.service");
const runSchedulesJob = real<typeof import("../routines/schedules.routine").default>("../routines/schedules.routine");
chats.syncChatToLocal = noop;
const messages = real<typeof import("./messages.service").default>("./messages.service");
const session = { instance: "exatron", userId: 7, sectorId: 5, role: "RECEP", name: "Operator" };
const recipient = () => prefs.get("exatron:7:wpp:1");

test("assignment persists recipient unread, survives old reads and clears on own read", async () => {
	prefs.set("exatron:7:wpp:1", { isPinned: true, isMarkedUnread: false });
	const actor = { ...session, userId: 3, name: "Ana Lima" };
	await assert.rejects(chats.transferAttendance("test", actor, 1, 7), /perfil/);
	assert.equal(row.userId, 2);
	grant = actor.userId;
	try {
		await chats.transferAttendance("test", actor, 1, 7);
	} finally {
		grant = null;
	}
	assert.equal(row.userId, 7);
	assert.equal(notices.at(-1), "Atendimento transferido por Ana Lima.\nBruno Costa (Comercial) → Operator (Comercial)");
	assert.deepEqual(recipient(), { isPinned: true, isMarkedUnread: true });
	for (let poll = 0; poll < 3; poll++) {
		const summary = await chats.getUserChatsBySession(session, false, true, [1]);
		assert.equal(summary.chats[0]?.isUnread, true, "HTTP summary stays unread despite all messages read");
	}
	// All messages can already be READ (updateMany returns zero). A previous owner reading
	// must not acknowledge the new recipient's arrival preference.
	const originalError = console.error; console.error = () => {};
	try {
		await messages.markContactMessagesAsRead("exatron", 10, 2);
		assert.equal(recipient()?.isMarkedUnread, true);
		await messages.markContactMessagesAsRead("exatron", 10, 7);
		assert.equal(recipient()?.isMarkedUnread, false, "clears even when CRM mirror recovery returns early");
		assert.equal((await chats.getUserChatsBySession(session, false, true, [1])).chats[0]?.isUnread, false);
	} finally { console.error = originalError; }
	assert.deepEqual(emitted.at(-1), { contactId: 10, userId: 7 });
	await chats.transferAttendance("test", { instance: "exatron", userId: 7, sectorId: 5, role: "RECEP", name: "Operator" }, 1, 7);
	assert.equal(recipient()?.isMarkedUnread, true, "reassignment rearms a previously acknowledged chat");
});

test("new received chat and automatic transfers use durable recipient unread", async () => {
	(distribution as any).getFlow = async () => ({ getChatPayload: async () => ({ instance: "exatron", userId: 7, contactId: 10, sectorId: 5, type: "RECEPTIVE" }) });
	(distribution as any).addSystemMessage = noop;
	(distribution as any).notifyChatStarted = noop;
	const sector = { id: 5, instance: "exatron", name: "Sector" } as any;
	const contact = { id: 10 } as any;
	const message = { id: 5, status: "READ", clientId: 8, from: "5581999999999@s.whatsapp.net" } as any;
	prefs.clear();
	const count = scheduledAvatars.length;
	avatarFeature = true;
	try {
		await distribution.createNewChat("exatron", [sector], contact, message, logger as any, true);
		assert.deepEqual(scheduledAvatars.slice(count), [
			{ instance: "exatron", clientId: 8, contactId: 10, address: message.from }
		]);
	} finally {
		avatarFeature = false;
	}
	assert.equal(recipient()?.isMarkedUnread, true);
	assert.deepEqual(actionHistory.slice(-2).map(({ type, source, toUserId }) => ({ type, source, toUserId })), [
		{ type: "OPENED", source: "client", toUserId: null },
		{ type: "ASSIGNED", source: "system", toUserId: 7 }
	]);
	await preferences.markRead({ instance: "exatron", userId: 7 }, "wpp", 1);
	await distribution.transferChatSector(sector, contact, row as any, message);
	assert.equal(recipient()?.isMarkedUnread, true);
	await preferences.markRead({ instance: "exatron", userId: 7 }, "wpp", 1);
	await distribution.transferChatOperator(sector, { CODIGO: 7 } as any, contact, row as any, message);
	assert.equal(recipient()?.isMarkedUnread, true);
});

test("an incoming call uses the channel's routing flow once and retains the active attendance", async () => {
	const before = { ...row };
	const beforeWrite = db.$transaction;
	const beforeFlow = distribution.getFlow;
	let writes = Promise.resolve();
	db.$transaction = (execute: (tx: unknown) => Promise<unknown>) => {
		const result = writes.then(() => beforeWrite(execute));
		writes = result.then(() => {}, () => {});
		return result;
	};
	const offer = { id: "call-qa", clientId: 9, peers: ["5551999999999@s.whatsapp.net"],
		startedAt: new Date().toISOString(), video: false };
	let flows = 0;
	(distribution as any).getFlow = async (tenant: string, sectorId: number) => {
		assert.equal(tenant, "exatron");
		assert.equal(sectorId, 5, "use the sector whose default is the receiving channel");
		return { getChatPayload: async (_logger: unknown, _contact: unknown, event: { type: string; clientId: number }) => {
			assert.equal(event.type, "call_log:incoming");
			assert.equal(event.clientId, 9);
			flows++;
			return { instance: "exatron", contactId: contact.id, sectorId, userId: 7, type: "RECEPTIVE" };
		} };
	};
	try {
		row.isFinished = true;
		await Promise.all([distribution.processIncomingCall("exatron", offer), distribution.processIncomingCall("exatron", offer)]);
		assert.equal(row.userId, 7);
		assert.equal(row.isFinished, false);
		assert.equal(callNotices.length, 1);
		assert.equal(callNotices[0].clientId, 9);
		assert.match(callNotices[0].body, /Chamada de voz recebida/);
		assert.equal(recipient()?.isMarkedUnread, true);
		const routed = flows;
		await distribution.processIncomingCall("exatron", { ...offer, id: "another-call" });
		assert.equal(flows, routed, "an active conversation skips new distribution");
		row.isFinished = true;
		await distribution.processIncomingCall("exatron", offer);
		assert.equal(callNotices.length, 1, "a retry cannot reopen a finished conversation");
		assert.equal(row.isFinished, true);
	} finally {
		row = before;
		db.$transaction = beforeWrite;
		distribution.getFlow = beforeFlow;
		callNotices.length = 0;
	}
});

test("system-created chats start unread and request an avatar using the sector's channel", async () => {
	row.isFinished = true;
	prefs.clear();
	const count = scheduledAvatars.length;
	avatarFeature = true;
	try {
		await chats.systemStartNewChat({ instance: "exatron", sectorId: 5, userId: 7, contact: contact as any });
		assert.equal(recipient()?.isMarkedUnread, true);
		assert.deepEqual(scheduledAvatars.slice(count), [
			{ instance: "exatron", clientId: 9, contactId: 10, address: undefined }
		]);

		row.isFinished = true;
		await chats.systemStartNewChat({ instance: "exatron", sectorId: 99, userId: 7, contact: contact as any });
		assert.equal(scheduledAvatars.length, count + 1, "a missing default channel does not queue a refresh");
	} finally {
		avatarFeature = false;
	}
});

const scheduledReturn = (): WppSchedule => ({
	id: 21, instance: contact.instance, contactId: contact.id, sectorId: 5, scheduledBy: 2, scheduledFor: 7,
	chatId: null, description: null, scheduledAt: new Date("2000-01-01T10:00:00Z"),
	scheduleDate: new Date("2000-01-02T10:00:00Z")
});

test("the schedule job cannot open or reuse a chat after the selected return is rescheduled", async t => {
	const before = { ...row };
	const noticeCount = notices.length;
	const syncCount = syncedSchedules.length;
	t.after(() => { row = before; pendingSchedule = undefined; rescheduleAfterRead = undefined; });
	rescheduleAfterRead = new Date("2099-01-02T10:00:00Z");
	for (const isFinished of [true, false]) {
		row = { ...before, isFinished };
		pendingSchedule = scheduledReturn();
		await runSchedulesJob();
		assert.equal(row.isFinished, isFinished);
		assert.equal(pendingSchedule.chatId, null);
		assert.equal(pendingSchedule.scheduleDate, rescheduleAfterRead);
		assert.equal(notices.length, noticeCount);
		assert.equal(syncedSchedules.length, syncCount);
	}
});

test("a new scheduled chat and its link commit together with the assignment", async t => {
	const before = { ...row };
	const originalPrefs = structuredClone(prefs);
	const noticeCount = notices.length;
	const syncCount = syncedSchedules.length;
	t.after(() => { row = before; prefs = originalPrefs; pendingSchedule = undefined; failPreference = false; });
	row.isFinished = true;
	pendingSchedule = scheduledReturn();
	failPreference = true;
	await runSchedulesJob();
	assert.equal(row.isFinished, true);
	assert.equal(pendingSchedule.chatId, null);
	assert.equal(notices.length, noticeCount);
	assert.equal(syncedSchedules.length, syncCount);
	failPreference = false;
	await runSchedulesJob();
	assert.equal(row.isFinished, false);
	assert.equal(pendingSchedule.chatId, row.id);
	assert.equal(recipient()?.isMarkedUnread, true);
	assert.equal(notices.length, noticeCount + 1);
	assert.equal(syncedSchedules.at(-1)?.chatId, row.id);
});

test("a failed opening action rolls back the new conversation and leaves the avatar unqueued", async () => {
	const before = { ...row };
	const historySize = actionHistory.length;
	const avatarCount = scheduledAvatars.length;
	failAction = true;
	avatarFeature = true;
	try {
		const message = { clientId: 8, from: "5581999999999@s.whatsapp.net" } as any;
		await assert.rejects(distribution.createNewChat("exatron", [{ id: 5 }] as any, contact as any, message, logger as any, true),
			/action write failed/);
		assert.deepEqual(row, before);
		assert.equal(actionHistory.length, historySize);
		assert.equal(scheduledAvatars.length, avatarCount);
	} finally {
		failAction = false;
		avatarFeature = false;
	}
});

test("failed preference write rolls back the assignment, and sentinel users are not preferences", async () => {
	const before = { ...row }; failPreference = true;
	await assert.rejects(preferences.withUnreadAssignment((tx) => tx.wppChat.update({ where: { id: 1 }, data: { userId: 8 } })), /preference write failed/);
	assert.deepEqual(row, before);
	failPreference = false;
	const size = prefs.size;
	for (const userId of [null, -1, 0]) {
		await preferences.withUnreadAssignment(async () => ({ ...row, userId }));
	}
	assert.equal(prefs.size, size);
});

test("manual start assigns shared wallet, supervision or self and retains legacy defaults", async () => {
	distributionDouble.notifyChatStarted = notifyChatStarted;
	const supervisor = { ...session, role: "ADMIN" };
	const start = (actor: typeof session, destination?: unknown, template?: Parameters<typeof chats.startChatByContactId>[3]) =>
		chats.startChatByContactId(actor, "fixture-token", contact.id, template, destination);
	try {
		row.isFinished = true;
		prefs.clear();
		startRooms.length = 0;
		const template = { template: { id: "welcome" } } as Parameters<typeof chats.startChatByContactId>[3];
		const shared = await start(session, { type: "wallet", walletId: wallet.id }, template);
		assert.equal(shared.walletId, wallet.id);
		assert.equal(shared.userId, null);
		assert.equal(shared.sectorId, session.sectorId);
		assert.deepEqual(startRooms, ["exatron:5:monitor", "exatron:wallet:11"]);
		assert.deepEqual(templateCalls.at(-1), [session, 9, contact.address, template, shared.id, contact.id, { prepared: undefined }]);
		assert.equal(prefs.size, 0);

		row.isFinished = true;
		startRooms.length = 0;
		const supervised = await start(supervisor, { type: "supervision" });
		assert.equal(supervised.userId, -1);
		assert.equal(supervised.walletId, null);
		assert.deepEqual(startRooms, ["exatron:5:monitor", "exatron:5:admin"]);

		startAsAdmin = true;
		row.isFinished = true;
		const self = await start(supervisor, { type: "self" });
		assert.equal(self.userId, supervisor.userId);
		assert.equal(self.walletId, null);
		row.isFinished = true;
		assert.equal((await start(supervisor)).userId, -1);
	} finally {
		startAsAdmin = false;
	}
});

test("manual start rejects inaccessible or invalid destinations before creating a chat", async () => {
	const originalError = console.error;
	console.error = () => {};
	row.isFinished = true;
	const start = (actor: typeof session, destination: unknown) =>
		chats.startChatByContactId(actor, "fixture-token", contact.id, undefined, destination);
	try {
		await assert.rejects(start(session, { type: "supervision" }), /perfil/);
		await assert.rejects(start(session, { type: "wallet", walletId: -1 }), /Identificador inválido/);
		await assert.rejects(start(session, { type: "self", walletId: wallet.id }), /Destino de atendimento inválido/);
		await assert.rejects(start({ ...session, userId: 8 }, { type: "wallet", walletId: wallet.id }), /carteira/);
		await assert.rejects(start(session, { type: "wallet", walletId: 100 }), /carteira/);
		await assert.rejects(start({ ...session, instance: "other-tenant" }, { type: "self" }), /Contato não encontrado/);
		assert.equal(row.isFinished, true);
	} finally {
		console.error = originalError;
	}
});

test("directed Monitoria checks ADMIN and revalidates a Nunes contact within the start transaction", async () => {
	const before = { ...row };
	const originalError = console.error;
	console.error = () => {};
	try {
		contact.instance = "nunes";
		row = { ...row, instance: "nunes", isFinished: true };
		const actor = { ...session, instance: "nunes", role: "ADMIN" };
		const start = (user: typeof actor) => chats.startChatByContactId(user, "fixture-token", contact.id, undefined, { type: "self" }, undefined, true);
		await assert.rejects(start({ ...actor, role: "ATIVO" }), /administradores/);
		contactSectorIds = [9];
		await assert.rejects(start(actor), /Contato não encontrado/);
		contactSectorIds = [5];
		moveContactAtLock = true;
		await assert.rejects(start(actor), /Contato não encontrado/);
		assert.equal(row.isFinished, true);
		moveContactAtLock = false;
		contactSectorIds = [5];
		assert.equal((await start(actor)).sectorId, 5);
		row.isFinished = true;
		assert.equal((await start({ ...actor, sectorId: 3 })).sectorId, 3);
	} finally {
		row = before;
		contact.instance = "exatron";
		contactSectorIds = [5];
		moveContactAtLock = false;
		console.error = originalError;
	}
});

test("a stale template selection stops a manual start before creating or notifying the chat", async () => {
	row.isFinished = true;
	const before = { ...row };
	const counts = [startRooms.length, templateCalls.length, actionHistory.length, scheduledAvatars.length];
	const originalError = console.error;
	console.error = () => {};
	try {
		const template = { template: { id: "archived" } } as Parameters<typeof chats.startChatByContactId>[3];
		await assert.rejects(chats.startChatByContactId(session, "fixture-token", contact.id, template), /arquivado/);
		assert.deepEqual(row, before);
		assert.deepEqual([startRooms.length, templateCalls.length, actionHistory.length, scheduledAvatars.length], counts);
	} finally {
		console.error = originalError;
	}
});

test("waiting uses the session channel and contact without assigning a chat, and rejects active or restricted contacts", async () => {
	row.isFinished = true;
	const template = { template: { id: "wait" } } as Parameters<typeof chats.sendTemplateAndWait>[2];
	const history = actionHistory.length;
	const events = startRooms.length;
	const count = templateCalls.length;
	await chats.sendTemplateAndWait(session, contact.id, template);
	assert.deepEqual(templateCalls.at(-1)?.slice(0, 6), [session, 9, contact.address, template, null, contact.id]);
	assert.equal((templateCalls.at(-1)?.[6] as { waiting: boolean }).waiting, true);
	assert.equal(row.isFinished, true);
	assert.equal(actionHistory.length, history);
	assert.equal(startRooms.length, events);
	row.isFinished = false;
	await assert.rejects(chats.sendTemplateAndWait(session, contact.id, template), /já está atendendo/);
	row.isFinished = true;
	contact.isOnlyAdmin = true;
	try {
		await assert.rejects(chats.sendTemplateAndWait(session, contact.id, template), /indisponível/);
		await assert.rejects(chats.sendTemplateAndWait({ ...session, instance: "foreign" }, contact.id, template), /indisponível/);
		assert.equal(templateCalls.length, count + 1);
	} finally {
		contact.isOnlyAdmin = false;
	}
});

test("manual start publishes wallet assignment even if the initial template is rejected", async () => {
	row.isFinished = true;
	startRooms.length = 0;
	failTemplate = true;
	const originalError = console.error;
	console.error = () => {};
	try {
		const template = { template: { id: "welcome" } } as Parameters<typeof chats.startChatByContactId>[3];
		const destination = { type: "wallet", walletId: wallet.id };
		await assert.rejects(chats.startChatByContactId(session, "fixture-token", contact.id, template, destination), /provedor simulado/);
		assert.deepEqual(startRooms, ["exatron:5:monitor", "exatron:wallet:11"]);
		const attempts = templateCalls.length;
		await assert.rejects(chats.startChatByContactId(session, "fixture-token", contact.id, template, destination), /já está atendendo/);
		assert.equal(templateCalls.length, attempts);
	} finally {
		failTemplate = false;
		console.error = originalError;
	}
});

test("transfer moves an existing chat to the selected wallet and preserves its sector", async () => {
	row = { id: 1, instance: session.instance, userId: 2, walletId: null, contactId: contact.id,
		sectorId: session.sectorId, isFinished: false, botId: null, agentId: null };
	distributionDouble.notifyChatStarted = notifyChatStarted;
	startRooms.length = 0;
	transferRooms.length = 0;
	transferHistory.length = 0;
	prefs.clear();
	const target = { walletId: wallet.id };
	await assert.rejects(chats.transferAttendance("test", session, row.id, target), /perfil/);
	grant = session.userId;
	try {
		await chats.transferAttendance("test", session, row.id, target);
		await chats.transferAttendance("test", session, row.id, target);
	} finally {
		grant = null;
	}
	assert.equal(row.walletId, wallet.id);
	assert.equal(row.userId, null);
	assert.equal(row.sectorId, session.sectorId);
	assert.equal(prefs.size, 0);
	assert.deepEqual(transferRooms, ["exatron:user:2"]);
	assert.deepEqual(startRooms, ["exatron:5:monitor", "exatron:wallet:11"]);
	assert.equal(transferHistory.length, 1);
	assert.deepEqual(transferHistory[0]?.slice(2, 9), [2, null, 5, 5, 7, "manual", null]);
	assert.equal(notices.at(-1), "Atendimento transferido por Operator.\nBruno Costa (Comercial) → Carteira Comercial");

	startRooms.length = 0;
	transferRooms.length = 0;
	await chats.transferAttendance("test", session, row.id, { walletId: sourceWallet.id }, undefined, "Motivo ignorado");
	assert.equal(row.walletId, sourceWallet.id);
	assert.deepEqual(transferRooms, ["exatron:wallet:11"]);
	assert.deepEqual(startRooms, ["exatron:5:monitor", "exatron:wallet:12"]);
	assert.deepEqual(transferHistory[1]?.slice(2, 9), [null, null, 5, 5, 7, "manual", null]);
	assert.equal(notices.at(-1), "Atendimento transferido por Operator.\nCarteira Comercial → Carteira Relacionamento");
});

test("transfer to supervision records the old operator even when CRM names are unavailable", async () => {
	const before = { ...row };
	const actor = { ...session, role: "ADMIN", name: "Ana Lima" };
	row = { ...row, userId: 8, walletId: null, isFinished: false };
	try {
		transferReasonSetting = "required";
		const previousHistoryCount = transferHistory.length;
		await assert.rejects(chats.transferAttendance("test", actor, row.id, -1, undefined, "  "), /motivo/);
		assert.equal(row.userId, 8);
		assert.equal(transferHistory.length, previousHistoryCount);
		await chats.transferAttendance("test", actor, row.id, -1, undefined, "  Revisão pela supervisão  ");
		assert.equal(transferHistory.at(-1)?.[8], "Revisão pela supervisão");
		assert.equal(row.userId, -1);
		assert.equal(notices.at(-1), "Atendimento transferido por Ana Lima.\nOperador #8 (Comercial) → Supervisão (Comercial)");
	} finally {
		transferReasonSetting = null;
		row = before;
	}
});

test("transfer denies destinations outside membership and keeps a contact restricted to supervision out of wallets", async () => {
	row = { ...row, userId: 8, walletId: null };
	const actor = { ...session, userId: 8, role: "ADMIN" };
	await assert.rejects(chats.transferAttendance("test", actor, row.id, { walletId: wallet.id }), /carteira/);
	await assert.rejects(chats.transferAttendance("test", { ...session, instance: "other-tenant" }, row.id, { walletId: wallet.id }), /Atendimento não encontrado/);
	contact.isOnlyAdmin = true;
	try {
		await assert.rejects(chats.transferAttendance("test", { ...session, role: "ADMIN" }, row.id, { walletId: wallet.id }), /Contatos restritos/);
	} finally {
		contact.isOnlyAdmin = false;
	}
	assert.equal(row.userId, 8);
	assert.equal(row.walletId, null);
});

test("G02 guards action 2 before chat close and on either CRM write", async () => {
	const previous = process.env["G02_ENABLED_INSTANCES"];
	process.env["G02_ENABLED_INSTANCES"] = "exatron";
	const prepare = (config: NonNullable<typeof crmReturn>) => {
		// No enabled triage rules for this fixture.
		row = { id: 1, instance: "exatron", userId: 7, walletId: null, contactId: 10, sectorId: 0, isFinished: false };
		crmReturn = config;
		guardedScheduleWrites = [];
	};
	const finish = () => chats.finishChatById("test", session, row.id, 36, new Date("2026-12-08T01:00:00Z"));
	const errorMatches = (code: string, chatFinished: boolean) => (error: unknown) =>
		error instanceof Error && "code" in error && error.code === code && "chatFinished" in error && error.chatFinished === chatFinished;
	try {
		prepare({ campaignCompleted: false, allowed: [0], writeRows: 0 });
		await assert.rejects(finish, errorMatches("SCHEDULE_HOLIDAY_BLOCKED", false));
		assert.equal(row.isFinished, false);
		assert.equal(guardedScheduleWrites.length, 0);

		prepare({ campaignCompleted: false, allowed: [], writeRows: 0 });
		await assert.rejects(finish, errorMatches("SCHEDULE_HOLIDAY_CHECK_UNAVAILABLE", false));
		assert.equal(row.isFinished, false);

		for (const campaignCompleted of [false, true]) {
			prepare({ campaignCompleted, allowed: [1, 0], writeRows: 0 });
			await assert.rejects(finish, errorMatches("CHAT_FINISHED_SCHEDULE_HOLIDAY_BLOCKED", true));
			assert.equal(row.isFinished, true);
			assert.equal(guardedScheduleWrites.length, 1);
			assert.match(guardedScheduleWrites[0]!.sql, campaignCompleted ? /INSERT INTO campanhas_clientes .* FROM DUAL WHERE/ : /^UPDATE campanhas_clientes .* WHERE CODIGO = \? AND/);
			assert.ok(guardedScheduleWrites[0]!.parameters.includes("2026-12-07 22:00:00"));
			assert.equal(guardedScheduleWrites[0]!.parameters.at(-1), "2026-12-07");
		}

		prepare({ campaignCompleted: true, allowed: [1], rejectWrite: true, writeRows: 0 });
		await assert.rejects(finish, errorMatches("CHAT_FINISHED_SCHEDULE_UNCONFIRMED", true));
		assert.equal(guardedScheduleWrites.length, 1);
		await finish();
		assert.equal(guardedScheduleWrites.length, 1, "retrying an already closed chat cannot replay the CRM insert");

		prepare({ campaignCompleted: false, allowed: [1], writeRows: 1 });
		await finish();
		assert.equal(row.isFinished, true);
		assert.equal(guardedScheduleWrites.length, 1);
	} finally {
		crmReturn = undefined;
		if (previous === undefined) delete process.env["G02_ENABLED_INSTANCES"];
		else process.env["G02_ENABLED_INSTANCES"] = previous;
	}
});

test("janela CRM protege a conversa e confirma apenas o agendamento revisado", async t => {
	const env = { ADMIN_ENVIRONMENT: "homolog", SCHEDULE_WINDOW_ENABLED_INSTANCES: "infotec",
		TENANT_TRANSACTION_SECRET: "s".repeat(32), G02_ENABLED_INSTANCES: "", INSTANCES_API_URL: "http://fixture.invalid" };
	for (const [name, value] of Object.entries(env)) {
		const old = process.env[name];
		t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
		process.env[name] = value;
	}
	const original = row;
	t.after(() => { row = original; });
	const actor = { ...session, instance: "infotec" };
	const fresh = () => ({ id: 1, instance: actor.instance, userId: 7, walletId: null, contactId: 10,
		sectorId: 0, isFinished: false });
	row = fresh();
	const read = async () => ({ ...row, contact: { ...actor, id: 10, customerId: 42 } });
	t.mock.method(db.wppChat, "findFirst", read);
	t.mock.method(db.wppChat, "findUnique", read);
	let transfer = false, alterDate = false, becomesEligible = false, rejected = true, writes = 0;
	if (!db.wppChat.updateMany) {
		db.wppChat.updateMany = async () => ({ count: 0 });
		t.after(() => { delete db.wppChat.updateMany; });
	}
	t.mock.method(db.wppChat, "updateMany", async ({ where, data }: any) => {
		if (!row.isFinished && !becomesEligible) assert.equal(where.contact?.customerId, 42);
		if (transfer) row.userId = 8;
		if (row.isFinished || (where.userId !== undefined && where.userId !== row.userId) ||
			(where.contact !== undefined && where.contact.customerId !== 42)) return { count: 0 };
		Object.assign(row, data);
		return { count: 1 };
	});
	const queries = require("./instances.service").default;
	t.mock.method(queries, "executeQuery", async (instance: string, sql: string) => {
		assert.equal(instance, actor.instance);
		if (sql.includes("FROM resultados")) return [{ CODIGO: 36, COD_ACAO: 2, FIDELIZARCOTACAO: "SIM", NOME: "Retorno" }];
		if (sql.includes("FROM campanhas_clientes")) {
			assert.match(sql, /CAST\(cc\.DT_AGENDAMENTO AS CHAR\)/);
			return [{ CODIGO: 21, CAMPANHA: 12, OPERADOR: becomesEligible && !row.isFinished ? -2 : 7, CONCLUIDO: "NAO",
				originalDate: alterDate && row.isFinished ? "2026-12-15 15:00:00" : null }];
		}
		if (sql.includes("FROM clientes")) return [{ CODIGO: 42, RAZAO: "Cliente" }];
		if (sql.includes("FROM campanhas")) return [];
		if (sql.startsWith("INSERT INTO fidelizacoes")) return { affectedRows: 1 };
		throw new Error("Comando inesperado no CRM");
	});
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const input = JSON.parse(String(init.body));
		if (input.operation === "crm.repurchase") {
			assert.equal(input.action, "chatPreview");
			assert.equal(row.isFinished, false);
			return Response.json({ data: { enabled: false } });
		}
		assert.equal(input.customerId, 42);
		assert.equal(input.operatorId, 7);
		assert.equal(input.scheduledAt, "2026-12-16T09:30:00");
		if (input.operation === "crm.schedule.window") {
			assert.equal(row.isFinished, false);
			return Response.json({ data: { enabled: true, allowed: !rejected } });
		}
		assert.equal(input.operation, "crm.schedule.whatsapp");
		assert.equal(row.isFinished, true);
		assert.equal(input.expectedOperatorId, 7);
		assert.equal(input.expectedScheduledAt, null);
		writes++;
		return Response.json({ data: { scheduleId: 21 } });
	});
	const finish = () => chats.finishChatById("test", actor, row.id, 36, new Date("2026-12-16T12:30:00Z"));
	await assert.rejects(finish, /horário/);
	assert.equal(row.isFinished, false);
	rejected = false;
	transfer = true;
	await assert.rejects(finish, /atendimento mudou/);
	assert.equal(row.isFinished, false);
	row = fresh();
	transfer = false;
	alterDate = true;
	await assert.rejects(finish, { code: "CHAT_FINISHED_SCHEDULE_UNCONFIRMED" });
	assert.equal(writes, 0);
	row = fresh();
	alterDate = false;
	// A campanha só passou a aceitar agendamento após a finalização da conversa.
	becomesEligible = true;
	await assert.rejects(finish, { code: "CHAT_FINISHED_SCHEDULE_UNCONFIRMED" });
	assert.equal(row.isFinished, true);
	assert.equal(writes, 0);
	row = fresh();
	becomesEligible = false;
	await finish();
	assert.equal(row.isFinished, true);
	assert.equal(writes, 1);
	await finish();
	assert.equal(writes, 1);
});

test("recompra verifica a data antes de fechar, registra só o pedido e nunca repete uma gravação incerta", async t => {
	const env = { ADMIN_ENVIRONMENT: "homolog", TENANT_TRANSACTION_SECRET: "r".repeat(32),
		SCHEDULE_WINDOW_ENABLED_INSTANCES: "suprimaxxi", G02_ENABLED_INSTANCES: "", INSTANCES_API_URL: "http://fixture.invalid" };
	for (const [name, value] of Object.entries(env)) {
		const old = process.env[name];
		t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
		process.env[name] = value;
	}
	const original = row;
	t.after(() => { row = original; });
	const actor = { ...session, instance: "infotec" };
	const fresh = () => ({ id: 1, instance: actor.instance, userId: 8, walletId: null, contactId: 10,
		sectorId: 0, isFinished: false });
	row = fresh();
	const read = async () => ({ ...row, contact: { ...actor, id: 10, customerId: 42 } });
	t.mock.method(db.wppChat, "findFirst", read);
	t.mock.method(db.wppChat, "findUnique", read);
	if (!db.wppChat.updateMany) {
		db.wppChat.updateMany = async () => ({ count: 0 });
		t.after(() => { delete db.wppChat.updateMany; });
	}
	t.mock.method(db.wppChat, "updateMany", async ({ where, data }: any) => {
		if (row.isFinished) return { count: 0 };
		assert.equal(where.contact?.customerId, 42);
		assert.equal(where.userId, 8);
		Object.assign(row, data);
		return { count: 1 };
	});
	let action = 2, completed = false;
	const queries = require("./instances.service").default;
	t.mock.method(queries, "executeQuery", async (instance: string, sql: string) => {
		assert.equal(instance, actor.instance);
		if (sql.includes("FROM resultados")) return [{ CODIGO: 36, COD_ACAO: action, FIDELIZARCOTACAO: "SIM", NOME: "Retorno" }];
		if (sql.includes("FROM campanhas_clientes"))
			return [{ CODIGO: 21, CAMPANHA: 12, OPERADOR: 8, CONCLUIDO: completed ? "SIM" : "NAO", originalDate: null }];
		if (sql.includes("FROM clientes")) return [{ CODIGO: 42, RAZAO: "Cliente" }];
		if (sql.includes("FROM campanhas")) return [];
		if (sql.startsWith("INSERT INTO fidelizacoes")) return { affectedRows: 1 };
		throw new Error("O retorno precisa passar pela transação do CRM");
	});
	let mode = "BLOCKED", writes = 0, lost = false;
	let preview: Record<string, unknown> | undefined;
	t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
		const input = JSON.parse(String(init.body));
		assert.equal(input.operation, "crm.repurchase");
		assert.equal(input.chatId, row.id);
		assert.equal(input.actorId, actor.userId);
		assert.equal(input.target.operatorId, 8);
		assert.equal(input.target.expectedCompleted, completed);
		if (action === 2) assert.equal(input.target.scheduledAt, "2026-12-16T09:30:00");
		else assert.equal(input.automatic, true);
		const pending = mode === "REQUEST";
		if (input.action === "chatPreview") {
			assert.equal(row.isFinished, false);
			if (mode === "OFFLINE") throw new Error("offline");
			if (mode === "WINDOW") return Response.json({ code: "TENANT_SCHEDULE_WINDOW_BLOCKED" }, { status: 409 });
			if (mode === "BLOCKED" || !input.repurchase?.confirmed)
				return Response.json({ code: "TENANT_REPURCHASE_" + mode }, { status: 409 });
			preview = input;
			return Response.json({ data: { enabled: true, pending } });
		}
		assert.deepEqual(input, { ...preview, action: "chatWrite" });
		assert.equal(row.isFinished, true);
		writes++;
		if (lost) throw new Error("unknown commit");
		return Response.json({ data: { enabled: true, pending, ...(pending ? { requestId: 51 } : { scheduleId: 21 }) } });
	});
	const finish = (confirmed = false) => chats.finishChatById("test", actor, row.id, 36,
		action === 2 ? new Date("2026-12-16T12:30:00Z") : null, undefined,
		confirmed ? { repurchase: { confirmed: true as const, reason: "Cliente pediu" } } : {});
	await assert.rejects(finish(true), /\[RECOMPRA_BLOQUEAR\]/);
	assert.equal(row.isFinished, false);
	// Instâncias ainda deve conseguir bloquear a janela da Infotec mesmo se WhatsApp habilitar só a Suprimaxxi.
	mode = "WINDOW";
	await assert.rejects(finish(true), /horário não está disponível/);
	assert.equal(row.isFinished, false);
	mode = "OFFLINE";
	await assert.rejects(finish(), { code: "CRM_SCHEDULE_CHECK_UNAVAILABLE" });
	assert.equal(row.isFinished, false);
	mode = "REQUEST";
	await assert.rejects(finish(), /\[RECOMPRA_SOLICITAR\]/);
	assert.equal(row.isFinished, false);
	assert.equal(writes, 0);
	assert.deepEqual(await finish(true), { repurchasePending: true });
	assert.deepEqual(preview?.["repurchase"], { confirmed: true, reason: "Cliente pediu" });
	assert.equal(writes, 1);
	row = fresh();
	mode = "CONFIRM";
	action = 12;
	await assert.rejects(finish(), /\[RECOMPRA_CONFIRMAR\]/);
	assert.equal(row.isFinished, false);
	await finish(true);
	assert.equal(writes, 2);
	row = fresh();
	action = 10;
	completed = true;
	lost = true;
	await assert.rejects(finish(true), { code: "CHAT_FINISHED_SCHEDULE_UNCONFIRMED" });
	assert.equal(row.isFinished, true);
	await finish(true);
	assert.equal(writes, 3);
});

test.after(() => { for (const [id, previous] of saved) { if (previous) require.cache[id] = previous; else delete require.cache[id]; } });
