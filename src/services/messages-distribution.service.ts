import { lockReceivingSector } from "./sectors.service";
import { createHash } from "node:crypto";
import {
	SocketEventType,
	SocketServerAdminRoom,
	SocketServerChatRoom,
	SocketServerMonitorRoom,
	SocketServerUserRoom,
	SocketServerWalletRoom,
	User,
	WppMessageEventData
} from "../sdk-local";
import { sanitizeErrorMessage } from "@in.pulse-crm/utils";
import axios from "axios";
import { env } from "node:process";
import {
	AutomaticResponseRule,
	AutomaticResponseSchedule,
	Prisma,
	WppChat,
	WppContact,
	WppMessage,
	WppMessageStatus,
	WppSector
} from "@prisma/client";
import { InternalServerError } from "@rgranatodutra/http-errors";
import MessageFlow from "../message-flow/message-flow";
import MessageFlowFactory from "../message-flow/message-flow.factory";
import { messageFlowCache } from "../message-flow/message-flow-cache";
import ProcessingLogger from "../utils/processing-logger";
import resolveContactIdentity from "../utils/resolve-contact-identity";
import { contactAvatarsEnabled, messageAvatarAddress, scheduleContactAvatar } from "./contact-avatar-routing.service";
import {
	buildAiAgentProcessPayload,
	buildInternalServiceHeaders,
	getAiAgentProcessMessageUrl,
	summarizeAiAgentProcessPayload
} from "../utils/ai-agent-request";
import chatsService from "./chats.service";
import { findChatForContactChannel, findLegacyChatReassignmentCandidate } from "./chat-channel-scope";
import chatReassignmentService, { type ChatReassignmentOutcome } from "./chat-reassignment.service";
import chatUserPreferencesService from "./chat-user-preferences.service";
import contactsService from "./contacts.service";
import messageQueueService from "./message-queue.service";
import { pauseAdmissionFailure } from "./operator-pause-admission";
import messagesService from "./messages.service";
import messagePresentationService from "./message-presentation.service";
import messageMentionsService from "./message-mentions.service";
import prismaService from "./prisma.service";
import socketService from "./socket.service";
import transferHistoryService from "./transfer-history.service";
import { recordChatAssignment, recordChatOpening } from "./chat-action-writer";
import whatsappService from "./whatsapp.service";
import botsRegistry from "../bots/bots-registry";
import { acceptsTriageMessage, consumeTriage, hasTriageIngress, TRIAGE_CHAT_MARKER } from "../triage/runtime";
import { startTriggeredTriage } from "../triage/trigger-start";
import { triageTriggers } from "../triage/triggers";
import type { ChatPayload } from "../message-flow/base/base.step";
import { enqueueTriageNotice } from "../triage/trigger-notices";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { lockActiveContactRow } from "./contact-identity-lock";
import { createFlowEntry, INCOMING_CALL_OPENING_PREFIX } from "../message-flow/incoming-event";
import { getRecordedTemplateReply, resolveTemplateReply } from "./meta-template-delivery.service";
import { routeTemplateReply, type ReplyHints, type TemplateReply } from "./meta-template-inbound";

type MessageStatusProvider = "wwebjs" | "waba";

interface ProcessMessageStatusOptions {
	statusTimestamp?: string | number | Date | null;
	throwIfNotFound?: boolean;
}

interface ProcessInboundOptions {
	allowChatReassignment?: boolean;
	legacyChatId?: number;
	replyHints?: ReplyHints | null;
	recordedReply?: TemplateReply | null;
	privateReply?: boolean;
}

interface MessageStatusLookupRow {
	id: number;
	instance: string;
	chatId: number | null;
	contactId: number | null;
	status: WppMessageStatus;
	statusTimestamp: string | null;
}

class MessageStatusTargetNotFoundError extends Error {
	constructor(public readonly provider: MessageStatusProvider | "gupshup", public readonly externalId: string) {
		super(`Mensagem não encontrada para atualização de status (${provider}:${externalId})`);
		this.name = "MessageStatusTargetNotFoundError";
	}
}


class MessagesDistributionService {

	private async resolveMessageContact(
		instance: string,
		message: WppMessage,
		contactName?: string | null
	): Promise<WppContact> {
		if (message.contactId !== null) {
			const linkedContact = await contactsService.resolveContactForMessage(instance, message.contactId);
			if (linkedContact) {
				return linkedContact;
			}
		}

		const identifier = message.from.startsWith("me:") ? message.to : message.from;
		const identity = resolveContactIdentity(identifier, contactName);
		return contactsService.getOrCreateContact(
			instance,
			identity.name,
			identity.phone,
			identity.whatsappId
		);
	}

	// Only individual assignments have a single push recipient.
	public notifyAssignedOperator(
		process: ProcessingLogger | null,
		chat: Pick<WppChat, "id" | "instance" | "userId" | "walletId" | "isFinished">,
		event: "new_message" | "new_conversation",
	): number | undefined {
		const secret = env["PUSH_NOTIFICATIONS_SECRET"];
		if (!secret || !chat.userId || chat.userId <= 0 || chat.walletId || chat.isFinished) return;
		const userId = chat.userId;
		const usersApiUrl = (env["USERS_API_RL"] || "http://localhost:8001").replace(/\/$/, "");
		const payload = {
			event,
			title: event === "new_message" ? "Nova mensagem de WhatsApp" : "Nova conversa de WhatsApp",
			body: event === "new_message" ? "Abra o CRM para ler a mensagem." : "Uma conversa foi atribuída a você.",
			url: `/${encodeURIComponent(chat.instance)}?pushChat=${chat.id}`,
			tag: `whatsapp:${chat.instance}:${chat.id}`,
		};
		void axios.post(`${usersApiUrl}/api/_internal/push-notifications`, { userId, instance: chat.instance, payload }, {
			headers: { "x-inpulse-push-secret": secret },
			timeout: 10_000,
		}).catch(() => {
			process?.log(`Falha ao enviar push de WhatsApp para a conversa ${chat.id}.`);
		});
		return userId;
	}

	private isIncomingCustomerMessage(message: WppMessage): boolean {
		return !["me:", "system", "bot:", "thirdparty:"].some((prefix) => message.from.startsWith(prefix));
	}

	private getStatusPriority(status: WppMessageStatus): number {
		switch (status) {
			case "PENDING":
				return 0;
			case "SENT":
				return 1;
			case "RECEIVED":
				return 2;
			case "READ":
				return 3;
			case "DOWNLOADED":
				return 4;
			case "ERROR":
				return 5;
			case "REVOKED":
				return 6;
			default:
				return -1;
		}
	}

	private normalizeStatusTimestamp(input?: string | number | Date | null): number | null {
		if (input === null || input === undefined) {
			return null;
		}

		if (input instanceof Date) {
			const dateValue = input.getTime();
			return Number.isNaN(dateValue) ? null : dateValue;
		}

		if (typeof input === "number") {
			if (!Number.isFinite(input)) {
				return null;
			}
			return input < 1e12 ? Math.trunc(input * 1000) : Math.trunc(input);
		}

		const trimmed = input.trim();
		if (!trimmed) {
			return null;
		}

		if (/^\d+$/.test(trimmed)) {
			const asNumber = Number(trimmed);
			if (!Number.isFinite(asNumber)) {
				return null;
			}
			return trimmed.length <= 10 ? Math.trunc(asNumber * 1000) : Math.trunc(asNumber);
		}

		const parsedDate = Date.parse(trimmed);
		return Number.isNaN(parsedDate) ? null : parsedDate;
	}

	private shouldApplyStatus(
		currentStatus: WppMessageStatus,
		incomingStatus: WppMessageStatus,
		currentTimestamp: number | null,
		incomingTimestamp: number | null
	): boolean {
		if (incomingTimestamp !== null && currentTimestamp !== null) {
			if (incomingTimestamp > currentTimestamp) {
				return true;
			}
			if (incomingTimestamp < currentTimestamp) {
				return false;
			}
		}

		if (incomingTimestamp !== null && currentTimestamp === null) {
			return true;
		}

		const currentPriority = this.getStatusPriority(currentStatus);
		const incomingPriority = this.getStatusPriority(incomingStatus);

		return incomingPriority >= currentPriority;
	}

	private async getMessageForStatus(provider: MessageStatusProvider, externalId: string): Promise<MessageStatusLookupRow | null> {
		const idColumn = provider === "waba" ? "waba_id" : "wwebjs_id";

		const rows = await prismaService.$queryRawUnsafe<MessageStatusLookupRow[]>(
			`SELECT
				id,
				instance,
				chat_id AS chatId,
				contact_id AS contactId,
				status,
				status_timestamp AS statusTimestamp
			 FROM messages
			 WHERE ${idColumn} = ?
			 LIMIT 1`,
			externalId
		);

		return rows[0] || null;
	}

	public async getFlow(instance: string, sectorId: number): Promise<MessageFlow> {
		return messageFlowCache.get(instance, sectorId, () => MessageFlowFactory.createMessageFlow(instance, sectorId));
	}

