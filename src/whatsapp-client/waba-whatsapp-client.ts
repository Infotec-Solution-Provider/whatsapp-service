import { Logger } from "@in.pulse-crm/utils";
import axios from "axios";
import TemplateAdapter, { type WABATemplateMessage } from "../adapters/template.adapter";
import CreateMessageDto from "../dtos/create-message.dto";
import filesService from "../services/files.service";
import { loadTemplateVariableSources } from "../services/meta-template-variables.service";
import prismaService from "../services/prisma.service";
import { TemplateVariables, WABAMessageTemplate } from "../types/whatsapp-api.types";
import {
	EditMessageOptions,
	SendFileOptions,
	SendMessageOptions,
	SendReactionOptions,
	SendReactionResult,
	SendTemplateOptions,
	WhatsappGroup
} from "../types/whatsapp-instance.types";
import generateUID from "../utils/generate-uid";
import ProcessingLogger from "../utils/processing-logger";
import { classifyWabaSendError, sendWabaRequest, wabaPreparationError, WabaTemplateBodyValuesError } from "../utils/waba-send";
import WhatsappClient, { type ForwardedDownloadLink } from "./whatsapp-client";
import { wabaDownloadLinkFields } from "../utils/operator-send-delivery";
import { MessageReactionError, reactionEmoji } from "../utils/message-reaction";
import { isWabaMessageId, wabaPhone } from "../utils/waba-reaction";

interface GetTemplateVariablesProps {
	template: WABAMessageTemplate;
	variables: TemplateVariables;
}

const GRAPH_API_URL = "https://graph.facebook.com/v16.0";

class WABAWhatsappClient implements WhatsappClient {
	constructor(
		public readonly id: number,
		public readonly instance: string,
		public readonly name: string,
		public readonly _phone: string,
		private readonly wabaPhoneId: string,
		private readonly wabaAccountId: string,
		private readonly wabaToken: string
	) {
		Logger.info(
			[
				`WABA Client initialized for instance ${instance}!`,
				`Phone: ${_phone}`,
				`WABA Account ID: ${this.wabaAccountId}`,
				`WABA Phone ID: ${this.wabaPhoneId}`
			].join("\n")
		);
	}

	public async getProfilePictureUrl(_: string): Promise<string | null> {
		throw new Error("Method not implemented.");
	}

	public async isValidWhatsapp(_: string): Promise<boolean> {
		throw new Error("Method not implemented.");
	}

