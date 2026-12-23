import assert from "node:assert/strict";
import { test } from "node:test";
import type { WppChat, WppClient, WppContact, WppMessage } from "@prisma/client";
import type { Message } from "../types/whatsapp-api.types";
import type { TemplateReply } from "./meta-template-inbound";

const instance = "alpha";
const token = "a".repeat(32);
const from = "5511987654321";
const base = { id: "wamid.new", from, timestamp: "1794499012" };
const button = { type: "button" as const, button: { text: "Comprar", payload: "ip:" + token + ":1" } };
const form = (response_json: string) => ({ type: "interactive" as const,
	interactive: { type: "nfm_reply" as const, nfm_reply: { response_json } } });
const message = { instance, clientId: 8, id: 17, type: "button", from, wabaId: base.id,
	chatId: null, contactId: null, userId: null, sentAt: new Date(), status: "RECEIVED" } as WppMessage;
const contact = { id: 3, instance, phone: from } as WppContact;
const human = { id: 5, instance, userId: 41, sectorId: 12, contactId: 3 } as WppChat;
const bot = { ...human, userId: null, botId: -10 };
const origin = { originalMessageId: 16, sectorId: 12, userId: 41, contactId: 3 };
const first = { instance, id: 7, isActive: true, WABAAccountId: "account", WABAPhoneId: "first" } as WppClient;
const second = { ...first, id: 8, WABAPhoneId: "second" };

