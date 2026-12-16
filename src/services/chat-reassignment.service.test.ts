import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { Prisma, WppChat, WppContact, WppMessage } from "@prisma/client";
import { CHAT_REASSIGN_ON_INBOUND } from "../parameters/chat-reassign-on-inbound";
import { InstanceQueryUnavailableError } from "../sdk-local/instance.client";
import { currentDatabaseTenant } from "../utils/database-tenant-context";

const instance = "exatron";
const contact = { id: 19, instance, isOnlyAdmin: false } as WppContact;
const original = { id: 31, instance, contactId: contact.id, userId: 87, walletId: null, sectorId: 16,
	isFinished: false, isSchedule: false, botId: null, agentId: null, startedAt: new Date("2026-10-30T12:23:00.000Z") } as WppChat;
const inbound = { id: 211, instance, from: "555199999999", clientId: 5, contactId: null, chatId: null,
	isEdited: false, status: "RECEIVED", sentAt: new Date("2026-12-03T20:06:00.000Z") } as WppMessage;
const supervised = JSON.stringify({ type: "supervision", effectiveFrom: "2026-12-03T20:05:00.000Z" });
const toWallet = JSON.stringify({ type: "wallet", walletId: 20, effectiveFrom: "2026-12-03T20:05:00.000Z" });
const toUser = JSON.stringify({ type: "user", userId: 88, effectiveFrom: "2026-12-03T20:05:00.000Z" });
const fingerprint = (wallet: { WppWalletUser: { userId: number }[] }) => JSON.stringify(wallet.WppWalletUser);
const user = { id: 88, name: "Pessoa de teste", isAdmin: false };
const wallet = { id: 20, name: "Carteira de teste", memberRules: null, WppWalletUser: [{ userId: 88 }] };

let chat: WppChat;
let message: WppMessage;
let policies: Map<number, string>;
let channel: number | null;
let canReceive: boolean;
let failAudit: boolean;
let recipientAvailable: boolean;
let directoryUnavailable: boolean;
let currentWallet: typeof wallet;
let audit: unknown[][];
let assignments: Prisma.WppChatWhereInput[];
let targetCalls: string[];

const tx = {
	parameter: { findFirst: async ({ where }: { where: Prisma.ParameterWhereInput }) => {
		assert.equal(currentDatabaseTenant(), instance);
		assert.equal(where.instance, instance);
		assert.equal(where.key, CHAT_REASSIGN_ON_INBOUND);
		assert.equal(where.scope, "USER");
		assert.equal(where.sectorId, null);
		return { value: policies.get(Number(where.userId)) ?? null };
	} },
	wppContact: { findFirst: async () => contact },
	wppWallet: { findFirst: async () => currentWallet },
	$queryRawUnsafe: async (sql: string) => sql.includes("wallets") ? [{ id: wallet.id }] : [],
	wppChat: {
		findFirst: async () => chat.isFinished ? null : chat,
		findFirstOrThrow: async () => chat,
		updateMany: async ({ where, data }: { where: Prisma.WppChatWhereInput; data: Prisma.WppChatUpdateManyMutationInput }) => {
			assignments.push(where);
			if (Object.entries(where).some(([key, value]) => chat[key as keyof WppChat] !== value)) return { count: 0 };
			chat = { ...chat, ...data } as WppChat;
			return { count: 1 };
		}
	},
	wppMessage: {
		findFirst: async () => message.chatId !== null ? message : null,
		findFirstOrThrow: async () => message,
		updateMany: async ({ where, data }: { where: Prisma.WppMessageWhereInput; data: Prisma.WppMessageUpdateManyMutationInput }) => {
			assert.equal(where.instance, instance);
			assert.equal(where.clientId, inbound.clientId);
			assert.equal(where.chatId, null);
			if (message.chatId !== null || where.id !== message.id) return { count: 0 };
			message = { ...message, ...data } as WppMessage;
			return { count: 1 };
		}
	},
	$executeRawUnsafe: async (_sql: string, ...values: unknown[]) => {
		if (failAudit) throw new Error("falha no histórico");
		audit.push(values);
		return 1;
	}
};

async function transaction<T>(execute: (session: typeof tx) => Promise<T>): Promise<T> {
	const previous = { chat, message, audits: audit.length };
	try { return await execute(tx); }
	catch (error) { ({ chat, message } = previous); audit.length = previous.audits; throw error; }
}

function stub(path: string, exports: object) {
	const id = require.resolve(path);
	require.cache[id] = { id, filename: id, loaded: true, exports: { __esModule: true, ...exports } } as NodeModule;
}

stub("./prisma.service", { default: { ...tx, $transaction: transaction } });
stub("./chat-reassign-destinations.service", { default: {
	user: async () => {
		targetCalls.push("user");
		if (directoryUnavailable) throw new InstanceQueryUnavailableError(instance, "CRM indisponível");
		return recipientAvailable ? user : null;
	},
	wallet: async () => { targetCalls.push("wallet"); return recipientAvailable ? { ...wallet, membershipFingerprint: fingerprint(wallet) } : null; }
}, walletMembershipFingerprint: fingerprint });
stub("./chat-user-preferences.service", { default: { withUnreadAssignment: transaction } });
stub("./chat-channel-scope", { readChatChannelOrigins: async () => new Map([[original.id, channel]]) });
stub("./sectors.service", { lockReceivingSector: async () => canReceive });

