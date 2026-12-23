import { walletHistoryFilter } from "./wallet-membership";
import walletsService from "./wallets.service";
import { SessionData } from "../sdk-local";
import { Logger, sanitizeErrorMessage } from "@in.pulse-crm/utils";
import { InternalMessage, WppChat, WppClient, WppClientType, WppContact, WppMessage, WppSector } from "@prisma/client";
import { BadRequestError, ConflictError, InternalServerError, NotFoundError } from "@rgranatodutra/http-errors";
import "dotenv/config";
import { TemplateMessage } from "../adapters/template.adapter";
import CreateMessageDto from "../dtos/create-message.dto";
import { TemplateVariables } from "../types/whatsapp-api.types";
import {
	EditMessageOptions,
	SendFileOptions,
	SendMessageOptions
} from "../types/whatsapp-instance.types";
import ProcessingLogger from "../utils/processing-logger";
import { resolveEditMessageId } from "../utils/resolve-edit-message-id";
import { normalizeMentionEntities } from "../utils/message-mention-metadata";
import GupshupWhatsappClient from "../whatsapp-client/gupshup-whatsapp-client";
import RemoteWhatsappClient from "../whatsapp-client/remote-whatsapp-client";
import WABAWhatsappClient from "../whatsapp-client/waba-whatsapp-client";
import WhatsappClient from "../whatsapp-client/whatsapp-client";
import WWEBJSWhatsappClient from "../whatsapp-client/wwebjs-whatsapp-client";
import filesService from "./files.service";
import instancesService from "./instances.service";
import internalChatsService from "./internal-chats.service";
import messagesDistributionService from "./messages-distribution.service";
import messagesService from "./messages.service";
import prismaService from "./prisma.service";
import contactsService from "./contacts.service";
import { createUploadTraceLogger } from "../utils/file-upload-trace";
import readyMessagesService from "./ready-messages.service";
import { WabaDeliveryError, WabaTemplateBodyValuesError } from "../utils/waba-send";
import { wabaDownloadLinkFields } from "../utils/operator-send-delivery";
import { getTemplateAttribution } from "../utils/template-attribution";
import humanBehavior from "./human-behavior-config.service";
import type { HumanBehaviorConfig } from "../utils/human-behavior.simulator";
import { admitHumanSend } from "./operator-pause-admission.runtime";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { tenantSqlInstanceNames } from "../tenant-sql/router";
import type { TemplateSelection } from "./meta-template-selection.service";
import { prepareTemplateDelivery } from "./meta-template-delivery.service";
import type { TemplateMedia } from "./meta-flow-form";

export interface SendTemplateData {
	/** A consistency check only. The server still authorizes and resolves the destination channel. */
	expectedClientId?: number;
	template: TemplateMessage;
	templateVariables: TemplateVariables;
	components: string[];
}

function verifyTemplateChannel(data: SendTemplateData, clientId: number) {
	if (data?.expectedClientId !== undefined && data.expectedClientId !== clientId) {
		throw new ConflictError("O canal mudou desde a seleção do template. Reabra a seleção.");
	}
}

function normalizeTemplateMessage(template: SendTemplateData["template"]): TemplateMessage {
	const raw = template?.raw;
	const rawLanguage = typeof raw?.language === "string" ? raw.language : raw?.language?.code;
	// Templates received from the official WhatsApp flow may omit source;
	// official WABA is the compatible default for this endpoint.
	const source = template?.source || (raw?.language ? "waba" : raw?.elementName ? "gupshup" : "waba");
	const name = template?.name || raw?.name || raw?.elementName || "";
	const language = template?.language || rawLanguage || raw?.languageCode || "";

	if (typeof source !== "string" || !source.trim() || typeof name !== "string" || !name.trim() ||
		typeof language !== "string" || !language.trim()) {
		throw new BadRequestError(
			"Template inválido: informe source, name e language (ou forneça um template raw compatível)."
		);
	}

	return { ...template, source, name, language };
}

interface SendBotMessageData {
	chat: WppChat;
	text?: string | null;
	quotedId?: number | null;
	agentId?: number | null;
	fileId?: number | null;
	beforeProviderSubmit?: () => Promise<void>;
}
interface WhatsappForwardTarget {
	id: string;
	isGroup: boolean;
}

interface InternalForwardTarget {
	id: number;
}
interface SendMessageData {
	sendAsChatOwner?: boolean;
	sendAsAudio?: boolean;
	sendAsDocument?: boolean;
	contactId: number;
	quotedId?: number | null;
	chatId?: number | null;
	text?: string | null;
	fileId?: number | string;
	isForwarded?: boolean;
	traceId?: string;
	readyMessageId?: number | string;
}

interface EditMessageData {
	options: EditMessageOptions;
	session: SessionData;
	logger: ProcessingLogger;
}

export function getMessageType(fileType: string, isAudio: boolean, isDocument: boolean) {
	if (isDocument) {
		return "document";
	}
	if (isAudio) {
		return "ptt";
	}
	if (fileType.startsWith("image/")) {
		return "image";
	}
	if (fileType.startsWith("video/")) {
		return "video";
	}
	if (fileType.startsWith("audio/")) {
		return "audio";
	}
	return "document";
}

class WhatsappService {
	private readonly clients = new Map<number, WhatsappClient>();
	/** Explicitly apply only one channel. Never rebuild unrelated provider sessions. */
	public async reloadClient(instance: string, id: number, configuration?: WppClient): Promise<void> {
		const row = configuration ?? await prismaService.wppClient.findFirst({ where: { id, instance } });
		if (!row) throw new NotFoundError("Canal não encontrado no tenant alvo.");
		if (row.instance !== instance || row.id !== id) throw new BadRequestError("Configuração do canal não pertence ao alvo.");
		const old = this.clients.get(id);
		if (old && old.instance !== instance) throw new BadRequestError("Canal pertence a outro tenant.");
		if (old instanceof WWEBJSWhatsappClient) await old.destroy();
		this.clients.delete(id);
		if (!row.isActive) return;
		let replacement: WhatsappClient;
		switch (row.type) {
			case WppClientType.WABA: replacement = new WABAWhatsappClient(id, instance, row.name, row.phone ?? "", row.WABAPhoneId ?? "", row.WABAAccountId ?? "", row.WABAToken ?? ""); break;
			case WppClientType.GUPSHUP: replacement = new GupshupWhatsappClient(id, instance, row.name, row.phone ?? "", row.gupshupToken ?? "", row.gupshupAppName ?? "", row.gupshupAppId ?? ""); break;
			case WppClientType.REMOTE: replacement = new RemoteWhatsappClient(id, instance, row.name, row.phone ?? "", row.remoteClientUrl ?? ""); break;
			case WppClientType.WWEBJS: replacement = new WWEBJSWhatsappClient(id, instance, row.name); break;
			default: throw new BadRequestError("Provedor não suportado.");
		}
		this.clients.set(id, replacement);
	}
	public async reloadHumanBehavior(instance: string, configuration?: HumanBehaviorConfig): Promise<void> {
		const config = configuration ? humanBehavior.applyConfig(instance, configuration) : await humanBehavior.loadConfig(instance, true);
		for (const client of this.clients.values()) if (client.instance === instance && client instanceof WWEBJSWhatsappClient) client.setHumanBehaviorConfig(config);
	}

