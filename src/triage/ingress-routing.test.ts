import assert from "node:assert/strict";
import { test } from "node:test";
import type { WppChat, WppContact, WppMessage } from "@prisma/client";

test("a primeira mensagem só inicia pelo gestor e a sessão existente precede novas regras", async () => {
	const saved = new Map<string, NodeModule | undefined>();
	const stub = (name: string, value: unknown, named = false) => {
		const id = require.resolve(name);
		saved.set(id, require.cache[id]);
		require.cache[id] = {
			id,
			filename: id,
			loaded: true,
			exports: named ? value : { __esModule: true, default: value }
		} as NodeModule;
	};
	const noop = async () => {};
	const contact = { id: 7, instance: "alpha", phone: "55111" } as WppContact;
	const msg = { id: 101, type: "chat", body: "ajuda", instance: "alpha", from: "55111", clientId: 3 } as WppMessage;
	const inbound = { ...msg, userId: null, isEdited: false, status: "RECEIVED", chatId: null } as WppMessage;
	const bot = { id: 55, instance: "alpha", sectorId: 9, contactId: 7, botId: -10, userId: null } as WppChat;
	const human = { ...bot, id: 27, botId: null, agentId: null, walletId: null, userId: 87 };
	let current: WppChat | null = null,
		keyword = false,
		block = false,
		canStart = true,
		canAssignSector = true,
		multisector = false;
	let calls: string[] = [];
	const capture = (name: string) => {
		calls.push(name);
	};
	try {
		for (const path of [
			"../services/instances.service",
			"../services/whatsapp.service",
			"../services/chat-user-preferences.service",
			"../services/message-presentation.service",
			"../services/transfer-history.service",
			"../services/parameters.service",
			"../services/users.service",
			"../message-flow/message-flow.factory",
			"../bots/bots-registry"
		])
			stub(path, {});
		stub("../services/prisma.service", { wppMessage: { findUnique: async () => inbound } });
		stub("../services/socket.service", { emit: async () => capture("previous operator notified") });
		stub("../services/messages.service", { syncMessageToLocal: async () => capture("message synchronized") });
		stub("../services/chat-reassignment.service", { tryReassign: async (chat: WppChat) => {
			capture("handoff");
			if (!canAssignSector) return { status: "no-sector" };
			return { status: "transferred", chat: { ...chat, userId: -1 }, message: { ...inbound, chatId: chat.id }, usedFallback: false };
		} });
		stub("../services/message-queue.service", { setProcessHandler() {} });
		stub("../services/contacts.service", { resolveContactAddress: () => null });
		stub("../services/chats.service", { getChatForContact: async () => current, syncChatToLocal: noop });
		stub(
			"../utils/processing-logger",
			class {
				constructor(_instance: string, private readonly name: string) {}
				log() {}
				failed() {}
				success() { if (this.name === "chat-reassignment/no-sector") capture("missing sector recorded"); }
				debug() {}
			}
		);
		stub("./trigger-notices", { enqueueTriageNotice: noop }, true);
		stub(
			"./runtime",
			{
				acceptsTriageMessage: () => true,
				consumeTriage: async () =>
					current?.botId === -10 ? { chat: current, handled: true, opened: false } : null
			},
			true
		);
		stub(
			"./triggers",
			{
				triageTriggers: {
					match: async () => {
						capture("keyword");
						return keyword ? { versionId: 8 } : null;
					}
				}
			},
			true
		);
		stub(
			"./trigger-start",
			{
				startTriggeredTriage: async (input: { type: string }) => {
					capture(input.type);
					return canStart ? { chat: bot, opened: true, ref: { id: 3, name: "Equipe", version: 1 } } : null;
				}
			},
			true
		);
		const distribution = require("../services/messages-distribution.service").default;
		distribution.resolveMessageContact = async () => contact;
		distribution.getSectors = async () => (multisector ? [{ id: 8 }, { id: 9 }] : [{ id: 9 }]);
		distribution.getFlow = async () => ({
			hasStartBot: () => block,
			getChatPayload: async (
				_log: unknown,
				_c: unknown,
				_m: unknown,
				actions: { startBot: (id: number) => Promise<unknown> }
			) => {
				capture("flow selected");
				const chosen = await actions.startBot(3);
				return chosen ? { startedBot: chosen } : { userId: 41 };
			}
		});
		distribution.processBotMessage = async () => capture("existing owner");
		distribution.insertAndNotify = async (_log: unknown, chat: WppChat) => {
			capture("insert " + chat.id);
			return msg;
		};
		distribution.checkAndSendAutoResponseMessage = async () => {
			capture("auto");
			return false;
		};
		distribution.createNewChat = async (...args: unknown[]) => {
			const decision = args[6] as { userId: number } | undefined;
			capture(decision ? "human " + decision.userId : "legacy");
			return { chat: { ...bot, id: 27, botId: null } };
		};
		distribution.initializeBotForNewChat = noop;
		distribution.addSystemMessage = noop;
		distribution.processAiAgentMessage = async () => capture("ai");
		await distribution.processMessage("alpha", 3, msg);
		assert.deepEqual(calls, ["keyword", "auto", "legacy", "insert 27", "ai"]);
		block = true;
		calls = [];
		await distribution.processMessage("alpha", 3, msg);
		assert.deepEqual(calls, ["keyword", "flow selected", "flow", "insert 55"]);
		keyword = true;
		calls = [];
		await distribution.processMessage("alpha", 3, msg);
		assert.deepEqual(calls, ["keyword", "keyword", "insert 55"]);
		current = bot;
		calls = [];
		await distribution.processMessage("alpha", 3, msg);
		assert.deepEqual(calls, ["insert 55"]);
		current = null;
		canStart = false;
		keyword = false;
		calls = [];
		await distribution.processMessage("alpha", 3, msg);
		assert.deepEqual(calls, ["keyword", "flow selected", "flow", "auto", "human 41", "insert 27", "ai"]);
		multisector = true;
		calls = [];
		await distribution.processMessage("alpha", 3, msg);
		assert.deepEqual(calls, ["keyword", "auto", "legacy", "insert 27", "ai"]);

		distribution.notifyChatStarted = async (_logger: unknown, chat: WppChat, directPush: boolean) => {
			assert.equal(chat.userId, -1);
			assert.equal(directPush, false);
			capture("supervision notified");
		};
		distribution.notifyMessage = async (_logger: unknown, received: WppMessage) => {
			assert.equal(received.chatId, human.id);
			capture("customer message notified");
		};
		current = human;
		const expected = ["handoff", "message synchronized", "previous operator notified", "supervision notified", "customer message notified"];
		calls = [];
		assert.equal((await distribution.processMessage("alpha", 3, inbound)).chatId, human.id);
		assert.deepEqual(calls, expected, "direct Gupshup ingress publishes the reassignment before the message");
		calls = [];
		await distribution.processMessageFromQueue("alpha", 3, inbound.id);
		assert.deepEqual(calls, expected, "the REMOTE processing queue uses the same reassignment path");
		calls = [];
		await distribution.processMessage("alpha", 3, inbound, undefined, false, { allowChatReassignment: false });
		assert.deepEqual(calls, ["auto", "existing owner", "insert 27", "ai"], "historical recovery bypasses the reassignment");
		calls = [];
		canAssignSector = false;
		await distribution.processMessage("alpha", 3, inbound);
		assert.deepEqual(calls, ["handoff", "missing sector recorded", "auto", "existing owner", "insert 27", "ai"]);
	} finally {
		for (const [k, v] of saved) {
			if (v) require.cache[k] = v;
			else delete require.cache[k];
		}
	}
});