	public async sendMessage(options: SendMessageOptions): Promise<CreateMessageDto> {
		const process = new ProcessingLogger(this.instance, "waba-send-message", generateUID(), options);
		let dispatchStarted = false;

		try {
			process.log("Iniciando envio de mensagem...", options);

			const reqUrl = `${GRAPH_API_URL}/${this.wabaPhoneId}/messages`;
			const reqBody: any = {
				recipient_type: "individual",
				messaging_product: "whatsapp",
				to: options.to
			};
			if ("wabaCallbackData" in options && options.wabaCallbackData) {
				reqBody["biz_opaque_callback_data"] = options.wabaCallbackData;
			}
			if (options.quotedId) {
				reqBody["context"] = { message_id: options.quotedId };
			}

			let msgType = this.getSendMessageType(options);
			let messageText = options.text;
			process.log("Tipo de mensagem determinado: " + msgType);

			if (msgType !== "text" && "fileId" in options) {
				const fileSize = this.parseFileSizeBytes(options.file.size);

				const limitMb = msgType === "image" ? 5 : msgType === "document" ? 100 : 16;
				if (fileSize === null) throw new Error("Não foi possível determinar o tamanho do arquivo.");
				if (fileSize > limitMb * 1024 * 1024) {
					if (!options.publicFileUrl) throw new Error("Arquivo excede o limite do WhatsApp e não tem link de download.");
					process.log("Arquivo acima do limite da Meta. Enviando por link.", { fileId: options.fileId, fileSize });
					msgType = "text";
					messageText = [messageText, options.publicFileUrl].filter(Boolean).join("\n\n");
					reqBody["type"] = "text";
					reqBody["text"] = { body: messageText };
				} else {
					process.log("Iniciando upload de mídia...", {
						fileId: options.fileId,
						fileSize
					});

					const mediaId = await filesService.getWabaMedia(options.fileId);

					process.log("Montando corpo da mensagem de mídia...");
					reqBody["type"] = msgType;

					if (msgType === "audio") {
						messageText = null;
					}

					reqBody[msgType] = {
						id: mediaId,
						...(messageText ? { caption: messageText } : {}),
						...(msgType === "document" ? { filename: options.file.name } : {})
					};
				}
			} else {
				process.log("Montando corpo da mensagem de texto...");
				reqBody["type"] = "text";
				reqBody["text"] = { body: messageText };
			}

			const media = msgType !== "text" && "fileId" in options ? {
				type: msgType,
				renew: async (rejection: import("../utils/waba-send").WabaDeliveryError) => {
					const rejectedMediaId: string = reqBody[msgType].id;
					process.log("Meta rejeitou a mídia. Renovando o anexo antes de uma única nova tentativa.", {
						fileId: options.fileId, rejectedMediaId, error: rejection.message, details: rejection.details,
					});
					reqBody[msgType].id = await filesService.getWabaMedia(options.fileId, rejectedMediaId);
				},
			} : undefined;
			const response = await sendWabaRequest(async () => {
				process.log("Enviando mensagem a Graph API...", { url: reqUrl, body: structuredClone(reqBody) });
				dispatchStarted = true;
				return (await axios.post(reqUrl, reqBody, this.reqOptions)).data;
			}, media);
			process.log("Mensagem enviada com sucesso.", response.data);

			const now = new Date();
			const dto: CreateMessageDto = {
				clientId: this.id,
				instance: this.instance,
				from: `me:${this._phone}`,
				to: options.to,
				body: messageText || "",
				status: "PENDING",
				timestamp: now.getTime().toString(),
				sentAt: now,
				type: msgType,
				wabaId: response.id
			};

			process.log("Processo concluído com sucesso.");
			process.success(dto);

			return dto;
		} catch (error) {
			const failure = dispatchStarted ? classifyWabaSendError(error) : wabaPreparationError(error);
			Logger.error("Erro ao enviar mensagem via WABA:", failure);
			process.log("Falha ao enviar mensagem...");
			process.failed(failure);
			throw failure;
		}
	}

	public async editMessage({ }: EditMessageOptions): Promise<void> {
		throw new Error("Method not implemented.");
	}

	public async sendReaction(options: SendReactionOptions): Promise<SendReactionResult> {
		const emoji = reactionEmoji(options.emoji);
		const to = wabaPhone(options.to);
		if (options.isGroup || !to || !isWabaMessageId(options.messageId)) {
			throw new MessageReactionError("Alvo de reação WABA inválido.", 409);
		}
		const body = { messaging_product: "whatsapp", recipient_type: "individual", to, type: "reaction",
			reaction: { message_id: options.messageId, emoji },
			...(options.wabaCallbackData ? { biz_opaque_callback_data: options.wabaCallbackData } : {}) };
		try {
			// No media-renewal argument: transport uncertainty never triggers a second POST.
			const response = await sendWabaRequest(async () =>
				(await axios.post(`${GRAPH_API_URL}/${this.wabaPhoneId}/messages`, body, { ...this.reqOptions, timeout: 30_000 })).data);
			if (!isWabaMessageId(response.id)) throw new MessageReactionError("Recibo de reação WABA inválido; resultado incerto.", 502, "REACTION_DELIVERY_UNKNOWN");
			return { contractVersion: 1, status: "SENT", targetMessageId: options.messageId, reaction: emoji,
				removed: emoji === "", fromMe: true, timestamp: Date.now(), reactionId: response.id };
		} catch (error) {
			if (error instanceof MessageReactionError) throw error;
			const failure = classifyWabaSendError(error);
			throw failure.deliveryStatus === "FAILED"
				? new MessageReactionError("O WhatsApp oficial rejeitou a reação.", 409, "REACTION_REJECTED")
				: new MessageReactionError("Resultado da reação incerto; não repetir automaticamente.", 502, "REACTION_DELIVERY_UNKNOWN");
		}
	}