	private async getSectors(clientId: number) {
		const client = await prismaService.wppClient.findUnique({
			where: { id: clientId },
			include: { sectors: true }
		});

		if (!client || !client.sectors || client.sectors.length === 0) {
			throw new Error("Setor não encontrado para esta instância.");
		}

		return client.sectors;
	}

	public async processIncomingCall(instance: string, offer: {
		id: string; clientId: number; peers: string[]; startedAt: string; video: boolean;
	}): Promise<void> {
		const phone = offer.peers.find(peer => peer.endsWith("@s.whatsapp.net"));
		const address = phone ?? offer.peers[0];
		if (!address) return;
		const contacts = (await Promise.all([...new Set([address, ...offer.peers])].map(
			peer => contactsService.findContactByAddress(instance, peer, true)
		))).filter(contact => contact !== null);
		if (contacts.some(contact => contact.isBlocked || contact.isDeleted)) return;
		const active = { instance, isFinished: false };
		const contactIds = [...new Set(contacts.map(contact => contact.id))];
		if (contactIds.length && await prismaService.wppChat.findFirst({
			where: { ...active, contactId: { in: contactIds } }, select: { id: true }
		})) return;
		const identity = resolveContactIdentity(address);
		const contact = contacts[0] ?? await contactsService.getOrCreateContact(
			instance, identity.name, identity.phone, identity.whatsappId, true
		);
		if (contact.isDeleted || contact.isBlocked) return;
		const sectors = (await this.getSectors(offer.clientId)).filter(sector => sector.instance === instance);
		sectors.sort((a, b) => Number(b.defaultClientId === offer.clientId) - Number(a.defaultClientId === offer.clientId) || a.id - b.id);
		const sector = sectors[0];
		if (!sector) return;

		const key = INCOMING_CALL_OPENING_PREFIX + createHash("sha256")
			.update(JSON.stringify([instance, offer.clientId, offer.id])).digest("hex");
		if (await prismaService.wppMessage.findUnique({ where: { wwebjsId: key }, select: { id: true } })) return;
		const logger = new ProcessingLogger(instance, "incoming-call-distribution", key, {});
		const entry = createFlowEntry(contact, "", new Date(offer.startedAt), "call");
		entry.clientId = offer.clientId;
		const flow = await this.getFlow(instance, sector.id);
		const decision = await flow.getChatPayload(logger, contact, entry, { startBot: async () => null });
		const { systemMessage, ...assignment } = decision;
		const noticeText = offer.video ? "Chamada de vídeo recebida pelo WhatsApp." : "Chamada de voz recebida pelo WhatsApp.";
		const { openingNotice, ...chat } = await chatUserPreferencesService.withUnreadAssignment(async tx => {
			await lockActiveContactRow(tx, instance, contact.id);
			const known = await tx.wppMessage.findUnique({ where: { wwebjsId: key }, select: { chatId: true } });
			const existing = await tx.wppChat.findFirst({
				where: {
					instance,
					OR: [
						{ isFinished: false, contactId: { in: [...new Set([contact.id, ...contactIds])] } },
						...(known?.chatId ? [{ id: known.chatId }] : [])
					]
				}
			});
			if (existing) return { ...existing, openingNotice: null };
			const created = await tx.wppChat.create({ data: { ...assignment, startedAt: new Date() } });
			await recordChatOpening(tx, created, { source: "client" });
			const openingNotice = await tx.wppMessage.create({ data: {
				instance, wwebjsId: key, chatId: created.id, contactId: contact.id, clientId: offer.clientId,
				from: "system", to: "system", type: "chat", status: "RECEIVED",
				body: systemMessage ? `${noticeText} ${systemMessage}` : noticeText,
				sentAt: entry.sentAt, timestamp: String(entry.sentAt.getTime())
			} });
			return { ...created, openingNotice };
		}, { instance, recipientId: assignment.userId }, Prisma.TransactionIsolationLevel.ReadCommitted);
		if (!openingNotice) return;
		await chatsService.syncChatToLocal(chat);
		await messagesService.syncMessageToLocal(openingNotice);
		await this.notifyChatStarted(logger, chat);
		await this.notifyMessage(logger, openingNotice);
		logger.success({ chatId: chat.id });
	}

	/**
	 * Aciona o agente de IA (ai-service) para a mensagem recebida no chat.
	 * `msg` é a mensagem já inserida no chat; o texto vai no payload para o
	 * gatilho Palavra-chave, mas nunca no log.
	 */
	private async processAiAgentMessage(
		chat: WppChat,
		contact: WppContact,
		clientId: number | null,
		logger: ProcessingLogger,
		msg?: WppMessage,
		newlyLinkedInbound = false,
		flowFields?: Record<string, string>
	) {
		const rawAgentId = chat.agentId ?? null;

		if (chat.botId && rawAgentId === null) {
			logger.log(`Chat ${chat.id} possui bot tradicional ativo (${chat.botId}); IA reativa não será acionada.`);
			return;
		}

		const agentId = rawAgentId !== null && rawAgentId !== undefined ? Number(rawAgentId) : null;
		if (agentId !== null && !Number.isFinite(agentId)) {
			logger.log(`Agent ID inválido: ${rawAgentId}`);
			return;
		}

		if (agentId !== null) {
			logger.log(`Processando mensagem com agente de IA ID ${agentId}`);
		} else {
			logger.log(`Processando mensagem com seleção automática de agente de IA para o chat ${chat.id}`);
		}
		const requestPayload = buildAiAgentProcessPayload({
			chatId: chat.id,
			instance: chat.instance,
			contact: {
				id: contact.id,
				customerId: contact.customerId ?? null,
				phone: contact.phone
			},
			clientId,
			agentId,
			...(flowFields && process.env["INTERNAL_SERVICE_TOKEN"]?.trim() && { flowFields }),
			message: msg ? { id: msg.id, body: msg.body, type: msg.type } : null
		});

		logger.debug(
			"Acionando ai-service para processamento do agente de IA",
			summarizeAiAgentProcessPayload(requestPayload)
		);

		try {
			const axios = (await import("axios")).default;
			const response = await axios.post(
				getAiAgentProcessMessageUrl(),
				newlyLinkedInbound && agentId !== null ? { ...requestPayload, newlyLinkedInbound } : requestPayload,
				{ timeout: 30000, headers: buildInternalServiceHeaders() }
			);
			logger.debug("Resposta recebida do ai-service para o agente de IA", flowFields ? { status: response.status } : response.data);
		} catch (err: unknown) {
			const errMsg = flowFields ? "Falha ao processar formulário privado." : err instanceof Error ? err.message : String(err);
			logger.log(`Erro ao acionar agente de IA: ${errMsg}`);
		}
	}

	/**
	 * Processa bot ativo em um chat existente
	 */
	private async processBotMessage(chat: WppChat, contact: WppContact, msg: WppMessage, logger: ProcessingLogger) {
		logger.log(`Verificando se o chat tem bot ativo para processar a mensagem. Bot ID: ${chat.botId}`);
		if (!chat.botId) return;

		const botId = Number(chat.botId);
		if (!Number.isFinite(botId)) {
			logger.log(`Bot ID inválido para registry lookup: ${chat.botId}`);
			return;
		}

		const bot = botsRegistry.get(botId);
		if (!bot) {
			logger.log(`Bot ID ${botId} não encontrado no registry`);
			return;
		}

		logger.log(`Processando mensagem com bot ID ${botId}`);
		await bot.processMessage(chat, contact, msg);
	}

	/**
	 * Inicializa bot em um novo chat
	 */
	private async initializeBotForNewChat(
		chat: WppChat,
		contact: WppContact,
		msg: WppMessage,
		logger: ProcessingLogger
	) {
		if (!chat.botId) return;

		const botId = Number(chat.botId);
		if (!Number.isFinite(botId)) {
			logger.log(`Bot ID inválido para inicialização: ${chat.botId}`);
			return;
		}

		const bot = botsRegistry.get(botId);
		if (!bot) {
			logger.log(`Bot ID ${botId} não encontrado no registry para inicialização`);
			return;
		}

		logger.log(`Inicializando bot ID ${botId} para novo chat`);

		// Se o bot tem método startBot, usa; caso contrário, usa processMessage
		if (bot.startBot) {
			await bot.startBot(chat, contact, msg.from, msg.id);
		} else {
			await bot.processMessage(chat, contact, msg);
		}
	}

	/**
	 * Determina qual bot deve ser ativado para um novo chat
	 */
	private async determineBotForNewChat(
		chat: WppChat,
		contact: WppContact,
		logger: ProcessingLogger
	): Promise<number | null> {
		// Verifica bots com método shouldActivate (ordem de prioridade)
		for (const [botId, bot] of botsRegistry.entries()) {
			if (!bot) {
				logger.log(`Bot ID ${botId} não está registrado corretamente (undefined)`);
				continue;
			}
			if (bot?.shouldActivate) {
				const shouldActivate = await bot.shouldActivate(chat, contact);
				if (shouldActivate) {
					logger.log(`Bot ID ${botId} será ativado (via shouldActivate)`);
					return Number(botId);
				}
			}
		}

		return null;
	}

