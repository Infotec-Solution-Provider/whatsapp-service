import { Logger } from "@in.pulse-crm/utils";
import axios from "axios";
import FormData from "form-data";
import type { TemplateMedia } from "../services/meta-flow-form";
import type { TemplateMessage, WABATemplateMessage } from "../adapters/template.adapter";
import CreateMessageDto from "../dtos/create-message.dto";
import filesService from "../services/files.service";
import { resolveWabaSelection, selectableWabaTemplates, type TemplateSelection } from "../services/meta-template-selection.service";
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
import { templateButtonComponents, templateCarouselComponents } from "../utils/waba-template-buttons";
import { BadRequestError } from "@rgranatodutra/http-errors";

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
		chatId: number | null,
		contactId: number
	): Promise<CreateMessageDto> {
		const process = new ProcessingLogger(this.instance, "waba-send-template-message", generateUID(), {
			templateId: options.template.raw?.id,
			chatId,
			contactId
		});

		try {
			process.log("Iniciando envio de mensagem de template...");
			const requestURL = `https://graph.facebook.com/v26.0/${this.wabaPhoneId}/messages/`;
			const template = options.template.raw as WABAMessageTemplate;
			const componentVariables = this.getTemplateVariables({
				template,
				variables: options.templateVariables
			});
			const components = [
				...componentVariables.filter((variables) => variables !== undefined),
				...templateButtonComponents(template, options.templateVariables?.urlValues, options.quickReplies ?? {}, options.flowToken),
				...templateCarouselComponents(template, options.templateVariables?.cards, options.cardPayloads ?? {})
			];
			process.log("Componentes do template processados.", { count: components.length });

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
			process.log("Enviando mensagem de template à Meta.");

			const replacedText = template.components
				.map((component, index) => "text" in component
					? component.text?.replace(/\{\{([1-9]\d*)\}\}/g, (placeholder, position: string) =>
						componentVariables[index]?.parameters[Number(position) - 1]?.text ?? placeholder)
					: undefined)
				.join("\n");
			// Template sends cannot be retried on a timeout or an incomplete acceptance receipt.
			const { id } = await sendWabaRequest(async () => (await axios.post(requestURL, body, {
				...this.reqOptions, timeout: 30_000, maxRedirects: 0,
			})).data);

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
				wabaId: id,
				chatId,
				contactId
			};
			process.log("Mensagem de template enviada com sucesso.");
			process.success({ id });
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
		const legacyValue = (key: string) => {
			const value = variables && Object.hasOwn(variables, key) ? variables[key as keyof TemplateVariables] : undefined;
			if (typeof value !== "string" || !value.trim()) throw new WabaTemplateBodyValuesError();
			return value;
		};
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
				const parameter = legacyValue(key);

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
				const parameters = c.example.body_text[0].map(legacyValue);

				if (parameters.length > 0) {
					return {
						type: "body",
						parameters: parameters.map((p) => ({ type: "text", text: p }))
					};
				}
			} else if (c.type === "BODY" && /\{\{[1-9]\d*\}\}/.test(c.text)) {
				throw new WabaTemplateBodyValuesError();
			}
			// Explicitly return undefined for code paths that do not match above
			return undefined;
		});
	}

	public async resolveManualTemplate(requested: TemplateMessage): Promise<WABATemplateMessage> {
		const templates = await selectableWabaTemplates(this.instance, this.wabaAccountId, this.wabaToken, "manual", requested.name);
		return resolveWabaSelection(templates, requested);
	}

	public async validateTemplate(template: WABAMessageTemplate, variables: TemplateVariables) {
		this.getTemplateVariables({ template, variables });
		templateButtonComponents(template, variables?.urlValues);
		const [carousel] = templateCarouselComponents(template, variables?.cards);
		if (!carousel) return;
		const cards = template.components.find(component => component.type === "CAROUSEL")!.cards;
		const verified = new Map<string, Promise<string>>();
		await Promise.all(cards.map(async (card, index) => {
			const header = card.components.find(component => component.type === "HEADER")!;
			const mediaId = variables.cards![index]!.mediaId;
			if (!verified.has(mediaId)) {
				verified.set(mediaId, this.mediaTypeForChannel(mediaId));
			}
			const mime = await verified.get(mediaId)!;
			if (!mime.startsWith(header.format.toLowerCase() + "/")) {
				throw new BadRequestError(`Mídia do cartão ${index + 1} indisponível, expirada ou incompatível com este número.`);
			}
		}));
	}

	/** The approval sample handle is not a WhatsApp media ID. Upload to this phone explicitly. */
	public async uploadTemplateMedia(media: TemplateMedia, channel: { WABAPhoneId: string | null; WABAAccountId: string | null }) {
		if (!/^\d+$/.test(this.wabaPhoneId) || !/^\d+$/.test(this.wabaAccountId) ||
			channel.WABAPhoneId !== this.wabaPhoneId || channel.WABAAccountId !== this.wabaAccountId) {
			throw new BadRequestError("O canal oficial mudou. Reabra a seleção de templates.");
		}
		const form = new FormData();
		form.append("messaging_product", "whatsapp");
		form.append("type", media.contentType);
		form.append("file", media.bytes, { filename: `cartao.${media.contentType.split("/")[1]}`, contentType: media.contentType });
		try {
			const { data } = await axios.post(`https://graph.facebook.com/v26.0/${this.wabaPhoneId}/media`, form, {
				headers: { ...this.reqOptions.headers, ...form.getHeaders() }, maxRedirects: 0, timeout: 30_000,
			});
			if (typeof data?.id === "string" && /^[1-9]\d{0,31}$/.test(data.id)) return data.id as string;
		} catch {
			// Transport errors can contain the access token or file. Do not log or return them.
		}
		throw new BadRequestError("A Meta não confirmou a mídia para este número. Confira o arquivo e o canal.");
	}

	private async mediaTypeForChannel(mediaId: string) {
		try {
			const { data } = await axios.get(`https://graph.facebook.com/v26.0/${mediaId}`, {
				...this.reqOptions, params: { phone_number_id: this.wabaPhoneId }, timeout: 12_000, maxRedirects: 0,
			});
			return data?.id === mediaId && typeof data.mime_type === "string" ? String(data.mime_type) : "";
		} catch {
			return "";
		}
	}

	public async getTemplates(purpose: TemplateSelection = "manual"): Promise<WABATemplateMessage[]> {
		const templates = await selectableWabaTemplates(this.instance, this.wabaAccountId, this.wabaToken, purpose);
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