	private async getActiveClients(): Promise<WppClient[]> {
		if (!tenantSqlEnabled()) return prismaService.wppClient.findMany({ where: { isActive: true } });

		const clients = await Promise.all(tenantSqlInstanceNames().map(async (instance) => {
			try {
				return await prismaService.wppClient.findMany({ where: { instance, isActive: true } });
			} catch (error) {
				const message = sanitizeErrorMessage(error) ?? "erro desconhecido";
				Logger.error(`Falha ao carregar canais da empresa ${instance}: ${message}`);
				return [];
			}
		}));
		return clients.flat();
	}

	public async buildClients() {
		const clients = await this.getActiveClients();

		for (const client of clients) {
			const loaded = this.clients.get(client.id);
			if (loaded && loaded.instance !== client.instance) {
				Logger.error(`Canal ${client.id} não carregado para ${client.instance}: já associado a ${loaded.instance}.`);
				continue;
			}
			switch (client.type) {
				case WppClientType.WWEBJS:
					const WWEBJSClient = new WWEBJSWhatsappClient(client.id, client.instance, client.name);
					this.clients.set(client.id, WWEBJSClient);
					break;
				case WppClientType.WABA:
					const WABAClient = new WABAWhatsappClient(
						client.id,
						client.instance,
						client.name,
						client.phone || "",
						client.WABAPhoneId || "",
						client.WABAAccountId || "",
						client.WABAToken || ""
					);
					this.clients.set(client.id, WABAClient);
					break;
				case WppClientType.GUPSHUP:
					const GUPSHUPClient = new GupshupWhatsappClient(
						client.id,
						client.instance,
						client.name,
						client.phone || "",
						client.gupshupToken || "",
						client.gupshupAppName || "",
						client.gupshupAppId || ""
					);
					this.clients.set(client.id, GUPSHUPClient);
					break;
				case WppClientType.REMOTE:
					const RemoteClient = new RemoteWhatsappClient(
						client.id,
						client.instance,
						client.name,
						client.phone || "",
						client.remoteClientUrl || ""
					);
					this.clients.set(client.id, RemoteClient);
					break;
				default:
					break;
			}
		}
	}

	public getClient(id: number) {
		return this.clients.get(id);
	}

	public async editMessage({ session, options, logger: process }: EditMessageData) {
		process.log("Iniciando o processo de edição de mensagem.");
		try {
			const message = await prismaService.wppMessage.findFirstOrThrow({
				where: {
					instance: session.instance,
					OR: [
						{ wwebjsIdStanza: options.messageId },
						{ wwebjsId: options.messageId }
					]
				}
			});

			if (message.chatId) {
				const chat = await prismaService.wppChat.findFirst({ where: { id: message.chatId, instance: session.instance }, select: { walletId: true, userId: true } });
				if (chat) await walletsService.assertChatMember(session, chat);
			}
			if (!message.clientId) {
				throw new BadRequestError("Mensagem não possui client associado.");
			}

			process.log("Obtendo client do whatsapp...");
			const client = this.getClient(message.clientId);

			if (!client) {
				throw new BadRequestError("Client do WhatsApp não encontrado.");
			}

			const messageIdStrategy =
				client instanceof WWEBJSWhatsappClient ? "WWEBJS" : "STANZA_FIRST";
			const resolvedMessageId = resolveEditMessageId(messageIdStrategy, message);
			if (!resolvedMessageId) {
				throw new BadRequestError("Mensagem não possui um identificador compatível com o client.");
			}

			process.log(`Client obtido para o setor: ${session.sectorId}`);
			const editedMsg = await client.editMessage({ ...options, messageId: resolvedMessageId });

			return editedMsg;
		} catch (err) {
			process.log("Erro ao editar mensagem no WhatsApp.", err);
			throw new BadRequestError("Erro ao editar mensagem.", err);
		}
	}