	/**
	 * Cria um novo chat baseado na quantidade de setores
	 */
	public async createNewChat(
		instance: string,
		sectors: WppSector[],
		contact: WppContact,
		message: WppMessage,
		logger: ProcessingLogger,
		skipBotCheck: boolean = false,
		flowDecision?: ChatPayload,
		avatarClientId = message.clientId,
		preserveAttendance = false
	): Promise<{ chat: WppChat; systemMessage: string | null; alreadyOpen: boolean }> {
		let alreadyOpen = false;
		const registerChat = async (data: Prisma.WppChatUncheckedCreateInput) => {
			const chat = await chatUserPreferencesService.withUnreadAssignment(async tx => {
				await lockActiveContactRow(tx, instance, contact.id);
				if (avatarClientId) {
					if (preserveAttendance) {
						const active = await findChatForContactChannel(tx, avatarClientId, contact) ??
							(await findLegacyChatReassignmentCandidate(tx, avatarClientId, contact))?.chat;
						if (active) {
							alreadyOpen = true;
							return active;
						}
					}
					const routedCall = await tx.wppChat.findFirst({
						where: {
							instance, contactId: contact.id, isFinished: false,
							messages: { some: { clientId: avatarClientId, from: "system", wwebjsId: { startsWith: INCOMING_CALL_OPENING_PREFIX } } }
						}
					});
					if (routedCall) {
						alreadyOpen = true;
						return routedCall;
					}
				}
				const created = await tx.wppChat.create({ data });
				await recordChatOpening(tx, created, { source: "client" });
				return created;
			}, { instance, recipientId: data.userId }, Prisma.TransactionIsolationLevel.ReadCommitted);
			if (!alreadyOpen && !chat.isFinished && chat.contactId === contact.id) {
				scheduleContactAvatar(instance, avatarClientId, contact, messageAvatarAddress(message));
			}
			return chat;
		};
		// Múltiplos setores: ativa bot de escolha de setor
		if (sectors.length > 1) {
			logger.log("Mais de um setor encontrado, iniciando o fluxo de escolha de setor.");
			const chat = await registerChat({
					instance,
					type: "RECEPTIVE",
					contactId: contact.id,
					sectorId: sectors[0]!.id,
					startedAt: new Date(),
					botId: 1
			});
			await chatsService.syncChatToLocal(chat);
			return { chat, systemMessage: null, alreadyOpen };
		}

		// Fluxo padrão: verifica se deve ativar bot primeiro
		logger.log("Um setor encontrado, verificando ativação de bots.");

		// Cria chat temporário para verificar bots (sem persistir ainda)
		const tempChat = {
			instance,
			type: "RECEPTIVE" as const,
			contactId: contact.id,
			sectorId: sectors[0]!.id,
			startedAt: new Date()
		} as WppChat;

		// Verifica se algum bot deve ser ativado
		if (!skipBotCheck && !flowDecision) {
			const botId = await this.determineBotForNewChat(tempChat, contact, logger);

			if (botId) {
				// Se tem bot, cria chat com o bot ativo (pode incluir userId se bot definir)
				logger.log(`Bot ID ${botId} será ativado. Criando chat com bot.`);
				const chatData: Prisma.WppChatUncheckedCreateInput = {
					instance,
					type: "RECEPTIVE",
					contactId: contact.id,
					sectorId: sectors[0]!.id,
					startedAt: new Date(),
					botId
				};

				// Bot Vollo (ID 4) tem tratamento especial: atribui userId=15 fixo
				if (botId === 4) {
					chatData.userId = 15;
					logger.log("Bot Vollo detectado. Atribuindo userId=15 (operador padrão Vollo).");
				}

				const chat = await registerChat(chatData);
				await chatsService.syncChatToLocal(chat);
				return { chat, systemMessage: null, alreadyOpen };
			}
		}

		// Sem bot: usa MessageFlow normal (atribui atendente)
		logger.log("Nenhum bot ativo. Usando MessageFlow para atribuir atendente.");
		const flow = await this.getFlow(instance, sectors[0]!.id);
		const result = flowDecision ?? await flow.getChatPayload(logger, contact, message);
		const { systemMessage, ...chatData } = result;

		if (typeof chatData.agentId === "number") {
			// processAiAgentMessage envia chat.agentId: o agente do fluxo responde sem seleção automática.
			logger.log(`Chat será criado com o agente de IA #${chatData.agentId} definido no fluxo.`);
		}

		const chat = await registerChat({
				...chatData,
				startedAt: new Date()
		});
		await chatsService.syncChatToLocal(chat);

		return { chat, systemMessage: systemMessage || null, alreadyOpen };
	}

	/** The flow may activate a bot only while choosing a new inbound destination. */
	private async evaluateBotFlow(
		instance: string,
		sectorId: number,
		contact: WppContact,
		message: WppMessage,
		logger: ProcessingLogger,
		menuChat?: WppChat,
		flowFields?: Record<string, string>
	) {
		let flow: MessageFlow;
		try {
			flow = await this.getFlow(instance, sectorId);
		} catch (error) {
			logger.log("Fluxo indisponível ao verificar bots; mantendo a distribuição.", {
				error: sanitizeErrorMessage(error)
			});
			return null;
		}
		if (!flow.hasStartBot() || !message.clientId || !acceptsTriageMessage(message)) return null;
		const channelId = message.clientId;
		const chosen: { activation: Awaited<ReturnType<typeof startTriggeredTriage>> } = { activation: null };
		const decision = await flow.getChatPayload(
			logger,
			contact,
			{ ...message, chatId: null },
			{
				startBot: async (botId) => {
					chosen.activation = await startTriggeredTriage({
						instance,
						channelId,
						sectorId,
						botId,
						contact,
						message,
						type: "flow",
						...(flowFields && { flowFields }),
						eventKey: String(message.id),
						...(menuChat && { chatId: menuChat.id, fromSectorMenu: true })
					});
					return chosen.activation?.ref ?? null;
				}
			}
		);
		return { decision, ...chosen };
	}

	/** For legacy multidepartment numbers there is no routing sector until the customer selects one. */
	public async startSectorMenuBot(sector: WppSector, contact: WppContact, message: WppMessage, chat: WppChat) {
		const logger = new ProcessingLogger(chat.instance, "sector-menu-flow", String(chat.id), {});
		const result = await this.evaluateBotFlow(chat.instance, sector.id, contact, message, logger, chat);
		if (!result) return false;
		if (result.activation) {
			await chatsService.syncChatToLocal(result.activation.chat);
			return true;
		}
		const { userId, walletId, priority, systemMessage } = result.decision;
		const assigned = await chatUserPreferencesService.withUnreadAssignment(
			async (tx) => {
				if (!message.clientId || !(await lockReceivingSector(tx, chat.instance, message.clientId, sector.id)))
					throw new Error("O setor selecionado não recebe mais neste número.");
				const updated = await tx.wppChat.update({
					where: { id: chat.id, instance: chat.instance, botId: 1, isFinished: false },
					data: {
						sectorId: sector.id,
						userId: userId ?? null,
						walletId: walletId ?? null,
						botId: null,
						...(priority && { priority })
					}
				});
				await recordChatAssignment(tx, chat, updated, { source: "system" });
				return updated;
			},
			{ instance: chat.instance, chatId: chat.id, recipientId: userId }
		);
		await chatsService.syncChatToLocal(assigned);
		if (systemMessage) await this.addSystemMessage(assigned, systemMessage);
		await this.notifyChatStarted(logger, assigned);
		return true;
	}

	private async routeBotInbound(
		instance: string,
		channelId: number,
		contact: WppContact,
		message: WppMessage,
		current: WppChat | null,
		logger: ProcessingLogger,
		flowFields?: Record<string, string>,
		preserveAttendance = false
	) {
		const existing = await consumeTriage(instance, channelId, contact, message, current);
		if (existing) current = existing.chat;
		if (
			existing?.handled ||
			!acceptsTriageMessage(message) ||
			(current && (current.botId != null || current.agentId != null || current.walletId != null || (current.userId ?? 0) > 0))
		)
			return { current, handled: existing?.handled ?? false, opened: false };
		if (["chat", "text"].includes(message.type)) {
			try {
				const match = await triageTriggers.match(instance, channelId, {
					type: "keyword",
					sectorId: current?.sectorId ?? null,
					text: message.body
				});
				if (match) {
					const hit = await startTriggeredTriage({
						instance,
						channelId,
						type: "keyword",
						contact,
						message,
						eventKey: String(message.id),
						...(current && { chatId: current.id }),
						botId: match.botId,
						expectedVersion: match.versionId
					});
					if (hit) return { current: hit.chat, handled: true, opened: hit.opened };
					if (!current) {
						const concurrent = await chatsService.getChatForContact(channelId, contact);
						if (concurrent && preserveAttendance) return { current: concurrent, handled: true, opened: false };
						const resumed = await consumeTriage(instance, channelId, contact, message, concurrent);
						if (resumed?.handled) return { current: resumed.chat, handled: true, opened: false };
						current = resumed ? resumed.chat : concurrent;
					}
				}
			} catch (error) {
				logger.log("Falha no gatilho por palavra-chave; mantendo a distribuição.", {
					error: sanitizeErrorMessage(error)
				});
			}
		}
		if (!current) {
			const sectors = await this.getSectors(channelId);
			if (sectors.length === 1) {
				const result = await this.evaluateBotFlow(instance, sectors[0]!.id, contact, message, logger, undefined, flowFields);
				if (result?.activation)
					return { current: result.activation.chat, handled: true, opened: result.activation.opened };
				if (result) {
					const concurrent = await chatsService.getChatForContact(channelId, contact);
					if (concurrent) {
						if (preserveAttendance) return { current: concurrent, handled: true, opened: false };
						const resumed = await consumeTriage(instance, channelId, contact, message, concurrent);
						if (resumed?.chat) return { current: resumed.chat, handled: resumed.handled, opened: false };
						if (!resumed) return { current: concurrent, handled: false, opened: false };
					}
					return { current: null, handled: false, opened: false, decision: result.decision };
				}
			}
		}
		return { current, handled: false, opened: false };
	}