test("respostas oficiais de templates usam apenas eventos do contato e número confirmados", async t => {
	const saved = new Map<string, NodeModule | undefined>();
	const stub = (path: string, value: unknown, named = false) => {
		const id = require.resolve(path);
		saved.set(id, require.cache[id]);
		require.cache[id] = { id, filename: id, loaded: true, exports: named ? value : { __esModule: true, default: value } } as NodeModule;
	};
	t.after(() => { for (const [key, old] of saved) { if (old) require.cache[key] = old; else delete require.cache[key]; } });
	const noop = async () => {};
	const logs: unknown[] = [];
	const calls: string[] = [];
	let available = true, paused = false, published = false, failNextResolution = false;
	let clients = [second];
	let current: WppChat | null = null;
	let nextReply: TemplateReply = { ...origin, target: { type: "record" } };
	const recorded = new Map<number, TemplateReply>();
	const inputs: Array<Record<string, unknown>> = [];
	const rows: WppMessage[] = [];
	const update = async (id: number, patch: Partial<WppMessage>) => {
		const row = rows.find(m => m.id === id);
		assert.ok(row);
		Object.assign(row, patch);
		return { ...row };
	};
	const database = {
		wppClient: { findFirstOrThrow: async () => first, findMany: async () => clients },
		wppContact: { findUnique: async () => null },
		wppMessage: {
			findFirst: async ({ where }: any) => rows.find(m => m.wabaId === where.wabaId) ?? null,
			findUnique: async ({ where }: any) => rows.find(m => m.id === where.id) ?? null,
			updateMany: async ({ where, data }: any) => {
				const row = rows.find(m => m.id === where.id);
				if (!row || row.chatId !== null || row.contactId !== null) return { count: 0 };
				await update(where.id, data);
				calls.push("link");
				return { count: 1 };
			}
		},
		wppChat: { create: async ({ data }: any) => { calls.push("open"); return { ...data, id: 9 }; } },
		$transaction: async (fn: any) => fn(database)
	};
	for (const name of ["./instances.service", "./whatsapp.service", "./transfer-history.service", "./parameters.service",
		"./users.service", "../message-flow/message-flow.factory", "../bots/bots-registry", "./message-presentation.service",
		"./message-reactions.service", "./files.service", "./socket.service"]) stub(name, {});
	stub("./contacts.service", { resolveContactAddress: () => null });
	stub("./message-queue.service", { setProcessHandler() {} });
	stub("./functional-health-probe-registry.service", { handleOfficialInbound: async () => ({ handled: false }) });
	stub("./waba-reaction-receipts.service", { WabaReactionReceiptsService: class {} }, true);
	stub("./prisma.service", database);
	stub("./messages.service", { updateMessage: update, syncMessageToLocal: noop, insertMessage: async (data: WppMessage) => {
		const row = { ...message, ...data, id: rows.length + 100 };
		rows.push(row);
		return { ...row };
	} });
	stub("./chat-user-preferences.service", { withUnreadAssignment: database.$transaction });
	stub("./chats.service", { getChatForContact: async () => current, syncChatToLocal: noop });
	stub("./contact-avatar-routing.service", { scheduleContactAvatar() {}, messageAvatarAddress() {}, contactAvatarsEnabled: () => false }, true);
	stub("./contact-identity-lock", { lockActiveContactRow: noop }, true);
	stub("./chat-channel-scope", { findChatForContactChannel: async () => current, findLegacyChatReassignmentCandidate: async () => null }, true);
	stub("./chat-action-writer", { recordChatOpening: async () => calls.push("opening") }, true);
	stub("./sectors.service", { lockReceivingSector: async () => available }, true);
	stub("../message-flow/distribution-reads", { distributionReads: {
		operators: async () => [{ CODIGO: 41, SETOR: 12, ATIVO: "SIM" }], eligible: async () => new Set([41]),
		sessions: async () => [{ data: { instance, userId: 41, sectorId: 12 }, onlineTokens: ["online"], isPaused: paused }]
	} }, true);
	stub("../triage/runtime", { acceptsTriageMessage: () => true, hasTriageIngress: async () => published,
		consumeTriage: async () => { calls.push("consume"); return null; } }, true);
	stub("../triage/triggers", { triageTriggers: { catalog: async () => published ? [{ channelId: 8, botId: 4, versionId: 30 }] : [] } }, true);
	stub("../triage/trigger-start", { startTriggeredTriage: async (input: any) => {
		assert.equal(input.expectedVersion, 30);
		assert.equal(input.eventKey, String(input.message.id));
		assert.equal(input.botId, 4);
		assert.equal(input.channelId, 8);
		assert.deepEqual(input.flowFields, { nome: "Dado privado" });
		calls.push("bot");
		await update(input.message.id, { chatId: bot.id, contactId: contact.id });
		return { chat: bot, opened: true };
	} }, true);
	stub("./chat-reassignment.service", { tryReassign: async () => assert.fail("não deve transferir o atendimento") });
	stub("./meta-template-delivery.service", {
		getRecordedTemplateReply: async (_instance: string, _clientId: number, id: number) => recorded.get(id) ?? null,
		resolveTemplateReply: async (input: any) => {
			if (failNextResolution) {
				failNextResolution = false;
				throw new Error("Database " + JSON.stringify(input.flowFields));
			}
			assert.equal(input.instance, instance);
			assert.equal(input.contactId, contact.id);
			assert.equal(input.clientId, 8);
			inputs.push(input);
			recorded.set(input.incomingId, nextReply);
			return nextReply;
		}
	}, true);
	stub("../utils/processing-logger", class {
		processName = "waba";
		constructor(...args: unknown[]) { logs.push(args); }
		log(...args: unknown[]) { logs.push(args); }
		failed(...args: unknown[]) { logs.push(args); }
		success(...args: unknown[]) { logs.push(args); }
	});
	const { templateReplyHints, routeTemplateReply } = require("./meta-template-inbound") as typeof import("./meta-template-inbound");
	const { resolveWabaInbound } = require("../triage/waba-channel") as typeof import("../triage/waba-channel");
	const parser = (require("../parsers/waba-message.parser") as typeof import("../parsers/waba-message.parser")).default;
	const waba = (require("./waba.service") as typeof import("./waba.service")).default;
	const distribution = require("./messages-distribution.service").default;
	distribution.resolveMessageContact = async () => contact;
	distribution.notifyMessage = async () => calls.push("notify");
	distribution.notifyChatStarted = async () => calls.push("started");
	const receive = (data: Message) => waba.handleWebhookEntry(instance, { entry: [{ id: "account", changes: [{ field: "messages",
		value: { metadata: { display_phone_number: "5511888888888", phone_number_id: "second" }, messages: [data] } }] }] });

	await t.test("com e sem bot ativo a conta precisa ser inequívoca e o canal precisa ser o do webhook", async () => {
		for (published of [false, true]) {
			assert.deepEqual(await resolveWabaInbound(first, "second", "account", true), { client: second, verified: true });
			assert.equal((await resolveWabaInbound(first, "second", "account", false)).client.id, published ? 8 : 7);
		}
		published = false;
		assert.equal((await resolveWabaInbound(first, "second", "other", true)).verified, false);
		clients = [second, { ...second, id: 9 }];
		assert.deepEqual(await resolveWabaInbound(first, "second", "account", true), { client: first, verified: false });
		clients = [];
		assert.equal((await resolveWabaInbound(first, "inactive", "account", true)).verified, false);
		clients = [second];
	});

	await t.test("só texto, imagem e áudio sem citação permitem a busca de uma espera espontânea", async () => {
		for (const type of ["text", "audio", "image"]) {
			const data = { ...base, type } as Message;
			assert.deepEqual(templateReplyHints(data), { quotedWabaId: null, allowSpontaneous: true });
			assert.deepEqual(templateReplyHints({ ...data, context: { id: "wamid.quote", from } }),
				{ quotedWabaId: "wamid.quote", allowSpontaneous: false });
		}
		assert.equal(templateReplyHints({ ...base, type: "video" } as Message), null);
		assert.equal(templateReplyHints({ ...base, ...button, button: { text: "Comprar", payload: "Comprar" } }), null);
		assert.equal(templateReplyHints({ ...base, ...form("invalid") }), null);
		assert.equal(templateReplyHints({ ...base, ...form('{"flow_token":"x"}') }), null);
		assert.equal((await parser.parse(8, "company", instance, { ...base, ...form("invalid") })).body, "Formulário recebido");
	});

	await t.test("clique em produto é gravado uma única vez sem abrir conversa, inclusive ao reprocessar pela fila", async () => {
		nextReply = { ...origin, target: { type: "record" }, cardIndex: 2, cardTitle: "Produto escolhido" };
		const payload = button.button.payload + ":2";
		const data = { ...base, ...button, button: { ...button.button, payload }, context: { id: "wamid.quote", from } };
		await Promise.all([receive(data), receive(data)]);
		await distribution.processMessageFromQueue(instance, 8, rows[0]!.id);
		assert.equal(rows.length, 1);
		assert.equal(rows[0]!.contactId, 3);
		assert.equal(rows[0]!.quotedId, 16);
		assert.equal(rows[0]!.chatId, null);
		assert.equal(rows[0]!.body, "Botão: Comprar · Produto escolhido");
		assert.equal(inputs[0]?.["payload"], payload);
		assert.equal(inputs[0]?.["quotedWabaId"], "wamid.quote");
		assert.equal(inputs.length, 1);
		assert.deepEqual(calls.splice(0), ["link"]);
	});

	await t.test("respostas preservam o atendimento humano e o bot atual mesmo havendo outra regra", async () => {
		nextReply = { ...origin, target: { type: "sector", sectorId: 48 } };
		for (current of [human, bot]) {
			await receive({ ...base, ...button, id: "wamid.open." + rows.length });
			assert.equal(rows.at(-1)!.chatId, current.id);
			assert.deepEqual(calls.splice(0), ["notify"]);
		}
		current = null;
	});

	await t.test("associa o setor e o operador de origem disponível, com distribuição comum quando não for possível", async () => {
		await receive({ ...base, ...button, id: "wamid.sector" });
		assert.deepEqual(calls.splice(0), ["open", "opening", "link", "started", "notify"]);
		available = false;
		assert.equal(await routeTemplateReply(instance, 8, contact, message, nextReply), null);
		available = true;
		nextReply = { ...origin, target: { type: "origin" } };
		paused = true;
		assert.equal(await routeTemplateReply(instance, 8, contact, message, nextReply), null);
		paused = false;
		assert.equal(await routeTemplateReply(instance, 8, { ...contact, isOnlyAdmin: true }, message, nextReply), null);
		rows.push({ ...message });
		const hit = await routeTemplateReply(instance, 8, contact, message, nextReply);
		assert.equal(hit?.chat?.userId, 41);
		assert.equal(hit?.chat?.sectorId, 12);
		assert.deepEqual(calls.splice(0), ["open", "opening", "link"]);
	});

	await t.test("um Flow só inicia o bot publicado e não imprime o token ou as respostas em logs e histórico", async () => {
		nextReply = { ...origin, target: { type: "bot", sectorId: 12, botId: 4 }, flow: { bot: { nome: "Dado privado" }, ai: {} } };
		assert.equal(await routeTemplateReply(instance, 8, contact, message, nextReply), null);
		published = true;
		const raw = JSON.stringify({ flow_token: "ipf:" + token, nome: "Dado privado" });
		const data = { ...base, ...form(raw), id: "wamid.flow" };
		await receive(data);
		await receive(data);
		assert.deepEqual(calls.splice(0), ["bot", "started", "notify"]);
		assert.deepEqual(inputs.at(-1)?.["flowFields"], { nome: "Dado privado" });
		assert.equal(rows.at(-1)!.body, "Formulário recebido");
		assert.ok(!JSON.stringify([logs, rows]).includes("Dado privado"));
		assert.ok(!JSON.stringify([logs, rows]).includes(token));
	});

	await t.test("uma falha entre inserção e correlação preserva o sigilo e retoma a mesma mensagem", async () => {
		nextReply = { ...origin, target: { type: "record" } };
		const data = { ...base, ...form(JSON.stringify({ flow_token: "ipf:" + token, nome: "Dado privado" })), id: "wamid.retry" };
		failNextResolution = true;
		await assert.rejects(receive(data), /WABA_TEMPLATE_CORRELATION_FAILED/);
		const savedId = rows.at(-1)!.id;
		assert.equal(rows.at(-1)!.contactId, null);
		await receive(data);
		assert.equal(rows.at(-1)!.id, savedId);
		assert.equal(rows.at(-1)!.contactId, contact.id);
		assert.deepEqual(calls.splice(0), ["link"]);
		assert.ok(!JSON.stringify([logs, rows]).includes("Dado privado"));
		assert.equal((await receive(data)).ignored, true);
		recorded.set(savedId, { ...nextReply, contactId: 99 });
		await assert.rejects(receive(data), /WABA_MESSAGE_IDENTITY_MISMATCH/);
		await assert.rejects(distribution.processMessageFromQueue(instance, 8, savedId), /WABA_MESSAGE_IDENTITY_MISMATCH/);
		assert.deepEqual(calls.splice(0), []);
	});

	await t.test("distribuição padrão encaminha à IA somente a seleção privada autorizada para o turno", async () => {
		const ai = { ordem: "Dado privado" };
		nextReply = { ...origin, target: { type: "normal" }, flow: { bot: {}, ai } };
		distribution.getSectors = async () => [{ id: 12 }, { id: 13 }];
		distribution.checkAndSendAutoResponseMessage = async () => false;
		distribution.createNewChat = async (...args: unknown[]) => {
			assert.equal(args[8], true);
			return { chat: human, alreadyOpen: false };
		};
		distribution.initializeBotForNewChat = noop;
		distribution.addSystemMessage = noop;
		distribution.processAiAgentMessage = async (...args: unknown[]) => {
			assert.deepEqual(args[6], ai);
			calls.push("ai");
		};
		const data = { ...base, ...form(JSON.stringify({ flow_token: "ipf:" + token,
			ordem: "Dado privado", outro: "Campo não autorizado" })), id: "wamid.normal" };
		await receive(data);
		assert.deepEqual(calls.splice(0), ["consume", "started", "notify", "ai"]);
		assert.ok(!JSON.stringify([logs, rows]).includes("Dado privado"));
		assert.ok(!JSON.stringify([logs, rows]).includes("Campo não autorizado"));
	});
});
