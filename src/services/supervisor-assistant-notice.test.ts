import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { ConflictError, NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";

const session: SessionData = { instance: "fixture-a", userId: 7, role: "SUPERVISOR", sectorId: 3, name: "Ana" };
const input = { chatId: 42, text: "Aviso de operação" };
const token = "fixture-session-token";
const storedMessages: Array<Record<string, unknown>> = [];
const events: string[] = [];
const directoryQueries: number[] = [];
let chat: { isGroup: boolean; groupName: string | null; isFinished: boolean; wppGroupId: string | null; memberIds: number[] };
let directoryIdentity: number | null;
let transactionActive = false;
let socketFailure = false;
let bridgeChecks = 0;

const database = {
	$transaction: async <T>(run: (tx: unknown) => Promise<T>, options: { isolationLevel: string }) => {
		assert.equal(options.isolationLevel, "Serializable");
		transactionActive = true;
		try {
			return await run(database);
		} finally {
			transactionActive = false;
		}
	},
	$queryRawUnsafe: async (sql: string, ...params: unknown[]) => {
		assert.equal(transactionActive, true);
		assert.ok(sql.endsWith("FOR UPDATE"));
		if (sql.includes("FROM internalchats")) assert.deepEqual(params, [session.instance, input.chatId]);
		else assert.deepEqual(params, [input.chatId]);
		return [{ id: input.chatId }];
	},
	internalChat: {
		findFirst: async ({ where }: { where: { id: number; instance: string; participants: { some: { userId: number } } } }) => {
			if (where.instance !== session.instance || where.id !== input.chatId || !chat.memberIds.includes(where.participants.some.userId)) return null;
			return { ...chat, participants: chat.memberIds.map((userId) => ({ userId })) };
		}
	},
	internalMessage: {
		create: async ({ data }: { data: Record<string, unknown> }) => {
			assert.equal(transactionActive, true);
			storedMessages.push(data);
			return { ...data, id: storedMessages.length };
		}
	}
};

const previous = new Map<string, NodeModule | undefined>();
function stub(path: string, exports: unknown) {
	const resolved = require.resolve(path);
	previous.set(resolved, require.cache[resolved]);
	require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports } as NodeModule;
}
const stubDefault = (path: string, value: unknown) => stub(path, { __esModule: true, default: value });

let notice: typeof import("./supervisor-assistant-notice");
before(() => {
	class SilentProcess { log() {} success() {} failed() {} }
	stubDefault("./prisma.service", database);
	stubDefault("./socket.service", {
		emit: async (type: string, room: string) => {
			assert.equal(transactionActive, false);
			assert.equal(room, "fixture-a:internal-chat:42");
			if (socketFailure) throw new Error("socket offline");
			events.push(type);
		}
	});
	stubDefault("./parameters.service", {
		isInternalGroupWhatsappSyncEnabled: async () => {
			bridgeChecks++;
			return true;
		}
	});
	stubDefault("./message-presentation.service", { hydrate: async (_instance: string, rows: unknown[]) => rows });
	stubDefault("../utils/processing-logger", SilentProcess);
	stub("../utils/file-upload-trace", { createUploadTraceLogger: () => ({ info() {}, error() {} }) });
	stubDefault("./users.service", () => ({
		setAuth: (credential: string) => { assert.equal(credential, token); },
		getUserById: async (userId: number) => {
			directoryQueries.push(userId);
			return { CODIGO: directoryIdentity ?? userId, NOME_EXIBICAO: "Beatriz", NOME: "Beatriz Costa" };
		}
	}));
	for (const path of [
		"./files.service", "./internal-whatsapp-senders.service",
		"./internal-whatsapp-message-queue.service", "./whatsapp.service", "./ops-alerts",
		"./chat-user-preferences.service", "../utils/whatsapp-audio-converter"
	]) stubDefault(path, {});
	notice = require("./supervisor-assistant-notice") as typeof import("./supervisor-assistant-notice");
});
after(() => {
	for (const [path, cached] of previous) {
		if (cached) require.cache[path] = cached;
		else delete require.cache[path];
	}
});
beforeEach(() => {
	chat = { isGroup: true, groupName: "Operação", isFinished: false, wppGroupId: null, memberIds: [15, 7, 12] };
	storedMessages.length = 0;
	events.length = 0;
	directoryQueries.length = 0;
	directoryIdentity = null;
	bridgeChecks = 0;
	socketFailure = false;
});