	public async sendMessage(session: SessionData, clientId: number, to: string, data: SendMessageData) {
		await admitHumanSend(session, data.chatId, data.contactId, to);
		const parseBoolean = (value: unknown): boolean => {
			if (typeof value === "boolean") {
				return value;
			}

			if (typeof value === "string") {
				return value.trim().toLowerCase() === "true";
			}

			return false;
		};

		data.sendAsDocument = parseBoolean(data.sendAsDocument);
		data.sendAsAudio = parseBoolean(data.sendAsAudio);
		if (data.readyMessageId !== undefined && data.readyMessageId !== null && String(data.readyMessageId).trim()) {
			const readyMessageId = Number(data.readyMessageId);
			if (!Number.isInteger(readyMessageId) || readyMessageId <= 0) {
				throw new BadRequestError("readyMessageId inválido.");
			}
			await readyMessagesService.getReadyMessageForSend(session, readyMessageId);
		}

		const traceId = data.traceId || `${to}-${Date.now()}`;
		const trace = createUploadTraceLogger("whatsapp-service.service.send-message", traceId);
		const process = new ProcessingLogger(session.instance, "send-message", traceId, data);
		let pendingMsg: WppMessage | null = null;

		process.log("Iniciando o envio da mensagem.");
		trace.info("send-message.start", {
			clientId,
			to,
			contactId: data.contactId,
			chatId: data.chatId,
			fileId: data.fileId,
			sendAsAudio: data.sendAsAudio,
			sendAsDocument: data.sendAsDocument,
		});
		try {
			process.log("Obtendo client do whatsapp...");
			const client = this.getClient(clientId);

			if (!client || client.instance !== session.instance) {
				throw new BadRequestError("Client do WhatsApp não encontrado.");
			}

			process.log(`Client obtido | clientId: ${clientId} | instance: ${session.instance}`);
			const text = `*${session.name}*: ${data.text || ""}`;
			const now = new Date();

			let message = {
				instance: session.instance,
				status: "PENDING",
				timestamp: now.getTime().toString(),
				sentAt: now,
				from: `me:${client._phone}`,
				to: `${to}`,
				type: "chat",
				body: text,
				userId: session.userId,
				clientId: client.id,
			} as CreateMessageDto;

			let options = { to, text } as SendMessageOptions;

			data.contactId && (message.contactId = +data.contactId);
			data.chatId && (message.chatId = +data.chatId);

			if (data.quotedId) {
				process.log(`Mensagem citada encontrada: ${data.quotedId}`);
				const quotedMsg = await prismaService.wppMessage.findUniqueOrThrow({
					where: {
						id: +data.quotedId
					}
				});

				options.quotedId = (quotedMsg.wwebjsIdStanza || quotedMsg.wwebjsId || quotedMsg.wabaId || quotedMsg.gupshupId)!;
				message.quotedId = quotedMsg.id;
				process.log(`ID enviado: ${options.quotedId}`);
			}

			if ("fileId" in data && !!data.fileId) {
				process.log(`Processando arquivo com ID: ${data.fileId}`);
				trace.info("file.metadata.fetch.start", { fileId: data.fileId });

				const fileData = await filesService.fetchFileMetadata(Number(data.fileId));
				trace.info("file.metadata.fetch.success", {
					fileId: fileData.id,
					fileName: fileData.name,
					fileSize: fileData.size,
					fileType: fileData.mime_type,
				});

				process.log(`Arquivo encontrado: ${fileData.name}`);
				const publicFileUrl = filesService.getPublicFileUrl(session.instance, fileData.public_id);

				options = {
					...options,
					fileId: fileData.id,
					file: fileData,
					localFileUrl: filesService.getFileDownloadUrl(fileData.id),
					publicFileUrl,
					sendAsAudio: data.sendAsAudio === true,
					sendAsDocument: data.sendAsDocument === true,
				};

				message.fileId = fileData.id;
				message.fileName = fileData.name;
				message.fileType = fileData.mime_type;
				message.fileSize = String(fileData.size);
				message.type = getMessageType(
					fileData.mime_type,
					data.sendAsAudio === true,
					data.sendAsDocument === true
				);
				process.log("Arquivo processado com sucesso.", message);
			}

			process.log("Salvando mensagem no banco de dados.", message);
			trace.info("message.pending.persist.start", {
				type: message.type,
				fileId: message.fileId,
			});
			pendingMsg = await messagesService.insertMessage(message);
			trace.info("message.pending.persist.success", { messageId: pendingMsg.id });
			process.log("Enviando mensagem para o cliente.");

			messagesDistributionService.notifyMessage(process, pendingMsg);
			process.log("Mensagem pendente notificada via socket.", pendingMsg);

			process.log("Enviando mensagem para o WhatsApp.", options);
			trace.info("client.send.start", {
				clientId: client.id,
				to: options.to,
				hasFile: "fileId" in data && !!data.fileId,
			});
			const sentMsg = await client.sendMessage(options);
			trace.info("client.send.success", {
				wwebjsId: sentMsg.wwebjsId,
				wabaId: sentMsg.wabaId,
				gupshupId: sentMsg.gupshupId,
			});
			process.log("Atualizando mensagem no banco de dados.", sentMsg);

			message = {
				...pendingMsg,
				...sentMsg,
				...wabaDownloadLinkFields(options, sentMsg),
				status: "SENT",
				isForwarded:
					typeof sentMsg.isForwarded === "boolean"
						? sentMsg.isForwarded
						: typeof pendingMsg.isForwarded === "boolean"
							? pendingMsg.isForwarded
							: false
			} as CreateMessageDto;

			const savedMsg = await messagesService.updateMessage(pendingMsg.id, {
				...message,
				quotedId:
					typeof message.quotedId === "number"
						? message.quotedId
						: typeof message.quotedId === "string" && /^\d+$/.test(message.quotedId)
							? Number(message.quotedId)
							: null
			});

			messagesDistributionService.notifyMessage(process, savedMsg);
			process.log("Mensagem salva no banco de dados.", savedMsg);
			trace.info("send-message.success", {
				messageId: savedMsg.id,
				status: savedMsg.status,
				fileId: savedMsg.fileId,
			});
			process.success(savedMsg);

			return savedMsg;
		} catch (err) {
			trace.error("send-message.failed", err, {
				pendingMessageId: pendingMsg?.id,
				clientId,
				to,
				fileId: data.fileId,
			});
			if (pendingMsg) {
				try {
					const status = err instanceof WabaDeliveryError && err.deliveryStatus === "UNKNOWN" ? "UNKNOWN" : "ERROR";
					const errorMessage = await messagesService.updateMessage(pendingMsg.id, { status });
					await messagesDistributionService.notifyMessage(process, errorMessage);
					process.log("Resultado da tentativa de envio registrado.", { messageId: pendingMsg.id, status });
				} catch (statusErr) {
					process.log("Falha ao marcar mensagem como ERROR.", sanitizeErrorMessage(statusErr));
				}
			}

			process.failed("Erro ao enviar mensagem: " + sanitizeErrorMessage(err));
			throw new BadRequestError("Erro ao enviar mensagem: " + sanitizeErrorMessage(err), err);
		}
	}

	public async createSimulatedAgentMessage(chatId: number, text: string, agentId: number, instance?: string | null) {
		const process = new ProcessingLogger("internal", "simulate-agent-message", `${chatId}-${Date.now()}`, {
			chatId,
			agentId,
			instance: instance ?? null,
		});

		const chat = await prismaService.wppChat.findFirst({
			where: { id: chatId, ...(instance ? { instance } : {}) },
			include: { contact: true },
		});

		if (!chat) {
			throw new NotFoundError("Chat não encontrado.");
		}

		if (!chat.contact) {
			throw new BadRequestError("Chat ou contato não encontrado.");
		}

		const contactAddress = contactsService.resolveContactAddress(chat.contact);
		if (!contactAddress) {
			throw new BadRequestError("Contato sem identificador WhatsApp para envio.");
		}

		const now = new Date();
		const message = await messagesService.insertMessage({
			instance: chat.instance,
			status: "SENT",
			timestamp: now.getTime().toString(),
			sentAt: now,
			from: `bot:ai-agent:${agentId}`,
			to: contactAddress,
			type: "chat",
			body: text,
			chatId: chat.id,
			contactId: chat.contact.id,
			agentId,
			clientId: null,
		});

		await messagesDistributionService.notifyMessage(process, message);
		process.success(message);

		return message;
	}