	public async forwardMessage(to: string, messageId: string, isGroup: boolean = false): Promise<ForwardedDownloadLink | undefined> {
		const process = new ProcessingLogger(this.instance, "waba-forward-message", generateUID(), {
			to,
			messageId,
			isGroup
		});

		try {
			process.log("Iniciando forward simulado - buscando mensagem original");

			// Busca a mensagem original
			const originalMessage = await prismaService.wppMessage.findFirst({
				where: {
					OR: [{ wabaId: messageId }, { gupshupId: messageId }, { wwebjsId: messageId }]
				}
			});

			if (!originalMessage) {
				throw new Error(`Mensagem não encontrada para forward: ${messageId}`);
			}

			process.log("Mensagem original encontrada", {
				id: originalMessage.id,
				type: originalMessage.type,
				hasFile: !!originalMessage.fileId
			});

			// Monta as opções de envio baseado na mensagem original
			let sendOptions: SendMessageOptions;

			if (originalMessage.fileId) {
				process.log("Preparando forward de mídia - buscando metadados do arquivo");

				const fileMetadata = await filesService.fetchFileMetadata(originalMessage.fileId);

				sendOptions = {
					to,
					text: originalMessage.body,
					fileId: originalMessage.fileId,
					localFileUrl: filesService.getFileDownloadUrl(originalMessage.fileId),
					publicFileUrl: filesService.getPublicFileUrl(this.instance, fileMetadata.public_id),
					sendAsAudio: originalMessage.type === "ptt",
					sendAsDocument: originalMessage.type === "document",
					file: fileMetadata
				} satisfies SendFileOptions;

				process.log("Opções de envio de mídia preparadas", sendOptions);
			} else {
				sendOptions = {
					to,
					text: originalMessage.body || ""
				};
				process.log("Preparando forward de texto", sendOptions);
			}

			process.log("Enviando mensagem forward...");
			const sent = await this.sendMessage(sendOptions);
			process.log("Forward simulado concluído com sucesso");
			process.success("Forward message completed");
			return wabaDownloadLinkFields(sendOptions, sent);
		} catch (error) {
			process.log("Erro no forward simulado", error);
			process.failed(error);
			throw error;
		}
	}

	private get reqOptions() {
		return {
			headers: {
				Authorization: `Bearer ${this.wabaToken}`
			}
		};
	}

	private getSendMessageType(options: SendMessageOptions) {
		if ("file" in options) {
			return this.getSendFileType(options.file.mime_type,);
		}

		return "text";
	}

	private getSendFileType(mimeType: string,): string {
		if (mimeType.startsWith("video/")) return "video";
		if (mimeType.startsWith("image/")) return "image";
		if (mimeType.startsWith("audio/")) return "audio";

		return "document";
	}

	private parseFileSizeBytes(size: unknown): number | null {
		if (typeof size === "number" && Number.isFinite(size)) {
			return size;
		}

		if (typeof size === "string") {
			const parsed = Number(size);
			if (Number.isFinite(parsed)) {
				return parsed;
			}
		}

		return null;
	}