test("local notice is persisted as the confirming author and bypasses the WhatsApp bridge", async () => {
	const { scope, preview } = await notice.prepareInternalNotice(session, input, token);
	assert.equal(scope.isGroup, true);
	assert.deepEqual(scope.participantIds, [7, 12, 15]);
	assert.equal(preview.details.at(-1)?.value, input.text);
	assert.deepEqual(await notice.executeInternalNotice(session, input, scope), { chatId: 42, messageId: 1 });
	assert.equal(storedMessages[0]?.["from"], "user:7");
	assert.equal(storedMessages[0]?.["status"], "RECEIVED");
	assert.equal(storedMessages[0]?.["body"], input.text);
	assert.equal(bridgeChecks, 0);
	assert.equal(events.length, 1);
	assert.equal(directoryQueries.length, 0);
});

test("scope and membership are revalidated before writing", async () => {
	await assert.rejects(() => notice.prepareInternalNotice({ ...session, instance: "fixture-b" }, input, token), NotFoundError);
	const { scope } = await notice.prepareInternalNotice(session, input, token);
	chat.memberIds.push(27);
	await assert.rejects(() => notice.executeInternalNotice(session, input, scope), ConflictError);
	chat.memberIds = [12, 15];
	await assert.rejects(() => notice.executeInternalNotice(session, input, scope), NotFoundError);
	assert.equal(storedMessages.length, 0);
});

test("closed and linked groups are rejected, even when linked between preview and execution", async () => {
	const { scope } = await notice.prepareInternalNotice(session, input, token);
	chat.isFinished = true;
	await assert.rejects(() => notice.executeInternalNotice(session, input, scope), ConflictError);
	chat.isFinished = false;
	chat.wppGroupId = "fixture@g.us";
	await assert.rejects(() => notice.executeInternalNotice(session, input, scope), ConflictError);
	assert.equal(storedMessages.length, 0);
	assert.equal(bridgeChecks, 0);
});

test("a local socket failure does not turn an already stored notice into a failed operation", async () => {
	const { scope } = await notice.prepareInternalNotice(session, input, token);
	socketFailure = true;
	assert.deepEqual(await notice.executeInternalNotice(session, input, scope), { chatId: 42, messageId: 1 });
	assert.equal(storedMessages.length, 1);
	assert.equal(bridgeChecks, 0);
});

test("direct notice resolves only the other participant and stays in the active internal conversation", async () => {
	chat = { isGroup: false, groupName: null, isFinished: false, wppGroupId: null, memberIds: [12, 7] };
	const { scope, preview } = await notice.prepareInternalNotice(session, input, token);
	assert.deepEqual(scope, { isGroup: false, groupName: null, participantIds: [7, 12] });
	assert.deepEqual(directoryQueries, [12]);
	assert.deepEqual(preview.details[0], { label: "Destinatário", value: "Beatriz (#12)" });
	assert.deepEqual(await notice.executeInternalNotice(session, input, scope), { chatId: 42, messageId: 1 });
	assert.equal(storedMessages[0]?.["from"], "user:7");
	assert.equal(storedMessages[0]?.["body"], input.text);
	assert.equal(bridgeChecks, 0);
});

test("direct notice rejects another user's chat and an invalid pair before consulting the directory", async () => {
	chat = { isGroup: false, groupName: null, isFinished: false, wppGroupId: null, memberIds: [12, 15] };
	await assert.rejects(() => notice.prepareInternalNotice(session, input, token), NotFoundError);
	chat.memberIds = [7, 12, 15];
	await assert.rejects(() => notice.prepareInternalNotice(session, input, token), ConflictError);
	chat.memberIds = [7];
	await assert.rejects(() => notice.prepareInternalNotice(session, input, token), ConflictError);
	chat.memberIds = [7, 12];
	chat.wppGroupId = "fixture@g.us";
	await assert.rejects(() => notice.prepareInternalNotice(session, input, token), ConflictError);
	assert.equal(directoryQueries.length, 0);
	assert.equal(storedMessages.length, 0);
});

test("direct notice rejects a changed recipient, a changed chat type and a new bridge before persisting", async () => {
	chat = { isGroup: false, groupName: null, isFinished: false, wppGroupId: null, memberIds: [7, 12] };
	directoryIdentity = 15;
	await assert.rejects(() => notice.prepareInternalNotice(session, input, token), NotFoundError);
	directoryIdentity = null;
	const { scope } = await notice.prepareInternalNotice(session, input, token);
	chat.memberIds = [7, 15];
	await assert.rejects(() => notice.executeInternalNotice(session, input, scope), ConflictError);
	chat.memberIds = [7, 12];
	chat.isGroup = true;
	await assert.rejects(() => notice.executeInternalNotice(session, input, scope), ConflictError);
	chat.isGroup = false;
	chat.wppGroupId = "fixture@g.us";
	await assert.rejects(() => notice.executeInternalNotice(session, input, scope), ConflictError);
	assert.equal(storedMessages.length, 0);
	assert.equal(bridgeChecks, 0);
});