	public async createSimulatedAgentTemplateMessage(
		chatId: number,
		agentId: number,
		templateName: string,
		templateLanguage: string | null,
		instance?: string | null,
	) {
		const process = new ProcessingLogger("internal", "simulate-agent-template-message", `${chatId}-${Date.now()}`, {
			chatId,
			agentId,
			templateName,
			templateLanguage,
			instance: instance ?? null,
		});

		const chat = await prismaService.wppChat.findFirst({
			where: { id: chatId, ...(instance ? { instance } : {}) },
			include: {
				contact: true,
				sector: true,
			},
		});

		if (!chat) {
			throw new NotFoundError("Chat não encontrado.");
		}

		if (!chat.contact) {
			throw new BadRequestError("Chat ou contato não encontrado.");
		}

		const contactAddress = contactsService.resolveContactAddress(chat.contact);
		if (!contactAddress) {
			throw new BadRequestError("Contato sem identificador WhatsApp para envio.");
		}

		const templateText = await this.resolveTemplatePreviewText(
			chat.instance,
			chat.sector?.defaultClientId ?? null,
			templateName,
			templateLanguage,
		);

		const now = new Date();
		const message = await messagesService.insertMessage({
			instance: chat.instance,
			status: "SENT",
			timestamp: now.getTime().toString(),
			sentAt: now,
			from: `bot:ai-agent:${agentId}`,
			to: contactAddress,
			type: "chat",
			body: templateText,
			chatId: chat.id,
			contactId: chat.contact.id,
			agentId,
			clientId: null,
		});

		await messagesDistributionService.notifyMessage(process, message);
		process.success(message);

		return message;
	}

	private async resolveTemplatePreviewText(
		instance: string,
		clientId: number | null,
		templateName: string,
		templateLanguage: string | null,
	): Promise<string> {
		if (!clientId) {
			return templateName;
		}

		try {
			const templates = await this.getTemplates(clientId, instance);
			const template = templates.find((item) => {
				if (item.name !== templateName) {
					return false;
				}

				if (!templateLanguage) {
					return true;
				}

				return item.language === templateLanguage;
			});

			return template?.text?.trim() || templateName;
		} catch (error) {
			Logger.debug(`[simulate-agent-template-message] Failed to resolve template text: ${sanitizeErrorMessage(error)}`);
			return templateName;
		}
	}

	public async sendBotMessage(to: string, clientId: number, data: SendBotMessageData) {
		const process = new ProcessingLogger(data.chat.instance, "send-bot-message", `${to}-${Date.now()}`, data);
		let pendingMsg: WppMessage | null = null;
		const text = data.text ?? "";

		process.log("Iniciando o envio da mensagem.");
		try {
			process.log("Obtendo client do whatsapp...");
			const client = this.getClient(clientId);
			if (!client) {
				throw new BadRequestError("Client do WhatsApp não encontrado.");
			}

			process.log(`Client obtido para o setor: ${data.chat.sectorId || 1}`);
			const now = new Date();

			let message = {
				instance: data.chat.instance,
				status: "PENDING",
				timestamp: now.getTime().toString(),
				sentAt: now,
				from: data.agentId ? `bot:ai-agent:${data.agentId}` : `bot:${client._phone}`,
				to: `${to}`,
				type: "chat",
				body: text,
				clientId: client.id,
				...(data.agentId ? { agentId: data.agentId } : {}),
			} as CreateMessageDto;

			let options = { to, text } as SendMessageOptions;
			message.chatId = data.chat.id;
			data.chat.contactId && (message.contactId = data.chat.contactId);

			if (data.quotedId) {
				process.log(`Mensagem citada encontrada: ${data.quotedId}`);
				const quotedMsg = await prismaService.wppMessage.findUniqueOrThrow({
					where: {
						id: +data.quotedId
					}
				});

				options.quotedId = (quotedMsg.wwebjsIdStanza || quotedMsg.wwebjsId || quotedMsg.wabaId || quotedMsg.gupshupId)!;
				message.quotedId = quotedMsg.id;
			}

			if (data.fileId) {
				process.log(`Processando arquivo do agente com ID: ${data.fileId}`);
				const fileData = await filesService.fetchFileMetadata(data.fileId);

				options = {
					...options,
					file: fileData,
					fileId: data.fileId,
					localFileUrl: filesService.getFileDownloadUrl(data.fileId),
					publicFileUrl: filesService.getPublicFileUrl(data.chat.instance, fileData.public_id),
					sendAsAudio: false,
					sendAsDocument: ["image", "video"].every((type) => !fileData.mime_type.startsWith(type)),
				};

				message.type = getMessageType(fileData.mime_type, false, false);
				message.fileId = fileData.id;
				message.fileName = fileData.name;
				message.fileType = fileData.mime_type;
				message.fileSize = String(fileData.size);
			}
			process.log("Salvando mensagem no banco de dados.", message);
			pendingMsg = await messagesService.insertMessage(message);
			process.log("Enviando mensagem para o cliente.", options);

			const delay = Math.floor(Math.random() * (5000 - 500 + 1)) + 500;
			process.log(`Aguardando ${delay}ms antes de enviar a mensagem...`);
			await new Promise((resolve) => setTimeout(resolve, delay));
			await data.beforeProviderSubmit?.();
			const sentMsg = await client.sendMessage(options);
			process.log("Atualizando mensagem no banco de dados.", sentMsg);

			message = {
				...pendingMsg,
				...sentMsg,
				...wabaDownloadLinkFields(options, sentMsg),
				status: "SENT",
				// O from passa a ser o do provedor (me:<telefone>); a resposta da IA continua
				// identificada pelo agentId da mensagem pendente, mesmo que um client devolva outro valor.
				agentId: pendingMsg.agentId ?? null,
				isForwarded:
					typeof sentMsg.isForwarded === "boolean"
						? sentMsg.isForwarded
						: typeof pendingMsg.isForwarded === "boolean"
							? pendingMsg.isForwarded
							: false // <- garante que nunca será null
			} as CreateMessageDto;

			const savedMsg = await messagesService.updateMessage(pendingMsg.id, {
				...message,
				quotedId:
					typeof message.quotedId === "number"
						? message.quotedId
						: typeof message.quotedId === "string" && /^\d+$/.test(message.quotedId)
							? Number(message.quotedId)
							: null
			});
			process.log("Mensagem salva no banco de dados.", savedMsg);
			messagesDistributionService.notifyMessage(process, savedMsg);
			process.success(savedMsg);

			return savedMsg;
		} catch (err) {
			if (pendingMsg) {
				try {
					const status = err instanceof WabaDeliveryError && err.deliveryStatus === "UNKNOWN" ? "UNKNOWN" : "ERROR";
					const errorMessage = await messagesService.updateMessage(pendingMsg.id, { status });
					await messagesDistributionService.notifyMessage(process, errorMessage);
					process.log("Resultado da tentativa de envio do bot registrado.", { messageId: pendingMsg.id, status });
				} catch (statusErr) {
					process.log("Falha ao marcar mensagem de bot como ERROR.", sanitizeErrorMessage(statusErr));
				}
			}

			process.failed("Erro ao enviar mensagem: " + sanitizeErrorMessage(err));
			Logger.error(
				`[send-bot-message] Outbound send failed for chat ${data.chat.id}`,
				err instanceof Error ? err : new Error(String(err)),
			);
			if (data.beforeProviderSubmit && err instanceof ConflictError) throw err;
			throw new BadRequestError("Erro ao enviar mensagem.", err);
		}
	}