	public async sendTemplate(
		options: SendTemplateOptions,
		chatId: number,
		contactId: number
	): Promise<CreateMessageDto> {
		const process = new ProcessingLogger(this.instance, "waba-send-template-message", generateUID(), {
			options,
			chatId,
			contactId
		});

		try {
			process.log("Iniciando envio de mensagem de template...");
			const requestURL = `https://graph.facebook.com/v16.0/${this.wabaPhoneId}/messages/`;
			const template = options.template.raw as WABAMessageTemplate;
			const componentVariables = this.getTemplateVariables({
				template,
				variables: options.templateVariables
			});
			const components = componentVariables.filter((variables) => variables !== undefined);
			process.log("Componentes do template processados.", components);

			const body = {
				messaging_product: "whatsapp",
				recipient_type: "individual",
				to: options.to,
				type: "template",
				template: {
					name: options.template.name,
					language: {
						code: options.template.language
					},
					components
				}
			};
			process.log("Enviando mensagem de template a Graph API...", {
				url: requestURL,
				body
			});

			const replacedText = template.components
				.map((component, index) => "text" in component
					? component.text?.replace(/\{\{([1-9]\d*)\}\}/g, (placeholder, position: string) =>
						componentVariables[index]?.parameters[Number(position) - 1]?.text ?? placeholder)
					: undefined)
				.join("\n");
			const response = await axios.post(requestURL, body, this.reqOptions);

			const now = new Date();
			const message: CreateMessageDto = {
				clientId: this.id,
				instance: this.instance,
				from: `me:${this._phone}`,
				to: options.to,
				body: replacedText,
				status: "PENDING",
				timestamp: now.getTime().toString(),
				sentAt: now,
				type: "template",
				wabaId: response.data.messages[0].id as string,
				chatId,
				contactId
			};
			process.log("Mensagem de template enviada com sucesso.");
			process.success(message);
			return message;
		} catch (error) {
			process.log("Falha ao enviar mensagem de template...");
			process.failed(error);
			throw error;
		}
	}

	private getTemplateVariables({ template, variables }: GetTemplateVariablesProps) {
		const templateComponents = template.components;
		const bodyValues = variables?.bodyValues;
		if (bodyValues !== undefined) {
			const body = templateComponents.find((component) => component.type === "BODY");
			const positions = new Set(Array.from(body?.text?.matchAll(/\{\{([1-9]\d*)\}\}/g) ?? [], (match) => Number(match[1])));
			if (!Array.isArray(bodyValues) || bodyValues.length !== positions.size || [...positions].some((position) => position > positions.size)
				|| Array.from(bodyValues).some((value) => typeof value !== "string" || !value.trim())) {
				throw new WabaTemplateBodyValuesError();
			}
		}

		return templateComponents.map((c) => {
			if (
				c.type === "HEADER" &&
				c.example &&
				Array.isArray(c.example.header_text) &&
				c.example.header_text[0] !== undefined
			) {
				const key = c.example.header_text[0];
				const parameter = (variables as unknown as Record<string, string>)[key] || "Undefined";

				return {
					type: "header",
					parameters: [{ type: "text", text: parameter }]
				};
			} else if (c.type === "BODY" && bodyValues !== undefined) {
				return bodyValues.length ? { type: "body", parameters: bodyValues.map((text) => ({ type: "text", text })) } : undefined;
			} else if (
				c.type === "BODY" &&
				c.example &&
				Array.isArray(c.example.body_text) &&
				c.example.body_text[0] !== undefined
			) {
				const parameters: string[] = [];

				for (let s of c.example.body_text[0]) {
					const parameter = (variables as unknown as Record<string, string>)[s] || "Undefined";
					parameters.push(parameter);
				}

				if (parameters.length > 0) {
					return {
						type: "body",
						parameters: parameters.map((p) => ({ type: "text", text: p }))
					};
				}
			}
			// Explicitly return undefined for code paths that do not match above
			return undefined;
		});
	}

	public async getTemplates(): Promise<WABATemplateMessage[]> {
		const requestURL = `https://graph.facebook.com/v16.0/${this.wabaAccountId}/message_templates?limit=999`;
		const response = await axios.get(requestURL, this.reqOptions);
		const templates = (response.data.data as WABAMessageTemplate[]).map(TemplateAdapter.fromWABATemplate);
		const bindings = await loadTemplateVariableSources(this.instance, this.wabaAccountId,
			templates.map(template => ({ id: template.raw.id, body: template.text })));
		return templates.map(template => {
			const variableSources = bindings.get(template.raw.id);
			return variableSources ? { ...template, variableSources } : template;
		});
	}

	public async getGroups(): Promise<WhatsappGroup[]> {
		return [];
	}
}

export default WABAWhatsappClient;