const service = (require("./chat-reassignment.service") as typeof import("./chat-reassignment.service")).default;

beforeEach(() => {
	chat = original;
	message = inbound;
	policies = new Map([[87, supervised]]);
	channel = 5;
	canReceive = true;
	failAudit = false;
	recipientAvailable = true;
	directoryUnavailable = false;
	currentWallet = wallet;
	audit = [];
	assignments = [];
	targetCalls = [];
});

const attempt = (sectorId: number | null = 16, peer = contact) => service.tryReassign(original, peer, inbound, 5, sectorId);

test("a primeira mensagem transfere o mesmo atendimento e registra o vínculo e a auditoria", async () => {
	assert.equal((await attempt()).status, "transferred");
	assert.equal(chat.id, original.id);
	assert.equal(chat.startedAt, original.startedAt);
	assert.equal(chat.userId, -1);
	assert.equal(message.chatId, original.id);
	assert.equal(message.contactId, contact.id);
	assert.deepEqual(audit[0]?.slice(0, 8), [instance, original.id, 87, -1, 16, 16, null, "auto-inbound-reassignment"]);
	assert.equal((await attempt()).status, "changed");
	assert.equal(audit.length, 1);
});

test("usuário e carteira entram como destinos distintos e carteira é identificada no histórico", async () => {
	policies.set(87, toUser);
	assert.equal((await attempt()).status, "transferred");
	assert.equal(chat.userId, 88);
	assert.equal(chat.walletId, null);
	chat = original;
	message = inbound;
	policies.set(87, toWallet);
	assert.equal((await attempt()).status, "transferred");
	assert.equal(chat.userId, null);
	assert.equal(chat.walletId, 20);
	assert.match(String(audit[1]?.[8]), /Carteira #20/);
});

test("carteira alterada durante o encaminhamento cai na supervisão", async () => {
	policies.set(87, toWallet);
	currentWallet = { ...wallet, WppWalletUser: [] };
	const result = await attempt();
	assert.equal(result.status, "transferred");
	assert.ok(result.status === "transferred" && result.usedFallback);
	assert.equal(chat.userId, -1);
	assert.equal(audit.length, 1);
});

test("usuário indisponível ou atendimento restrito cai na supervisão", async () => {
	policies.set(87, toUser);
	recipientAvailable = false;
	assert.equal((await attempt()).status, "transferred");
	assert.equal(chat.userId, -1);
	chat = original;
	message = inbound;
	policies.set(87, toWallet);
	recipientAvailable = true;
	assert.equal((await attempt(16, { ...contact, isOnlyAdmin: true })).status, "transferred");
	assert.deepEqual(targetCalls, ["user"]);
	assert.equal(chat.userId, -1);
});

test("instabilidade no diretório não bloqueia a entrega quando a supervisão está disponível", async () => {
	policies.set(87, toUser);
	directoryUnavailable = true;
	assert.equal((await attempt()).status, "transferred");
	assert.equal(chat.userId, -1);
});

test("falha de auditoria reverte a atribuição e permite retry sem duplicação", async () => {
	failAudit = true;
	await assert.rejects(attempt(), /falha no histórico/);
	assert.equal(chat.userId, 87);
	assert.equal(message.chatId, null);
	assert.equal(audit.length, 0);
	failAudit = false;
	assert.equal((await attempt()).status, "transferred");
	assert.equal(audit.length, 1);
});

test("mudança de responsável ou canal concorrente é preservada", async () => {
	chat = { ...original, userId: 41 };
	assert.deepEqual(await attempt(), { status: "changed", linkedMessage: null });
	assert.equal(chat.userId, 41);
	chat = original;
	channel = 11;
	assert.deepEqual(await attempt(), { status: "changed", linkedMessage: null });
	assert.equal(chat.userId, 87);
	assert.equal(message.chatId, null);
	assert.equal(audit.length, 0);
});

test("sinalização ausente, mensagem anterior e automação ativa não alteram o chat", async () => {
	policies.clear();
	assert.deepEqual(await attempt(), { status: "skipped" });
	policies.set(87, supervised);
	assert.equal(await service.activePolicy(original, { ...inbound, sentAt: new Date("2026-12-03T20:04:00.000Z") }), null);
	assert.equal(await service.activePolicy({ ...original, agentId: 5 }, inbound), null);
	assert.equal(await service.activePolicy({ ...original, botId: 2 }, inbound), null);
	assert.deepEqual(await attempt(null), { status: "no-sector" });
	canReceive = false;
	assert.deepEqual(await attempt(), { status: "no-sector" });
	assert.deepEqual(assignments, []);
});

test("retry validado associa a mensagem ao atendimento atual uma única vez", async () => {
	chat = { ...original, userId: 41 };
	const first = await service.linkRetryToExistingChat(chat, inbound);
	assert.equal(first?.linked, true);
	const second = await service.linkRetryToExistingChat(chat, inbound);
	assert.equal(second?.linked, false);
	assert.equal(second?.message.chatId, original.id);
	assert.equal(chat.userId, 41);
	assert.equal(audit.length, 0);
});