	public async getResults(instance: string) {
		const query = "SELECT CODIGO AS id, NOME AS name, COD_ACAO, FIDELIZARCOTACAO FROM resultados";
		const result = await instancesService.executeQuery<{ id: number; name: string }[]>(instance, query, []);

		return result;
	}

	private unsafeGetWwebjsClient(instance: string): WWEBJSWhatsappClient | null {
		const correctClient = this.getWwebjsClient(instance);

		if (correctClient) {
			return correctClient;
		}

		const clients = this.clients.values();
		const wwebjsClient: WWEBJSWhatsappClient =
			(Array.from(clients).find(
				(client) => client instanceof WWEBJSWhatsappClient && client.isReady
			) as WWEBJSWhatsappClient) || null;

		return wwebjsClient;
	}

	private getWwebjsClient(instance: string): WWEBJSWhatsappClient | null {
		const clients = this.clients.values();
		const wwebjsClient: WWEBJSWhatsappClient =
			(Array.from(clients).find(
				(client) => client instanceof WWEBJSWhatsappClient && client.instance === instance && client.isReady
			) as WWEBJSWhatsappClient) || null;

		return wwebjsClient;
	}

	public async getWabaClientByRecipient(recipient: string): Promise<WABAWhatsappClient | null> {
		const findClient = await prismaService.wppClient.findFirst({
			where: {
				type: "WABA",
				phone: recipient
			}
		});

		if (!findClient) {
			return null;
		}

		const instancedClient = this.getClient(findClient.id);

		if (instancedClient instanceof WABAWhatsappClient) {
			return instancedClient;
		}

		return null;
	}

	public async getValidWhatsappPhone(instance: string, phone: string) {
		const wwebjs = this.unsafeGetWwebjsClient(instance);
		const validPhone = wwebjs ? await wwebjs?.getValidWhatsapp(phone) : phone;

		return validPhone;
	}

	public async getProfilePictureUrl(instance: string, phone: string, clientId?: number) {
		try {
			const candidate = clientId === undefined ? this.getWwebjsClient(instance) : this.getClient(clientId);
			const wwebjs = candidate instanceof WWEBJSWhatsappClient && candidate.instance === instance && candidate.isReady
				? candidate : null;
			const url = wwebjs ? await wwebjs?.getProfilePictureUrl(phone) : null;

			return url;
		} catch {
			return null;
		}
	}

	public async getGroups(clientId: number) {
		const client = this.getClient(clientId);

		const isWwebjs = client instanceof WWEBJSWhatsappClient;
		const isRemote = client instanceof RemoteWhatsappClient;

		if (!isWwebjs && !isRemote) {
			throw new BadRequestError("Client is not WWEBJS client or Remote client");
		}

		const groups = await client.getGroups();

		return groups;
	}

	public async uploadTemplateMedia(session: SessionData, clientId: number, media: TemplateMedia) {
		const { instance, sectorId } = session;
		const channel = await prismaService.wppClient.findFirst({
			where: { id: clientId, instance, type: "WABA", isActive: true, sectors: { some: { id: sectorId, instance } } },
			select: { WABAAccountId: true, WABAPhoneId: true },
		});
		const client = this.getClient(clientId);
		if (!channel || !(client instanceof WABAWhatsappClient) || client.instance !== instance) {
			throw new BadRequestError("Canal oficial indisponível para o setor.");
		}
		return client.uploadTemplateMedia(media, channel);
	}

	public async sendTemplateInChat(session: SessionData, clientId: number, data: SendTemplateData, chatId: number, contactId: number) {
		const { instance, sectorId, userId } = session;
		const [chat, channel] = await Promise.all([
			prismaService.wppChat.findFirst({
				where: { id: chatId, instance, contactId, isFinished: false, OR: [
					{ userId }, { walletId: { not: null } },
					...(session.role === "ADMIN" ? [{ sectorId, userId: -1, walletId: null }] : []),
				] },
				select: { contact: true }
			}),
			prismaService.wppSector.findFirst({
				where: { id: sectorId, instance },
				select: { clients: { where: { id: clientId, instance, isActive: true }, select: { id: true } } }
			})
		]);
		if (!channel?.clients.length) throw new BadRequestError("Canal indisponível para o setor.");
		const contact = chat?.contact;
		if (!contact || contact.instance !== instance || contact.isDeleted || contact.isBlocked ||
			(contact.isOnlyAdmin && session.role !== "ADMIN")) throw new BadRequestError("Atendimento indisponível.");
		const to = contactsService.resolveContactAddress(contact);
		if (!to) throw new BadRequestError("Contato sem identificador WhatsApp.");
		// sendTemplate also applies wallet membership and pause admission to the active conversation.
		return this.sendTemplate(session, clientId, to, data, chatId, contactId);
	}