	/** Replays an unattached official webhook only when an explicit bot or an active session accepts it. */
	public async recoverTriageInbound(instance: string, clientId: number, msg: WppMessage) {
		if (
			msg.chatId != null ||
			msg.instance !== instance ||
			msg.clientId !== clientId ||
			!acceptsTriageMessage(msg) ||
			!(await hasTriageIngress(instance, clientId))
		)
			return false;
		const logger = new ProcessingLogger(instance, "triage-recovery", String(msg.id), {});
		const contact = await this.resolveMessageContact(instance, msg);
		const route = await this.routeBotInbound(
			instance,
			clientId,
			contact,
			msg,
			await chatsService.getChatForContact(clientId, contact),
			logger
		);
		if (!route.handled || !route.current) return false;
		if (route.opened) {
			scheduleContactAvatar(instance, clientId, contact, messageAvatarAddress(msg));
			await chatsService.syncChatToLocal(route.current);
		}
		return this.insertAndNotify(logger, route.current, msg, route.opened, true);
	}

	private acceptsChatReassignment(instance: string, clientId: number, message: WppMessage) {
		return message.instance === instance && message.clientId === clientId && message.chatId === null &&
			!message.isEdited && message.status !== "REVOKED" && message.userId === null && acceptsTriageMessage(message);
	}

	private async findInboundChat(clientId: number, contact: WppContact, message: WppMessage, allowReassignment: boolean, legacyChatId?: number) {
		const chat = await chatsService.getChatForContact(clientId, contact);
		if (chat || (!allowReassignment && legacyChatId === undefined)) return { chat, legacy: null };
		const legacy = await findLegacyChatReassignmentCandidate(prismaService, clientId, contact);
		if (!allowReassignment) return { chat: legacy?.chat.id === legacyChatId ? legacy?.chat ?? null : null, legacy: null };
		const policy = legacy && await chatReassignmentService.activePolicy(legacy.chat, message);
		return legacy && policy ? { chat: legacy.chat, legacy: { sectorId: legacy.sectorId, policy } } : { chat: null, legacy: null };
	}

	private async publishChatReassignment(
		logger: ProcessingLogger,
		previous: WppChat,
		{ chat, message, usedFallback }: Extract<ChatReassignmentOutcome, { status: "transferred" }>
	) {
		await chatsService.syncChatToLocal(chat);
		await messagesService.syncMessageToLocal(message);
		const rooms: Array<SocketServerUserRoom | SocketServerWalletRoom | SocketServerMonitorRoom> = [
			`${chat.instance}:user:${previous.userId!}`
		];
		if (previous.walletId !== null && previous.walletId !== chat.walletId) rooms.push(`${chat.instance}:wallet:${previous.walletId}`);
		if (previous.sectorId !== null && previous.sectorId !== chat.sectorId) rooms.push(`${chat.instance}:${previous.sectorId}:monitor`);
		const updates = await Promise.allSettled([
			...rooms.map(room => socketService.emit(SocketEventType.WppChatTransfer, room, { chatId: chat.id })),
			this.notifyChatStarted(logger, chat, false)
		]);
		if (updates.some(update => update.status === "rejected")) logger.log("Falha ao atualizar uma tela após o encaminhamento.");
		await this.notifyMessage(logger, message).catch(() => logger.log("Falha ao notificar a mensagem encaminhada."));
		logger.success({ chatId: chat.id, messageId: message.id, usedFallback });
		return message;
	}

	private recordChatReassignmentWithoutSector(chat: WppChat, message: WppMessage) {
		// Existing-chat distribution does not otherwise persist a successful processing log.
		const details = { chatId: chat.id, messageId: message.id };
		const logger = new ProcessingLogger(chat.instance, "chat-reassignment/no-sector", String(message.id), details);
		logger.success({ ...details, outcome: "kept-current-assignment" });
	}

	/** Resume a verified WABA retry only on a matching existing human chat. */
	public async recoverChatReassignmentInbound(instance: string, clientId: number, message: WppMessage): Promise<WppMessage | null> {
		if (!this.acceptsChatReassignment(instance, clientId, message)) return null;
		return withDatabaseTenant(instance, async () => {
			const contact = message.contactId === null
				? await contactsService.findContactByAddress(instance, message.from)
				: await contactsService.resolveContactForMessage(instance, message.contactId);
			if (!contact) return null;
			const candidate = await this.findInboundChat(clientId, contact, message, true);
			let chat = candidate.chat;
			if (!chat || chat.botId !== null || chat.agentId !== null) return null;
			const logger = new ProcessingLogger(instance, "chat-reassignment-recovery", String(message.id), {});
			const result = await chatReassignmentService.tryReassign(chat, contact, message, clientId,
				candidate.legacy ? candidate.legacy.sectorId : chat.sectorId, candidate.legacy?.policy);
			if (result.status === "transferred") return this.publishChatReassignment(logger, chat, result);
			if (result.status === "no-sector") this.recordChatReassignmentWithoutSector(chat, message);
			if (result.status === "changed") {
				if (result.linkedMessage) return result.linkedMessage;
				chat = (await this.findInboundChat(clientId, contact, message, false, candidate.legacy ? chat.id : undefined)).chat;
			}
			if (!chat) return null;
			const recovery = await chatReassignmentService.linkRetryToExistingChat(chat, message);
			if (!recovery) return null;
			if (recovery.linked) {
				await messagesService.syncMessageToLocal(recovery.message);
				await this.notifyMessage(logger, recovery.message).catch(() => logger.log("Falha ao notificar a mensagem recuperada."));
			}
			return recovery.message;
		});
	}

	private acceptsTemplateReply(instance: string, clientId: number, msg: WppMessage, contact: WppContact) {
		return !!msg.wabaId && msg.clientId === clientId && msg.instance === instance && contact.instance === instance &&
			(msg.contactId == null || msg.contactId === contact.id) && msg.chatId == null && msg.userId == null &&
			!msg.isEdited && msg.status !== "REVOKED" && acceptsTriageMessage(msg);
	}

	private async matchTemplateReply(instance: string, clientId: number, msg: WppMessage, contact: WppContact, hints: ReplyHints) {
		if (!this.acceptsTemplateReply(instance, clientId, msg, contact)) return null;
		try {
			return await resolveTemplateReply({
				...hints, instance, clientId, incomingId: msg.id, contactId: contact.id, receivedAt: msg.sentAt
			});
		} catch (error) {
			// Driver errors may include bind parameters. Keep form values and tokens out of retry logs.
			if (hints.payload) throw new Error("WABA_TEMPLATE_CORRELATION_FAILED");
			throw error;
		}
	}

	/** A crash may occur after saving the inbound, before correlation or before delivery to a chat. */
	public async recoverTemplateInbound(instance: string, clientId: number, msg: WppMessage, hints: ReplyHints) {
		if (!msg.wabaId || msg.instance !== instance || msg.clientId !== clientId || msg.chatId != null) return null;
		const recorded = await getRecordedTemplateReply(instance, clientId, msg.id);
		if (recorded && msg.contactId != null && msg.contactId !== recorded.contactId) throw new Error("WABA_MESSAGE_IDENTITY_MISMATCH");
		if (msg.contactId != null) return recorded ? "already-recorded" as const : null;
		const reply = recorded ?? await this.matchTemplateReply(instance, clientId, msg, await this.resolveMessageContact(instance, msg), hints);
		if (!reply) return null;
		return this.processMessage(instance, clientId, msg, undefined, true, { recordedReply: reply, allowChatReassignment: false });
	}

