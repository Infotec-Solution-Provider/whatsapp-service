import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { randomUUID } from "node:crypto";
import { ConflictError, NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";

const actor: SessionData = { instance: "tenant-a", userId: 17, role: "SUPERVISOR", sectorId: 3, name: "Ana" };
const input = { chatId: 12, text: "Vou verificar seu pedido." };
const locks: string[] = [];
let chat: { instance: string; userId: number | null; walletId: number | null };
let phone: string, origin: number, linkedChannel: number, walletMember: boolean, enqueued: number;
let checkedAdmission: number;
let lookupStatus: string;
let recovered: { hash: string; chatId: number } | null;
const database = {
	$queryRawUnsafe: async (sql: string) => { assert.match(sql, /FOR UPDATE$/); locks.push(sql); return []; },
	wppChat: {
		findFirst: async ({ where }: { where: { instance: string } }) =>
			chat.instance === where.instance ? {
				...chat, id: input.chatId, contactId: 32, sectorId: 3, agentId: null, botId: null,
				resultId: null, isFinished: false, startedAt: new Date(1)
			} : null
	},
	wppContact: { findFirst: async () => ({ id: 32, name: "Cliente", phone, whatsappId: null }) },
	wppSector: { findFirst: async () => ({ defaultClientId: 9 }) },
	wppClient: {
		findFirst: async ({ where }: { where: { id: number } }) =>
			where.id === linkedChannel ? { id: linkedChannel, name: "Canal principal", type: "REMOTE" } : null
	},
	wppWalletUser: { findFirst: async () => walletMember ? { walletId: 26, userId: actor.userId } : null }
};

const previous = new Map<string, NodeModule | undefined>();
function stub(file: string, exports: unknown) {
	const resolved = require.resolve(file);
	previous.set(resolved, require.cache[resolved]);
	require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports } as NodeModule;
}
const stubDefault = (file: string, item: unknown) => stub(file, { __esModule: true, default: item });

let service: typeof import("./supervisor-assistant-send");
before(() => {
	stubDefault("./prisma.service", database);
	stubDefault("./contacts.service", { resolveContactAddress: (contact: { phone: string }) => contact.phone });
	stubDefault("./wallets.service", { hasMember: async () => walletMember });
	stubDefault("./whatsapp.service", { getClient: (id: number) => id === linkedChannel ? { instance: actor.instance } : null });
	stubDefault("./operator-outbound.service", {
		lookup: async (scope: { instance: string; userId: number }, key: string) => {
			assert.deepEqual(scope, { instance: actor.instance, userId: actor.userId });
			assert.match(key, /^[0-9a-f-]{36}$/);
			return recovered && { job: { payloadHash: recovered.hash, clientId: 9 },
				message: { id: 55, chatId: recovered.chatId, status: lookupStatus } };
		}
	});
	stub("./chat-channel-scope", { readChatChannelOrigins: async () => new Map([[input.chatId, origin]]) });
	stub("./operator-pause-admission.runtime", {
		admitHumanSend: async (session: SessionData, chatId: number, contactId: number, address: string) => {
			assert.equal(session.userId, actor.userId);
			assert.deepEqual([chatId, contactId, address], [input.chatId, 32, phone]);
			checkedAdmission++;
		}
	});
	stub("./operator-send.service", {
		__esModule: true,
		operatorMessageText: (user: string, text: string) => `*${user}*: ${text}`,
		default: {
			submit: async (session: SessionData, clientId: number, address: string, data: unknown, key: string,
				_file: undefined, _onStage: undefined, validate: (tx: typeof database) => Promise<void>) => {
				assert.equal(session.userId, actor.userId);
				assert.equal(clientId, 9);
				assert.equal(address, "554799121212");
				assert.deepEqual(data, { chatId: input.chatId, contactId: 32, text: input.text });
				assert.match(key, /^[0-9a-f-]{36}$/);
				await validate(database);
				enqueued++;
				return { created: true, message: { id: 55, status: "PENDING" } };
			},
			lookup: async (session: SessionData, clientId: number, key: string) => {
				assert.equal(session.userId, actor.userId);
				assert.equal(clientId, 9);
				assert.match(key, /^[0-9a-f-]{36}$/);
				return { id: 55, chatId: 12, status: lookupStatus };
			}
		}
	});
	service = require("./supervisor-assistant-send") as typeof service;
});
after(() => {
	for (const [file, original] of previous) {
		if (original) require.cache[file] = original;
		else delete require.cache[file];
	}
});
beforeEach(() => {
	chat = { instance: actor.instance, userId: actor.userId, walletId: null };
	phone = "554799121212";
	origin = linkedChannel = 9;
	walletMember = false;
	enqueued = checkedAdmission = locks.length = 0;
	lookupStatus = "PENDING";
	recovered = null;
});