	/** Resolve the current catalog entry before opening a chat. Never trust raw components from the browser. */
	public async prepareManualTemplate(client: WhatsappClient, data: SendTemplateData) {
		verifyTemplateChannel(data, client.id);
		if (!(client instanceof WABAWhatsappClient)) return undefined;
		const template = await client.resolveManualTemplate(normalizeTemplateMessage(data?.template));
		try {
			await client.validateTemplate(template.raw, data.templateVariables);
		} catch (error) {
			if (error instanceof WabaTemplateBodyValuesError) throw new BadRequestError(error.message);
			throw error;
		}
		return { client, template };
	}

	public async sendTemplate(
		session: SessionData,
		clientId: number,
		to: string,
		data: SendTemplateData,
		chatId: number | null,
		contactId: number,
		options: {
			agentId?: number | null;
			waiting?: boolean;
			beforeProviderSubmit?: () => Promise<void>;
			prepared?: Awaited<ReturnType<WhatsappService["prepareManualTemplate"]>>;
		} = {}
	) {
		const waiting = options.waiting === true;
		verifyTemplateChannel(data, clientId);
		if (waiting ? chatId !== null || !options.prepared || !options.beforeProviderSubmit || options.agentId
			: !Number.isSafeInteger(chatId) || !chatId || chatId <= 0) {
			throw new BadRequestError("Destino inválido para o envio do template.");
		}
		await admitHumanSend(session, chatId, contactId, to);
		const process = new ProcessingLogger(session.instance, "send-template", `${contactId}-${Date.now()}`, { clientId, chatId, contactId, waiting });
		let stage = "normalize-template";

		try {
			process.debug("[send-template] Iniciando envio", {
				clientId,
				chatId,
				contactId,
				template: {
					id: data?.template?.id,
					name: data?.template?.name,
					source: data?.template?.source,
					language: data?.template?.language,
					sourceType: typeof data?.template?.source,
					nameType: typeof data?.template?.name,
					languageType: typeof data?.template?.language,
					rawPresent: Boolean(data?.template?.raw),
					rawLanguage: data?.template?.raw?.language,
				},
				componentCount: Array.isArray(data?.components) ? data.components.length : null,
				templateVariableKeys: data?.templateVariables ? Object.keys(data.templateVariables) : [],
			});

			// Validate and normalize template metadata before submitting to the provider.
			let template = normalizeTemplateMessage(data?.template);
			process.debug("[send-template] Template normalizado", {
				id: template.id,
				name: template.name,
				source: template.source,
				language: template.language,
			});

			stage = "resolve-client";
			const client = this.getClient(clientId);

			if (!client || client.instance !== session.instance) {
				throw new BadRequestError("Client do WhatsApp não encontrado.");
			}

			process.debug("[send-template] Cliente resolvido", {
				clientId,
				clientType: client.constructor.name,
			});

			// Only an internal chat opening may supply a preflight. The public route cannot override it.
			if (options.prepared && options.prepared.client !== client) {
				throw new ConflictError("O canal mudou durante a abertura. Reabra a seleção de templates.");
			}
			if (client instanceof WABAWhatsappClient && !options.agentId) {
				stage = "template-availability";
				template = options.prepared?.template ?? await client.resolveManualTemplate(template);
			}
			stage = "template-delivery";
			if (client instanceof WABAWhatsappClient && !options.prepared) {
				await client.validateTemplate(template.raw, data.templateVariables);
			}
			const delivery = client instanceof WABAWhatsappClient ? await prepareTemplateDelivery({
				instance: session.instance, clientId, contactId, sectorId: session.sectorId,
				userId: options.agentId ? null : session.userId, template, waiting, variables: data.templateVariables
			}) : undefined;
			const request = {
				to, template, templateVariables: data.templateVariables, components: data.components,
				...(delivery && { quickReplies: delivery.payloads, cardPayloads: delivery.cardPayloads, flowToken: delivery.flowToken })
			};
			await options.beforeProviderSubmit?.();
			stage = "provider-send";
			const message = chatId === null && client instanceof WABAWhatsappClient
				? await client.sendTemplate(request, null, contactId)
				: await client.sendTemplate(request, chatId!, contactId);
			process.debug("[send-template] Provider retornou sucesso", {
				messageType: message.type,
				status: message.status,
				wabaId: message.wabaId,
				gupshupId: message.gupshupId,
			});

			// A sessão identifica quem disparou; o dono atual da conversa não é prova de autoria.
			// Agentes continuam automáticos mesmo quando executam sob a sessão de um supervisor.
			Object.assign(message, getTemplateAttribution(session.userId, options.agentId));

			stage = "persist-message";
			const savedMsg = await messagesService.insertMessage(message);
			process.log("Mensagem salva no banco de dados.", { id: savedMsg.id });
			if (delivery) await delivery.save(savedMsg);
			if (!waiting) {
				stage = "notify-message";
				messagesDistributionService.notifyMessage(process, savedMsg);
			}
			process.success("Mensagem de template enviada com sucesso.");
		} catch (error) {
			const originalError = error instanceof Error
				? error
				: new Error(sanitizeErrorMessage(error) ?? String(error));
			process.debug("[send-template] Falha", {
				stage,
				name: originalError.name,
				message: originalError.message,
				stack: originalError.stack,
			});
			Logger.error(
				`[send-template] Falha na etapa ${stage} | instance=${session.instance} | clientId=${clientId} | chatId=${chatId} | template=${data?.template?.name || "unknown"}`,
				originalError
			);
			process.failed(originalError);
			if (stage === "persist-message" || stage === "notify-message") {
				throw new InternalServerError("O envio foi aceito, mas o registro local ficou incompleto. Não reenvie a mensagem.");
			}
			if (error instanceof WabaDeliveryError) {
				if (error.deliveryStatus === "UNKNOWN") throw new InternalServerError(error.message);
				throw new BadRequestError(error.message);
			}
			if (error instanceof WabaTemplateBodyValuesError || error instanceof ConflictError || error instanceof InternalServerError || error instanceof BadRequestError) throw error;
			if (stage === "provider-send" && !((error as { response?: unknown })?.response)) {
				throw new InternalServerError("Não foi possível confirmar o envio. Confira o histórico antes de tentar novamente.");
			}
			throw new BadRequestError("Erro ao enviar mensagem de template: " + sanitizeErrorMessage(error));
		}
	}