	public async processMessage(
		instance: string,
		clientId: number,
		msg: WppMessage,
		contactName?: string | null,
		strictLocalSync = false,
		{ allowChatReassignment = true, legacyChatId, replyHints, recordedReply, privateReply }: ProcessInboundOptions = {}
	): Promise<WppMessage> {
		const logger = new ProcessingLogger(instance, "message-distribution", `WppMessage-${msg.id}`, msg);

		try {
			// 1. Busca ou cria contato
			if (msg.wabaId && (msg.type === "thirdparty:meta" || msg.type === "system")) {
				logger.success("Notificação técnica WABA: distribuição bloqueada sem atividade do cliente");
				return msg;
			}
			logger.log("Buscando contato para a mensagem.");
			const contact = await this.resolveMessageContact(instance, msg, contactName);
			logger.log("Contato encontrado!", contact);
			const reply = recordedReply ?? (replyHints ? await this.matchTemplateReply(instance, clientId, msg, contact, replyHints) : null);
			if (reply && (reply.contactId !== contact.id || !this.acceptsTemplateReply(instance, clientId, msg, contact))) {
				throw new Error("WABA_MESSAGE_IDENTITY_MISMATCH");
			}
			const preserve = !!reply || !!(msg.wabaId && (privateReply || msg.type === "button"));
			if (reply && msg.quotedId !== reply.originalMessageId) {
				const card = reply.cardTitle?.trim() || (typeof reply.cardIndex === "number" ? `Cartão ${reply.cardIndex + 1}` : "");
				msg = await messagesService.updateMessage(msg.id, {
					quotedId: reply.originalMessageId,
					...(card && msg.type === "button" && { body: `${msg.body} · ${card}` })
				}, strictLocalSync);
			}
			if (preserve) {
				// A reply belongs to the current attendance even if a button requests another destination.
				const current = await chatsService.getChatForContact(clientId, contact) ??
					(await findLegacyChatReassignmentCandidate(prismaService, clientId, contact))?.chat;
				if (current) return await this.insertAndNotify(logger, current, msg, false, strictLocalSync);
				if (reply) {
					const hit = await withDatabaseTenant(instance, () => routeTemplateReply(instance, clientId, contact, msg, reply));
					if (hit) {
						if (hit.opened && hit.chat) {
							scheduleContactAvatar(instance, clientId, contact, messageAvatarAddress(msg));
							await chatsService.syncChatToLocal(hit.chat);
						}
						await messagesService.syncMessageToLocal(hit.message, strictLocalSync);
						if (hit.chat) {
							if (hit.opened) await this.notifyChatStarted(logger, hit.chat);
							await this.notifyMessage(logger, hit.message);
						}
						return hit.message;
					}
				}
			}

			// 2. Busca chat existente
			logger.log("Buscando chat para o contato.");
			const canReassign = !preserve && allowChatReassignment && this.acceptsChatReassignment(instance, clientId, msg);
			const candidate = await this.findInboundChat(clientId, contact, msg, canReassign, legacyChatId);
			if (preserve && candidate.chat) return await this.insertAndNotify(logger, candidate.chat, msg, false, strictLocalSync);
			const route = await this.routeBotInbound(instance, clientId, contact, msg, candidate.chat, logger, reply?.flow?.bot, preserve);
			const currChat = route.current;
			if (route.handled && currChat) {
				if (route.opened) {
					scheduleContactAvatar(instance, clientId, contact, messageAvatarAddress(msg));
					await chatsService.syncChatToLocal(currChat);
				}
				return await this.insertAndNotify(logger, currChat, msg, route.opened, strictLocalSync);
			}
			if (currChat && canReassign) {
				const legacy = candidate.chat?.id === currChat.id ? candidate.legacy : null;
				const result = await chatReassignmentService.tryReassign(currChat, contact, msg, clientId,
					legacy ? legacy.sectorId : currChat.sectorId, legacy?.policy);
				if (result.status === "transferred") return this.publishChatReassignment(logger, currChat, result);
				if (result.status === "no-sector") this.recordChatReassignmentWithoutSector(currChat, msg);
				if (result.status === "changed") {
					if (result.linkedMessage) return result.linkedMessage;
					return this.processMessage(instance, clientId, msg, contactName, strictLocalSync, {
						allowChatReassignment: false, ...(legacy ? { legacyChatId: currChat.id } : {})
					});
				}
			}
			// A resposta automática do setor tem precedência sobre o agente de IA na mesma mensagem.
			const autoReplySent = await this.checkAndSendAutoResponseMessage(instance, contact, currChat, logger);

			// 3. Processa mensagem em chat existente
			if (currChat) {
				logger.log("Chat anterior encontrado para o contato.", currChat);
				await this.processBotMessage(currChat, contact, msg, logger);
				const newlyLinkedInbound = msg.chatId == null && acceptsTriageMessage(msg);
				const outputMessage = await this.insertAndNotify(logger, currChat, msg, false, strictLocalSync);
				if (autoReplySent) {
					logger.log("Resposta automática enviada; o agente de IA não será acionado nesta mensagem.");
				} else {
					await this.processAiAgentMessage(currChat, contact, clientId, logger, outputMessage, newlyLinkedInbound);
				}
				return outputMessage;
			}

			// 4. Cria novo chat
			logger.log("Nenhum chat encontrado para o contato.");
			const sectors = await this.getSectors(clientId);
			const { chat: newChat, systemMessage, alreadyOpen } = await this.createNewChat(
				instance, sectors, contact, msg, logger, false, route.decision, clientId, preserve
			);

			if (!newChat) {
				throw new Error("Nenhum chat foi criado.");
			}
			if (alreadyOpen) {
				const output = await this.insertAndNotify(logger, newChat, msg, false, strictLocalSync);
				if (!preserve && !autoReplySent) await this.processAiAgentMessage(newChat, contact, clientId, logger, output, acceptsTriageMessage(msg));
				return output;
			}

			// 5. Inicializa bot se necessário
			await this.initializeBotForNewChat(newChat, contact, msg, logger);

			// 6. Finaliza criação do chat
			logger.log("Novo chat criado!", newChat);

			const contactAddress = contactsService.resolveContactAddress(contact);
			const avatarUrl = !contactAvatarsEnabled(instance) && contactAddress
				? await whatsappService.getProfilePictureUrl(instance, contactAddress, clientId) : null;
			if (avatarUrl) {
				const updatedChat = await prismaService.wppChat.update({
					data: { avatarUrl },
					where: { id: newChat.id }
				});
				await chatsService.syncChatToLocal(updatedChat);
			}

			const finalSystemMessage = systemMessage || "Atendimento iniciado pelo cliente!";
			await this.addSystemMessage(newChat, finalSystemMessage, true);
			logger.log("Chat criado com sucesso!", newChat);

			const outputMsg = await this.insertAndNotify(logger, newChat, msg, true, strictLocalSync);
			if (autoReplySent) {
				logger.log("Resposta automática enviada; o agente de IA não será acionado nesta mensagem.");
			} else {
				await this.processAiAgentMessage(newChat, contact, clientId, logger, outputMsg, false, reply?.flow?.ai);
			}
			return outputMsg;
		} catch (err) {
			if (pauseAdmissionFailure(err)) throw err;
			const msg = sanitizeErrorMessage(err);
			logger.log(`Erro ao processar mensagem: ${msg}`);
			logger.failed(err);
			if (err instanceof InternalServerError) {
				throw err;
			}
			throw new InternalServerError(`Não foi possível processar a mensagem. Detalhes: ${msg}`, err as Error);
		}
	}

	/**
	 * Método chamado pela fila de processamento para processar uma mensagem
	 * Este método é injetado no messageQueueService através do setProcessHandler
	 */
	public async processMessageFromQueue(
		instance: string,
		clientId: number,
		messageId: number,
		contactName?: string | null
	): Promise<void> {
		// Busca a mensagem completa
		const message = await prismaService.wppMessage.findUnique({
			where: { id: messageId }
		});

		if (!message) {
			throw new Error(`Mensagem ${messageId} não encontrada no banco de dados`);
		}

		if (message.wabaId) {
			if (message.instance !== instance || message.clientId !== clientId) throw new Error("WABA_MESSAGE_IDENTITY_MISMATCH");
			if (message.chatId != null) return;
			const recordedReply = await getRecordedTemplateReply(instance, clientId, message.id);
			if (recordedReply && message.contactId != null && message.contactId !== recordedReply.contactId) throw new Error("WABA_MESSAGE_IDENTITY_MISMATCH");
			if (recordedReply && message.contactId != null) return;
			await this.processMessage(instance, clientId, message, contactName, true, { recordedReply });
			return;
		}
		await this.processMessage(instance, clientId, message, contactName, true);
	}