test("exibe texto efetivo e congela o destino no enqueue da fila humana", async () => {
	const preview = await service.prepareAssistantText(actor, input);
	assert.deepEqual(preview.preview.details.map(item => item.value),
		["Cliente", phone, "Canal principal", "*Ana*: Vou verificar seu pedido."]);
	assert.equal(checkedAdmission, 1);
	assert.equal(enqueued, 0);
	const operationId = randomUUID();
	const result = await preview.run(operationId);
	assert.deepEqual(result, { chatId: 12, clientId: 9, attemptKey: operationId, messageId: 55, sendStatus: "QUEUED" });
	for (const table of ["chats", "contacts", "sectors", "clients", "_sector_clients"]) {
		assert(locks.some(sql => sql.includes("FROM " + table + " ")));
	}
	lookupStatus = "SENT";
	assert.equal((await service.refreshAssistantSendReceipt(actor, operationId, { status: "EXECUTED", result })).result?.["sendStatus"], "SENT");
	lookupStatus = "RECEIVED";
	assert.equal((await service.refreshAssistantSendReceipt(actor, operationId, { status: "EXECUTED", result })).result?.["sendStatus"], "DELIVERED");
	assert.equal(enqueued, 1);
});

test("recusa destinatário ou canal alterado depois da prévia", async () => {
	const preview = await service.prepareAssistantText(actor, input);
	phone = "554799131313";
	await assert.rejects(() => preview.run(randomUUID()), ConflictError);
	phone = "554799121212";
	origin = linkedChannel = 10;
	await assert.rejects(() => preview.run(randomUUID()), ConflictError);
	assert.equal(enqueued, 0);
});

test("recusa outro operador, outro tenant ou vínculo explícito revogado", async () => {
	chat.userId = 18;
	await assert.rejects(() => service.prepareAssistantText(actor, input), NotFoundError);
	chat.walletId = 26;
	walletMember = true;
	const preview = await service.prepareAssistantText(actor, input);
	walletMember = false;
	await assert.rejects(() => preview.run(randomUUID()), NotFoundError);
	assert(locks.some(sql => sql.includes("FROM wallets_users")));
	await assert.rejects(() => service.prepareAssistantText({ ...actor, instance: "tenant-b" }, input), NotFoundError);
	assert.equal(enqueued, 0);
});

test("consulta a tentativa persistida de um envio incerto sem chamar o envio outra vez", async () => {
	const preview = await service.prepareAssistantText(actor, input);
	const seed = JSON.stringify(preview.receiptSeed);
	const operationId = randomUUID();
	const unknown = { status: "UNKNOWN" } as const;
	assert.deepEqual(await service.refreshAssistantSendReceipt(actor, operationId, unknown, seed), unknown);
	recovered = { hash: "wrong-hash", chatId: input.chatId };
	assert.deepEqual(await service.refreshAssistantSendReceipt(actor, operationId, unknown, seed), unknown);
	recovered = { hash: preview.receiptSeed.payloadHash, chatId: input.chatId };
	assert.deepEqual(await service.refreshAssistantSendReceipt(actor, operationId, unknown, seed), {
		status: "EXECUTED", result: { chatId: input.chatId, clientId: 9, attemptKey: operationId, messageId: 55, sendStatus: "QUEUED" }
	});
	lookupStatus = "UNKNOWN";
	assert.equal((await service.refreshAssistantSendReceipt(actor, operationId, unknown, seed)).result?.["sendStatus"], "UNKNOWN");
	assert.equal(enqueued, 0);
});