	/** Só os canais oficiais (WABA e Gupshup) têm templates; WWEBJS e REMOTE não. */
	public clientSupportsTemplates(clientId: number) {
		const client = this.getClient(clientId);

		return client instanceof WABAWhatsappClient || client instanceof GupshupWhatsappClient;
	}

	public async getTemplates(clientId: number, instance: string, purpose: TemplateSelection = "manual") {
		const client = this.getClient(clientId);
		if (!client || client.instance !== instance) {
			throw new BadRequestError("Client do WhatsApp não encontrado.");
		}
		return client instanceof WABAWhatsappClient ? client.getTemplates(purpose) : client.getTemplates();
	}

	public async forwardMessages(
		session: SessionData,
		clientId: number,
		messageIds: number[],
		sourceType: "whatsapp" | "internal",
		whatsappTargets?: WhatsappForwardTarget[],
		internalTargets?: InternalForwardTarget[]
	): Promise<void> {
		const process = new ProcessingLogger(
			session.instance,
			"forward-messages-service",
			`user:${session.userId}-${Date.now()}`,
			{
				messageCount: messageIds.length,
				whatsappTargetCount: whatsappTargets?.length || 0,
				internalTargetCount: internalTargets?.length || 0
			}
		);

		process.log("Iniciando processo de encaminhamento nativo com salvamento no banco.");

		const originalMessages: Array<WppMessage> | Array<InternalMessage> = [];

		if (sourceType === "whatsapp") {
			const memberIds = (await walletsService.getUserWallets(session)).map(row => row.id);
			const whatsappMessages = await prismaService.wppMessage.findMany({
				where: { instance: session.instance, id: { in: messageIds }, ...walletHistoryFilter(session.userId, memberIds) }
			});
			(originalMessages as Array<WppMessage>).push(...whatsappMessages);
		} else if (sourceType === "internal") {
			const internalMessages = await prismaService.internalMessage.findMany({
				where: { id: { in: messageIds } }
			});
			(originalMessages as Array<InternalMessage>).push(...internalMessages);
		}
		if (originalMessages.length === 0) {
			process.log("Nenhuma mensagem original foi encontrada para encaminhar.");
			return;
		}
		// Admit every external destination before persisting/sending any member of this batch.
		const destinations = new Map<WhatsappForwardTarget, { contact: WppContact | null; chat: WppChat | null }>();
		for (const target of whatsappTargets ?? []) {
			const contact = await contactsService.findContactByAddress(session.instance, target.id);
			const chat = contact ? await prismaService.wppChat.findFirst({ where: {
				instance: session.instance, contactId: contact.id, isFinished: false
			} }) : null;
			await admitHumanSend(session, chat?.id, contact?.id, target.id);
			destinations.set(target, { contact, chat });
		}

		if (whatsappTargets && whatsappTargets.length > 0) {
			try {
				const client = await this.getClient(clientId);

				if (!client || client.instance !== session.instance) {
					throw new BadRequestError("Client do WhatsApp não encontrado.");
				}

				if (
					!(client instanceof WWEBJSWhatsappClient) &&
					!(client instanceof RemoteWhatsappClient)
				) {
					process.log(
						"Cliente sem encaminhamento nativo detectado. Aplicando fallback de encaminhamento para o provedor atual."
					);
				}

				for (const target of whatsappTargets) {
					try {
						const { contact, chat } = destinations.get(target)!;

						for (const originalMsg of originalMessages) {
							const now = new Date();
							// WABA may send the attachment as a link. Notify only once we know the outcome and representation.
							const waitForLink = sourceType === "whatsapp" && client instanceof WABAWhatsappClient && !!originalMsg.fileId;
							const messageToSave: CreateMessageDto = {
								clientId: clientId,
								instance: session.instance,
								status: waitForLink ? "PENDING" : "SENT",
								timestamp: now.getTime().toString(),
								sentAt: now,
								from: `me:${client._phone}`,
								to: target.id,
								type: originalMsg.type,
								body: originalMsg.body,
								...(originalMsg.mentionMetadata != null ? { mentionEntities: normalizeMentionEntities(originalMsg.mentionMetadata) } : {}),
								isForwarded: true,
								contactId: contact?.id ?? null,
								chatId: chat?.id ?? null,
								fileId: originalMsg.fileId,
								fileName: originalMsg.fileName,
								fileType: originalMsg.fileType,
								fileSize: originalMsg.fileSize
							};

							const savedMsg = await messagesService.insertMessage(messageToSave);
							if (!waitForLink) messagesDistributionService.notifyMessage(process, savedMsg);
							process.log(
								`Registro da mensagem ID:${originalMsg.id} salvo no banco para o alvo: ${target.id}. Novo ID: ${savedMsg.id}`
							);
							if (sourceType === "internal") {
								const options = {
									to: target.id,
									text: originalMsg.body || undefined
								} as SendMessageOptions | SendFileOptions;

								if (originalMsg.fileId) {
									(options as SendFileOptions).localFileUrl = filesService.getFileDownloadUrl(
										originalMsg.fileId
									);
									(options as SendFileOptions).sendAsAudio = originalMsg.type === "ptt";
									(options as SendFileOptions).sendAsDocument = originalMsg.type === "document";
								}

								await client.sendMessage(options, target.isGroup);
							} else {
								let link;
								try {
									const messageId = this.resolveForwardSourceMessageId(client, originalMsg as WppMessage);
									if (!messageId) {
										throw new BadRequestError(
											`A mensagem original ID:${originalMsg.id} não possui identificador compatível para encaminhamento no cliente atual.`
										);
									}
									link = await client.forwardMessage(target.id, messageId, target.isGroup);
								} catch (err) {
									if (waitForLink) {
										const status = err instanceof WabaDeliveryError && err.deliveryStatus === "UNKNOWN" ? "UNKNOWN" : "ERROR";
										const failed = await messagesService.updateMessage(savedMsg.id, { status });
										await messagesDistributionService.notifyMessage(process, failed);
									}
									throw err;
								}
								if (waitForLink) {
									const forwarded = await messagesService.updateMessage(savedMsg.id, { ...link, status: "SENT" });
									await messagesDistributionService.notifyMessage(process, forwarded);
								}
							}

							process.log(
								`Mensagem ID:${originalMsg.id} encaminhada com sucesso via WhatsApp para: ${target.id}`
							);
						}
					} catch (err) {
						process.failed(
							`Falha ao processar encaminhamento para o alvo ${target.id}: ${sanitizeErrorMessage(err)}`
						);
					}
				}
			} catch (error) {
				process.failed(`Erro no bloco de encaminhamento para o WhatsApp: ${sanitizeErrorMessage(error)}`);
			}
		}

		if (internalTargets && internalTargets.length > 0) {
			try {
				process.log(`Iniciando encaminhamento para ${internalTargets.length} alvo(s) internos.`);
				await internalChatsService.forwardWppMessagesToInternal(
					session,
					originalMessages,
					sourceType,
					internalTargets.map((t) => t.id)
				);
				process.log("Encaminhamento para alvos internos delegado com sucesso.");
			} catch (error) {
				process.failed(`Erro no bloco de encaminhamento para chats internos: ${sanitizeErrorMessage(error)}`);
			}
		}

		process.success("Processo de encaminhamento concluído.");
	}