	public async transferChatSector(sector: WppSector, contact: WppContact, chat: WppChat, message: WppMessage) {
		const logger = new ProcessingLogger(
			sector.instance,
			"transfer-chat-sector",
			`WppChat-${chat.id}_${Date.now()}`,
			{ sector, contact, chat }
		);

		try {
			const flow = await this.getFlow(sector.instance, sector.id);
			// O agente do step AI_AGENT só é gravado na criação do chat; a transferência mantém o agent_id atual.
			const { agentId: _flowAgentId, ...data } = await flow.getChatPayload(logger, contact, message);
			const updatedChat = await chatUserPreferencesService.withUnreadAssignment(async tx => {
				const updated = await tx.wppChat.update({
					where: { id: chat.id, instance: chat.instance, isFinished: false, sectorId: chat.sectorId, userId: chat.userId, walletId: chat.walletId, botId: chat.botId },
					data: { ...data, botId: null }
				});
				await transferHistoryService.recordTransferInTransaction(tx, {
					previousChat: chat,
					nextChat: updated,
					source: "auto-sector",
					reason: `Transferência automática para o setor ${sector.name}`
				});
				if (updated.sectorId !== chat.sectorId && chat.botId !== TRIAGE_CHAT_MARKER) await enqueueTriageNotice(tx, updated, "transfer");
				return updated;
			}, { instance: sector.instance, recipientId: data.userId, chatId: chat.id });
			await chatsService.syncChatToLocal(updatedChat);

			await this.addSystemMessage(updatedChat, `Transferido para o setor ${sector.name}!`);

			await this.notifyChatStarted(logger, updatedChat);
			logger.success(updatedChat);
		} catch (err) {
			logger.log(`Erro ao processar mensagem!`);
			logger.failed(err);
			if (pauseAdmissionFailure(err)) throw err;
		}
	}

	public async transferChatOperator(sector: WppSector, operador: User, contact: WppContact, chat: WppChat, message: WppMessage) {
		const logger = new ProcessingLogger(
			sector.instance,
			"transfer-chat-operator",
			`WppChat-${chat.id}_${Date.now()}`,
			{ sector, contact, chat }
		);

		try {
			const flow = await this.getFlow(sector.instance, sector.id);
			// O agente do step AI_AGENT só é gravado na criação do chat; a transferência mantém o agent_id atual.
			const { agentId: _flowAgentId, ...data } = await flow.getChatPayload(logger, contact, message);

			const updatedChat = await chatUserPreferencesService.withUnreadAssignment(async tx => {
				const updated = await tx.wppChat.update({
					where: { id: chat.id, instance: chat.instance, isFinished: false, sectorId: chat.sectorId, userId: chat.userId, walletId: chat.walletId, botId: chat.botId },
					data: { ...data, walletId: null, userId: operador.CODIGO, botId: null }
				});
				await transferHistoryService.recordTransferInTransaction(tx, {
					previousChat: chat,
					nextChat: updated,
					source: "auto-operator",
					reason: `Transferência automática para ${operador.NOME}`
				});
				return updated;
			}, { instance: sector.instance, recipientId: operador.CODIGO, chatId: chat.id });
			await chatsService.syncChatToLocal(updatedChat);

			await this.addSystemMessage(updatedChat, `Transferido para o setor ${sector.name}!`);

			await this.notifyChatStarted(logger, updatedChat);
			logger.success(updatedChat);
		} catch (err) {
			logger.log(`Erro ao processar mensagem!`);
			logger.failed(err);
			if (pauseAdmissionFailure(err)) throw err;
		}
	}
	public async notifyChatStarted(process: ProcessingLogger, chat: WppChat, sendDirectPush = true) {
		try {
			const pushUserId = sendDirectPush ? this.notifyAssignedOperator(process, chat, "new_conversation") : undefined;
			const data = { chatId: chat.id, pushUserId };
			const monitorRoom: SocketServerMonitorRoom = `${chat.instance}:${chat.sectorId!}:monitor`;

			await socketService.emit(SocketEventType.WppChatStarted, monitorRoom, data);

			process.log(`Chat enviado para o socket: /${monitorRoom}/ room!`);

			if (chat.walletId) {
				const walletRoom: SocketServerWalletRoom = `${chat.instance}:wallet:${chat.walletId}`;
				await socketService.emit(SocketEventType.WppChatStarted, walletRoom, data);
				process.log(`Chat enviado para o socket: /${walletRoom}/ room!`);
			}

			if (chat.userId === -1 && !chat.walletId) {
				const adminRoom: SocketServerAdminRoom = `${chat.instance}:${chat.sectorId!}:admin`;
				await socketService.emit(SocketEventType.WppChatStarted, adminRoom, data);
				process.log(`Chat enviado para o socket: /${adminRoom}/ room!`);
			}

			if (chat.userId && chat.userId > 0) {
				const userRoom: SocketServerUserRoom = `${chat.instance}:user:${chat.userId}`;
				await socketService.emit(SocketEventType.WppChatStarted, userRoom, data);
				process.log(`Chat enviado para o socket: /${userRoom}/ room!`);
			}
		} catch (err) {
			const msg = sanitizeErrorMessage(err);
			process.log(`Erro ao enviar o chat para o socket: ${msg}`);
			throw err;
		}
	}

	public async notifyMessage(process: ProcessingLogger | null, message: WppMessage) {
		try {
			process?.log("Transmitindo mensagem via socket.");
			const instance = message.instance;

			if (message.chatId === null) {
				process?.log("Mensagem não possui chatId.");
				return;
			}

			const room: SocketServerChatRoom = `${instance}:chat:${message.chatId}`;
			let pushUserId: number | undefined;
			if (env["PUSH_NOTIFICATIONS_SECRET"] && this.isIncomingCustomerMessage(message)) {
				const chat = await prismaService.wppChat.findFirst({
					where: { id: message.chatId, instance },
					select: { id: true, instance: true, userId: true, walletId: true, isFinished: true },
				}).catch(() => {
					process?.log("Falha ao consultar o destinatário do push de WhatsApp.");
					return null;
				});
				if (chat) pushUserId = this.notifyAssignedOperator(process, chat, "new_message");
			}
			const presentedMessage = (await messagePresentationService.hydrate(instance, [message]))[0]!;
			const data: WppMessageEventData = { message: presentedMessage, ...(pushUserId ? { pushUserId } : {}) };
			await socketService.emit(SocketEventType.WppMessage, room, data);
			process?.log(`Mensagem transmitida para a sala: /${room}/ room!`);
		} catch (err) {
			const msg = sanitizeErrorMessage(err);
			process?.log(`Falha ao transmitir mensagem: ${msg}`);
			throw err;
		}
	}

	private async insertMessageOnChat(
		logger: ProcessingLogger,
		message: WppMessage,
		chat: WppChat,
		strictLocalSync = false
	) {
		try {
			const insertedMessage = await messagesService.updateMessage(message.id, {
				contactId: chat.contactId,
				chatId: chat.id,
				status: "RECEIVED"
			}, strictLocalSync, { instance: chat.instance, chatId: chat.id, contactId: chat.contactId });

			logger.log("Mensagem inserida no chat.", insertedMessage);
			return insertedMessage;
		} catch (err) {
			const msg = sanitizeErrorMessage(err);
			logger.log(`Erro ao inserir a mensagem no chat: ${msg}`);
			throw err;
		}
	}

	public async insertAndNotify(
		logger: ProcessingLogger,
		chat: WppChat,
		msg: WppMessage,
		isChatNew: boolean = false,
		strictLocalSync = false
	) {
		const insertedMsg = await this.insertMessageOnChat(logger, msg, chat, strictLocalSync);
		if (isChatNew) {
			await this.notifyChatStarted(logger, chat);
		}
		await this.notifyMessage(logger, insertedMsg);

		if (isChatNew || chat.botId === 2) {
			logger.success(insertedMsg);
		}

		return insertedMsg;
	}

	public async processMessageStatus(
		type: MessageStatusProvider,
		id: string,
		status: WppMessageStatus,
		options?: ProcessMessageStatusOptions
	) {
		try {
			const message = await this.getMessageForStatus(type, id);

			if (!message) {
				if (options?.throwIfNotFound) {
					throw new MessageStatusTargetNotFoundError(type, id);
				}
				return;
			}

			const incomingTimestamp = this.normalizeStatusTimestamp(options?.statusTimestamp);
			const currentTimestamp = this.normalizeStatusTimestamp(message.statusTimestamp);

			if (!this.shouldApplyStatus(message.status, status, currentTimestamp, incomingTimestamp)) {
				return;
			}

			const nextStatusTimestamp = incomingTimestamp !== null
				? String(incomingTimestamp)
				: message.statusTimestamp;

			await messagesService.updateMessage(message.id, {
				status,
				statusTimestamp: nextStatusTimestamp
			});

			if (message.chatId === null || message.contactId === null) {
				return;
			}

			const chatRoom: SocketServerChatRoom = `${message.instance}:chat:${message.chatId}`;
			socketService.emit(SocketEventType.WppMessageStatus, chatRoom, {
				messageId: message.id,
				contactId: message.contactId,
				status
			});
		} catch (err) {
			if (options?.throwIfNotFound && err instanceof MessageStatusTargetNotFoundError) {
				throw err;
			}
			console.log("Não foi possível atualizar a mensagem de id: " + id);
		}
	}

	public async processMessageStatusGS(
		gs_id: string,
		id: string,
		status: WppMessageStatus,
		options?: ProcessMessageStatusOptions
	) {
		const logger = new ProcessingLogger("", "gs-message-status", `gs:${gs_id}`, { gs_id, meta_msg_id: id, status });

		try {
			logger.log("Iniciando atualização de status Gupshup/META", { gs_id, meta_msg_id: id, status });

			const rows = await prismaService.$queryRawUnsafe<MessageStatusLookupRow[]>(
				`SELECT
					id,
					instance,
					chat_id AS chatId,
					contact_id AS contactId,
					status,
					status_timestamp AS statusTimestamp
				 FROM messages
				 WHERE gupshup_id = ? OR waba_id = ?
				 ORDER BY id DESC
				 LIMIT 1`,
				gs_id,
				id
			);

			const findMsg = rows[0] || null;

			if (!findMsg) {
				logger.log("Mensagem não encontrada para atualizar status", { triedKeys: [gs_id, id] });
				if (options?.throwIfNotFound) {
					throw new MessageStatusTargetNotFoundError("gupshup", gs_id || id);
				}
				return;
			}

			logger.log("Mensagem localizada para atualização", {
				dbId: findMsg.id,
				prevStatus: findMsg.status,
				hasChat: findMsg.chatId !== null
			});

			const incomingTimestamp = this.normalizeStatusTimestamp(options?.statusTimestamp);
			const currentTimestamp = this.normalizeStatusTimestamp(findMsg.statusTimestamp);

			if (!this.shouldApplyStatus(findMsg.status, status, currentTimestamp, incomingTimestamp)) {
				logger.log("Status recebido é mais antigo que o persistido. Ignorando atualização.", {
					currentStatus: findMsg.status,
					incomingStatus: status,
					currentTimestamp,
					incomingTimestamp
				});
				return;
			}

			const nextStatusTimestamp = incomingTimestamp !== null
				? String(incomingTimestamp)
				: findMsg.statusTimestamp;

			await messagesService.updateMessage(findMsg.id, {
				status,
				wabaId: id,
				gupshupId: gs_id,
				statusTimestamp: nextStatusTimestamp
			});

			logger.log("Status da mensagem atualizado", {
				dbId: findMsg.id,
				newStatus: status,
				chatId: findMsg.chatId
			});

			if (findMsg.chatId === null || findMsg.contactId === null) {
				logger.log("Mensagem sem chat associado após update. Encerrando fluxo.");
				logger.success("Processo concluído (sem socket emit).");
				return;
			}

			const chatRoom: SocketServerChatRoom = `${findMsg.instance}:chat:${findMsg.chatId}`;
			socketService.emit(SocketEventType.WppMessageStatus, chatRoom, {
				messageId: findMsg.id,
				contactId: findMsg.contactId,
				status
			});

			logger.log("Status emitido via socket", { room: chatRoom });
			logger.success("Atualização de status concluída com sucesso");
		} catch (err) {
			logger.log("Falha ao atualizar status da mensagem", { error: (err as any)?.message });
			logger.failed(err);
		}
	}

	/**
	 * Processa eventos de edição de mensagem do WhatsApp
	 * @param type - Tipo do cliente WhatsApp ('wwebjs' ou 'waba')
	 * @param id - ID da mensagem no sistema correspondente
	 * @param newBody - Novo conteúdo da mensagem editada
	 * @returns A mensagem atualizada ou undefined se não encontrada
	 */
	public async processMessageEdit(type: "wwebjs" | "waba", id: string, newBody: string,
		options: { mentionEntities?: unknown; instance?: string; clientId?: number } = {}) {
		const logger = new ProcessingLogger("", "message-edit", `${type}-${id}`, { id, newBody });

		try {
			logger.log("Processando edição de mensagem.");

			// Busca a mensagem original
			const originalMessage = await prismaService.wppMessage.findFirst({
				where: {
					...(type === "wwebjs" ? { OR: [{ wwebjsId: id }, { wwebjsIdStanza: id }] } : { wabaId: id }),
					...(options.instance ? { instance: options.instance } : {}),
					...(options.clientId !== undefined ? { clientId: options.clientId } : {}),
				},
				include: {
					WppChat: true,
					WppContact: true
				}
			});

			if (!originalMessage) {
				logger.log("Mensagem original não encontrada.");
				return;
			}

			logger.log("Mensagem original encontrada.", originalMessage);

			// Atualiza a mensagem com o novo conteúdo e marca como editada
			const updatedMessage = await messagesService.updateMessage(originalMessage.id, {
				body: newBody,
				...(options.mentionEntities !== undefined ? { mentionEntities: options.mentionEntities } : {}),
				isEdited: true
			});

			logger.log("Mensagem atualizada com sucesso.", updatedMessage);

			// Se a mensagem pertence a um chat, notifica via socket
			if (updatedMessage.chatId) {
				const [presented] = await messageMentionsService.hydrate(updatedMessage.instance, [updatedMessage]);
				const chatRoom: SocketServerChatRoom = `${updatedMessage.instance}:chat:${updatedMessage.chatId}`;

				await socketService.emit(SocketEventType.WppMessageEdit, chatRoom, {
					messageId: updatedMessage.id,
					contactId: updatedMessage.contactId || 0,
					newText: updatedMessage.body,
					...(presented?.mentionEntities !== undefined ? { mentionEntities: presented.mentionEntities } : {})
				});

				logger.log(`Edição da mensagem notificada para a sala: /${chatRoom}/`);
			}

			logger.success(updatedMessage);
			return updatedMessage;
		} catch (err) {
			const msg = sanitizeErrorMessage(err);
			logger.log(`Erro ao processar edição da mensagem: ${msg}`);
			logger.failed(err);
			throw err;
		}
	}

	public async addSystemMessage(chat: WppChat, text: string, notify: boolean = true) {
		const now = new Date();
		const message = await messagesService.insertMessage({
			body: text,
			from: "system",
			to: "system",
			instance: chat.instance,
			status: "RECEIVED",
			timestamp: now.getTime().toString(),
			sentAt: now,
			type: "chat",
			chatId: chat.id,
			contactId: chat.contactId,
			clientId: null
		});

		if (notify) {
			const chatRoom: SocketServerChatRoom = `${chat.instance}:chat:${chat.id}`;
			socketService.emit(SocketEventType.WppMessage, chatRoom, {
				message
			});
		}
	}

	public async addThirdpartyMessage(
		instance: string,
		text: string,
		origin: string,
		notify: boolean = true,
		contact: WppContact,
		chat?: WppChat | null,
		quoteMessageId?: number
	) {
		const now = new Date();

		const message = await messagesService.insertMessage({
			body: text,
			from: `thirdparty:${origin}`,
			to: "system",
			instance,
			status: "RECEIVED",
			timestamp: now.getTime().toString(),
			sentAt: now,
			type: "error",
			chatId: chat?.id || null,
			contactId: contact.id,
			quotedId: quoteMessageId || null,
			clientId: null
		});

		if (notify && chat) {
			const chatRoom: SocketServerChatRoom = `${instance}:chat:${chat.id}`;
			socketService.emit(SocketEventType.WppMessage, chatRoom, {
				message
			});
		}
	}