	private resolveForwardSourceMessageId(client: WhatsappClient, message: WppMessage): string | null {
		if (client instanceof WWEBJSWhatsappClient) {
			return message.wwebjsId;
		}

		if (client instanceof RemoteWhatsappClient) {
			return message.wwebjsIdStanza || message.wwebjsId || message.wabaId || message.gupshupId || null;
		}

		if (client instanceof WABAWhatsappClient) {
			return message.wabaId || message.gupshupId || message.wwebjsId || message.wwebjsIdStanza || null;
		}

		if (client instanceof GupshupWhatsappClient) {
			return message.gupshupId || message.wabaId || message.wwebjsId || message.wwebjsIdStanza || null;
		}

		return message.wwebjsId || message.wwebjsIdStanza || message.wabaId || message.gupshupId || null;
	}

	public async sendAutoReplyMessage(
		instance: string,
		sector: WppSector,
		to: string,
		text: string,
		fileId?: number | null
	) {
		const process = new ProcessingLogger(instance, "send-auto-reply", `${to}-${Date.now()}`, { to, text, fileId });

		try {
			process.log(`Iniciando envio de resposta automática para ${to}`);
			const client = this.getClient(sector.defaultClientId!);

			if (!client) {
				throw new InternalServerError("Client do WhatsApp não encontrado.");
			}
			const contact = await contactsService.findContactByAddress(instance, to);
			const chat = contact
				? await prismaService.wppChat.findFirst({
					where: { contactId: contact.id, isFinished: false }
				})
				: null;

			// Prepara as opções de envio (texto ou arquivo)
			let options: SendMessageOptions | SendFileOptions = { to, text };
			let messageType = "chat";


			if (fileId) {
				const fileData = await filesService.fetchFileMetadata(fileId);
				options = {
					...options,
					file: fileData,
					fileId: fileId,
					localFileUrl: filesService.getFileDownloadUrl(fileId),
					publicFileUrl: filesService.getPublicFileUrl(instance, fileData.public_id),
					sendAsAudio: false,
					sendAsDocument: ["image", "video"].every((type) => !fileData.mime_type.startsWith(type)),
				}
					;
				messageType = getMessageType(fileData.mime_type, false, false);
			}

			const sentMsgInfo = await client.sendMessage(options);

			const now = new Date();
			const messageToSave: CreateMessageDto = {
				clientId: client.id,
				instance,
				from: "system:auto-reply",
				to: to,
				body: text,
				status: "SENT",
				type: messageType,
				timestamp: now.getTime().toString(),
				sentAt: now,
				contactId: contact?.id ?? null,
				chatId: chat?.id ?? null,
				wwebjsId: sentMsgInfo.wwebjsId || null,
				wabaId: sentMsgInfo.wabaId || null,
				...("file" in options ? {
					fileId: options.file.id,
					fileName: options.file.name,
					fileType: options.file.mime_type,
					fileSize: String(options.file.size)
				} : {}),
				...wabaDownloadLinkFields(options, sentMsgInfo)
			};

			const savedMsg = await messagesService.insertMessage(messageToSave);
			process.log("Resposta automática salva no histórico.", savedMsg);

			if (savedMsg.chatId) {
				messagesDistributionService.notifyMessage(process, savedMsg);
			}
			process.success("Resposta automática enviada com sucesso.");

			return savedMsg;
		} catch (err) {
			process.failed(`Erro ao enviar resposta automática: ${sanitizeErrorMessage(err)}`);

			return undefined;
		}
	}

	/**
	 * Verifica se a janela de conversa ainda está aberta para um contato
	 * @param instance - Instância do WhatsApp
	 * @param phone - Telefone do contato
	 * @returns true se a janela estiver aberta, false caso contrário
	 */
	public async isConversationWindowOpen(instance: string, phone: string): Promise<boolean> {
		const process = new ProcessingLogger(instance, "check-conversation-window", phone, { phone });

		try {
			process.log("Verificando janela de conversa...");

			const contact = await contactsService.findContactByAddress(instance, phone);

			if (!contact) {
				process.log("Contato não encontrado - janela considerada fechada");
				process.success("Verificação concluída com sucesso.");
				return false;
			}

			if (!contact.conversationExpiration) {
				process.log("Contato sem data de expiração - janela considerada fechada");
				process.success("Verificação concluída com sucesso.");
				return false;
			}

			process.log("Contato encontrado, verificando data de expiração da conversa...", {
				conversationExpiration: contact.conversationExpiration
			});
			const expirationDate = new Date(+contact.conversationExpiration);
			const now = new Date();

			const isOpen = now < expirationDate;

			process.log(`Janela de conversa ${isOpen ? "ABERTA" : "FECHADA"}`, {
				expirationDate: expirationDate.toISOString(),
				currentDate: now.toISOString(),
				timeUntilExpiration: isOpen ? expirationDate.getTime() - now.getTime() : 0
			});
			process.success("Verificação concluída com sucesso.");

			return isOpen;
		} catch (err: any) {
			Logger.error("Erro ao verificar janela de conversa", err);
			process.failed(`Erro ao verificar janela de conversa: ${sanitizeErrorMessage(err)}`);
			return false; // Em caso de erro, considera a janela fechada por segurança
		}
	}
}

export default new WhatsappService();