	/**
	 * Avalia e envia a resposta automática do setor.
	 * @returns true somente quando a resposta automática foi de fato enviada nesta mensagem.
	 */
	private async checkAndSendAutoResponseMessage(
		instance: string,
		contact: WppContact,
		currChat: WppChat | null,
		logger: ProcessingLogger
	): Promise<boolean> {
		let autoReplySent = false;

		try {
			type RuleWithIncludes = AutomaticResponseRule & { schedules: AutomaticResponseSchedule[] };

			logger.log("[AutoResponse] Iniciando avaliação de regras", {
				instance,
				contactId: contact.id,
				chatId: currChat?.id || null,
				chatUserId: currChat?.userId || null,
				chatSectorId: currChat?.sectorId || null
			});

			// 1) Carrega TODAS as regras potencialmente aplicáveis (globais + específicas do user do chat)
			const rules: RuleWithIncludes[] = await prismaService.automaticResponseRule.findMany({
				where: {
					instance,
					isEnabled: true,
					OR: [{ isGlobal: true }, { userAssignments: { some: { userId: currChat?.userId ?? -1 } } }]
				},
				include: { schedules: true },
				orderBy: [{ id: "desc" }]
			});

			logger.log("[AutoResponse] Regras candidatas carregadas", { totalRules: rules.length });

			if (!rules.length) return false;

			const toLocalInTZ = (d: Date, tz: string) => {
				const fmt = new Intl.DateTimeFormat("en-CA", {
					timeZone: tz,
					year: "numeric",
					month: "2-digit",
					day: "2-digit",
					hour: "2-digit",
					minute: "2-digit",
					hour12: false
				});
				const parts = fmt.formatToParts(d);
				const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value ?? "";
				const y = Number(get("year"));
				const m = Number(get("month"));
				const da = Number(get("day"));
				const h = Number(get("hour"));
				const mi = Number(get("minute"));
				return new Date(Date.UTC(y, m - 1, da, h, mi, 0, 0));
			};

			const parseHHmm = (s: string) => {
				const [hh = 0, mm = 0] = s.split(":").map(Number);

				return hh * 60 + mm;
			};

			const minutesOfDay = (d: Date) => d.getUTCHours() * 60 + d.getUTCMinutes();

			const lastDayOfMonth = (y: number, m1_12: number) => {
				return new Date(Date.UTC(y, m1_12, 0)).getUTCDate();
			};

			const inDateWindow = (nowLocal: Date, startDate?: Date | null, endDate?: Date | null) => {
				if (startDate && nowLocal < startDate) return false;
				if (endDate && nowLocal > endDate) return false;
				return true;
			};

			const inTimeWindow = (nowLocal: Date, startTime: string, endTime: string) => {
				const nowMin = minutesOfDay(nowLocal);
				const s = parseHHmm(startTime);
				const e = parseHHmm(endTime);
				if (s <= e) return nowMin >= s && nowMin <= e;
				return nowMin >= s || nowMin <= e;
			};

			const scheduleMatchesNow = (sched: AutomaticResponseSchedule, now: Date) => {
				const tz = sched.timezone || "America/Fortaleza";
				const nowLocal = toLocalInTZ(now, tz);

				if (!sched.startTime || !sched.endTime) return false;

				const sDate = sched.startDate ? toLocalInTZ(sched.startDate, tz) : null;
				const eDate = sched.endDate ? toLocalInTZ(sched.endDate, tz) : null;
				if (!inDateWindow(nowLocal, sDate, eDate)) return false;

				if (!inTimeWindow(nowLocal, sched.startTime, sched.endTime)) return false;

				const y = nowLocal.getUTCFullYear();
				const m = nowLocal.getUTCMonth() + 1;
				const d = nowLocal.getUTCDate();
				const wd = nowLocal.getUTCDay();
				const freq = (sched.frequency as any) || "WEEKLY";

				if (freq === "DAILY") return true;

				if (freq === "WEEKLY") {
					const jsonDays = sched.daysOfWeek as unknown as number[] | null | undefined;
					if (jsonDays && jsonDays.length) return jsonDays.includes(wd);
					if (sched.dayOfWeek !== null && sched.dayOfWeek !== undefined) return wd === sched.dayOfWeek;
					return false;
				}

				if (freq === "MONTHLY") {
					if (!sched.dayOfMonth) return false;
					const lastDM = lastDayOfMonth(y, m);
					const eff = Math.min(sched.dayOfMonth, lastDM);
					return d === eff;
				}

				if (freq === "YEARLY") {
					if (!sched.dayOfMonth || !sched.month) return false;
					if (m !== sched.month) return false;
					const lastDM = lastDayOfMonth(y, m);
					const eff = Math.min(sched.dayOfMonth, lastDM);
					return d === eff;
				}

				if (freq === "ONCE") {
					return !!sched.startDate;
				}

				return false;
			};

			// 2) Filtra as regras que possuem ALGUM schedule ativo agora, e escolhe o schedule que bateu
			const now = new Date();
			type Applicable = {
				rule: RuleWithIncludes;
				schedule: AutomaticResponseSchedule;
				windowMinutes: number; // usado para decidir empates (preferimos a janela mais "estreita")
			};
			const applicable: Applicable[] = [];

			for (const r of rules) {
				const activeSched = r.schedules.find((s) => scheduleMatchesNow(s, now));
				if (!activeSched) continue;

				// calcula o tamanho da janela (em minutos) para critério de especificidade
				const sMin = parseHHmm(activeSched.startTime);
				const eMin = parseHHmm(activeSched.endTime);
				let width = eMin - sMin;
				if (width < 0) width += 24 * 60; // cruza meia-noite

				applicable.push({ rule: r, schedule: activeSched, windowMinutes: width });
			}

			if (!applicable.length) {
				logger.log("[AutoResponse] Nenhuma regra ativa no momento.", { contactId: contact.id });
				return false;
			}

			logger.log("[AutoResponse] Regras ativas encontradas", { totalActiveRules: applicable.length });

			// 3) Resolução de choque:
			//    - Se existir qualquer GLOBAL aplicável, considera APENAS as globais.
			//    - Caso contrário, segue com as específicas do usuário.
			const hasGlobal = applicable.some((x) => x.rule.isGlobal);
			let chosenPool = hasGlobal
				? applicable.filter((x) => x.rule.isGlobal)
				: applicable.filter((x) => !x.rule.isGlobal);

			// 4) Se ainda restarem múltiplas, escolhemos APENAS UMA para não spammar:
			//    - 1º: menor janela (mais específica)
			//    - 2º: mais recente (id DESC já veio da consulta, mas reforçamos)
			chosenPool.sort((a, b) => {
				if (a.windowMinutes !== b.windowMinutes) return a.windowMinutes - b.windowMinutes;
				return b.rule.id - a.rule.id;
			});

			const chosen = chosenPool[0]!;
			const ruleToApply = chosen.rule;

			logger.log(`[AutoResponse] Regra selecionada: "${ruleToApply.name}" (global=${ruleToApply.isGlobal})`, {
				ruleId: ruleToApply.id,
				windowMinutes: chosen.windowMinutes,
				chatId: currChat?.id || null
			});

			// 5) Flood-guard rápido global (30s): evita duplicidade acidental
			const FLOOD_SECONDS = 30;
			if (contact.lastOutOfHoursReplySentAt) {
				const secs = (now.getTime() - new Date(contact.lastOutOfHoursReplySentAt).getTime()) / 1000;
				if (secs < FLOOD_SECONDS) {
					logger.log(`[AutoResponse] Flood-guard global ativo (${FLOOD_SECONDS}s). Pulando envio.`, {
						secondsSinceLastReply: secs,
						contactId: contact.id
					});
					return false;
				}
			}

			// 6) Cooldown por-regra (via billingCategory = AUTO_REPLY_RULE:<id>)
			const billingCategory = `AUTO_REPLY_RULE:${ruleToApply.id}`;
			const lastByRule = await prismaService.wppMessage.findFirst({
				where: {
					contactId: contact.id,
					from: "system:auto-reply",
					billingCategory
				},
				orderBy: { sentAt: "desc" }
			});

			if (lastByRule) {
				const secs = (now.getTime() - new Date(lastByRule.sentAt).getTime()) / 1000;
				if (secs < ruleToApply.cooldownSeconds) {
					logger.log(`[AutoResponse] Cooldown por-regra ativo (ruleId=${ruleToApply.id}). Pulando envio.`, {
						secondsSinceLastRuleReply: secs,
						cooldownSeconds: ruleToApply.cooldownSeconds
					});
					return false;
				}
			}

			const sector = await prismaService.wppSector.findUnique({
				where: { id: currChat?.sectorId || -1 }
			});

			if (!sector) {
				logger.log("[AutoResponse] Setor não encontrado para envio de resposta automática. Pulando envio.", {
					contactId: contact.id,
					chatId: currChat?.id || null,
					sectorId: currChat?.sectorId || null
				});
				return false;
			}

			logger.log("[AutoResponse] Enviando resposta automática", {
				ruleId: ruleToApply.id,
				contactId: contact.id,
				phone: contact.phone,
				sectorId: sector.id,
				hasFile: !!ruleToApply.fileId
			});

			const contactAddress = contactsService.resolveContactAddress(contact);
			if (!contactAddress) {
				logger.log("[AutoResponse] Contato sem identificador WhatsApp para envio. Pulando resposta automática.", {
					ruleId: ruleToApply.id,
					contactId: contact.id
				});
				return false;
			}

			// 7) Envia e atualiza "último envio"
			const sentAutoReply = await whatsappService.sendAutoReplyMessage(
				instance,
				sector,
				contactAddress,
				ruleToApply.message,
				ruleToApply.fileId
			);

			if (!sentAutoReply) {
				logger.log("[AutoResponse] Falha no envio da resposta automática. lastOutOfHoursReplySentAt não será atualizado.", {
					ruleId: ruleToApply.id,
					contactId: contact.id
				});
				return false;
			}

			// A partir daqui o cliente já recebeu a resposta automática: mesmo que a
			// atualização do controle falhe, o agente de IA não deve responder também.
			autoReplySent = true;

			await prismaService.wppContact.update({
				where: { id: contact.id },
				data: { lastOutOfHoursReplySentAt: new Date() }
			});

			logger.log("[AutoResponse] Resposta automática enviada e controle de envio atualizado", {
				ruleId: ruleToApply.id,
				contactId: contact.id,
				autoReplyMessageId: sentAutoReply.id
			});

			return true;
		} catch (err) {
			logger.log("[AutoResponse] Erro ao avaliar/enviar resposta automática", {
				instance,
				contactId: contact.id,
				chatId: currChat?.id || null,
				autoReplySent,
				error: sanitizeErrorMessage(err)
			});

			return autoReplySent;
		}
	}
}

const messagesDistributionServiceInstance = new MessagesDistributionService();

// Configura o handler de processamento da fila após a instância ser criada
messageQueueService.setProcessHandler({
	processMessage: messagesDistributionServiceInstance.processMessageFromQueue.bind(messagesDistributionServiceInstance)
});

export default messagesDistributionServiceInstance;
