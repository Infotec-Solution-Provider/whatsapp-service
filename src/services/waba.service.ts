import type { WppClient, WppMessage } from "@prisma/client";
import WABAMessageParser from "../parsers/waba-message.parser";
import { Message, ReceiveMessageBody, WABAMessageStatusData } from "../types/whatsapp-api.types";
import ProcessingLogger from "../utils/processing-logger";
import chatsService from "./chats.service";
import messagesDistributionService from "./messages-distribution.service";
import messagesService from "./messages.service";
import prismaService from "./prisma.service";
import { sanitizeErrorMessage } from "@in.pulse-crm/utils";
import functionalHealthProbeRegistry from "./functional-health-probe-registry.service";
import { isFunctionalHealthStatus } from "../utils/functional-health-status";
import messageReactionsService from "./message-reactions.service";
import { splitWabaWebhook } from "../utils/waba-reaction";
import { WabaReactionReceiptsService } from "./waba-reaction-receipts.service";
import { resolveWabaInbound } from "../triage/waba-channel";
import { templateReplyHints, type ReplyHints } from "./meta-template-inbound";
import { AsyncKeyedSequencer } from "../utils/async-concurrency-limiter";
import { wabaContactName } from "../utils/incoming-contact-name";

interface ValidateEntryResultStatus {
	type: "status";
	data: WABAMessageStatusData;
	appId: string | undefined;
	phoneNumberId: string | undefined;
	accountId: string | undefined;
}

interface ValidateEntryResultMessage {
	type: "message";
	data: Message;
	appId: string | undefined;
	recipient: string;
	phoneNumberId: string | undefined;
	accountId: string | undefined;
	contactName: string | null;
}

interface ValidateEntryResultIgnored {
	type: "ignored";
	reason: string;
}

type ValidateEntryResult = ValidateEntryResultStatus | ValidateEntryResultMessage | ValidateEntryResultIgnored;

interface HandleWebhookEntryResult {
	ignored: boolean;
	reason?: string;
}

interface WebhookQueueLogOptions {
	queueId: string;
	shouldLogFailure: (error: unknown) => boolean;
}

class WABAService {
	private readonly inboundPeers = new AsyncKeyedSequencer();

	private async validateEntry(
		_instance: string,
		logger: ProcessingLogger,
		input: unknown
	): Promise<ValidateEntryResult> {
		logger.log("Validando webhook entry");

		if (typeof input !== "object" || input === null) {
			return { type: "ignored", reason: "Webhook WABA inválido: payload não é objeto" };
		}

		const body = input as ReceiveMessageBody;
		const entry = body.entry?.[0];
		const change = entry?.changes?.[0];
		const value = change?.value as unknown as
			| ReceiveMessageBody["entry"][number]["changes"][number]["value"]
			| undefined;

		if (!value) {
			return { type: "ignored", reason: "Webhook WABA ignorado: payload sem value" };
		}

		const recipient = value?.metadata?.display_phone_number;

		if (value.statuses && value.statuses[0]) {
			const statusData = value.statuses[0] as WABAMessageStatusData;
			logger.log("Identificado como status de mensagem: " + statusData.status);
			return { type: "status", data: statusData, appId: undefined,
				phoneNumberId: value.metadata?.phone_number_id, accountId: entry?.id };
		}

		if (value.messages && value.messages[0]) {
			const message = value.messages[0] as Message;
			logger.log("Identificado como mensagem do tipo " + message.type);
			return { type: "message", data: message, appId: undefined, recipient,
				phoneNumberId: value.metadata?.phone_number_id, accountId: entry?.id,
				contactName: wabaContactName(value.contacts, message.from) };
		}

		return { type: "ignored", reason: "Webhook WABA ignorado: sem mensagem/status processável" };
	}

	public async handleWebhookEntry(instance: string, input: unknown, logOptions?: WebhookQueueLogOptions): Promise<HandleWebhookEntryResult> {
		const items = splitWabaWebhook(input);
		if (items.length > 1) {
			let allIgnored = true;
			for (const item of items) {
				const result = await this.handleWebhookEntry(instance, item, logOptions);
				allIgnored = allIgnored && result.ignored;
			}
			return { ignored: allIgnored };
		}
		const value = (input as ReceiveMessageBody | null)?.entry?.[0]?.changes?.[0]?.value;
		const from = value?.messages?.[0]?.from;
		if (typeof from !== "string") return this.handleSingleWebhookEntry(instance, input, logOptions);
		const key = JSON.stringify([instance, value?.metadata?.phone_number_id ?? null, from]);
		return this.inboundPeers.run(key, () => this.handleSingleWebhookEntry(instance, input, logOptions));
	}

	private async handleSingleWebhookEntry(instance: string, input: unknown, logOptions?: WebhookQueueLogOptions): Promise<HandleWebhookEntryResult> {
		const inbound = (input as ReceiveMessageBody | null)?.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
		// Response tokens and submitted form values must stay out of the processing log.
		const privateReply = inbound?.type === "button" || (inbound?.type === "interactive" && inbound.interactive?.type === "nfm_reply");
		const summary = privateReply ? { messageId: inbound.id, type: inbound.type } : null;
		const logger = new ProcessingLogger(instance, "waba-webhook-entry", logOptions?.queueId ?? Date.now().toString(), summary ?? input);

		try {
			logger.log("Iniciando processamento do webhook WABA");
			const validated = await this.validateEntry(instance, logger, input);
			logger.log("Webhook validado", summary ?? validated);

			if (validated.type === "ignored") {
				logger.log("Webhook WABA ignorado", { reason: validated.reason });
				logger.success("Webhook WABA finalizado como ignored");
				return { ignored: true, reason: validated.reason };
			}

			if (validated.type === "message" && validated.data.type === "reaction") {
				if (!validated.phoneNumberId || !validated.accountId) throw new Error("WABA_REACTION_CHANNEL_REQUIRED");
				const channels = await prismaService.wppClient.findMany({ where: { instance, type: "WABA", isActive: true,
					WABAPhoneId: validated.phoneNumberId, WABAAccountId: validated.accountId }, take: 2 });
				if (channels.length !== 1) throw new Error("WABA_REACTION_CHANNEL_MISMATCH");
				await messageReactionsService.receiveWaba(channels[0]!, validated.data);
				logger.success("Reação WABA processada sem inserir mensagem");
				return { ignored: false };
			}
			if (validated.type === "status") {
				const markedReaction = typeof validated.data.biz_opaque_callback_data === "string" && validated.data.biz_opaque_callback_data.startsWith("inpulse:reaction:");
				if (markedReaction && (!validated.phoneNumberId || !validated.accountId)) throw new Error("WABA_REACTION_CHANNEL_REQUIRED");
				if (validated.phoneNumberId && validated.accountId) {
					const reactionStatus = await prismaService.$transaction(tx => new WabaReactionReceiptsService(tx).applyStatus(instance, validated.data,
						{ wabaAccountId: validated.accountId!, phoneNumberId: validated.phoneNumberId! }));
					if (reactionStatus) {
						if (reactionStatus.reactionChanged) {
							try { await messageReactionsService.refreshWabaTarget(instance, reactionStatus.clientId, reactionStatus.targetMessageId); }
							catch (error) { logger.log("Reação persistida; notificação socket pendente", { error: sanitizeErrorMessage(error) }); }
						}
						return { ignored: true, reason: "Recibo técnico de reação WABA processado" };
					}
				}
				if (markedReaction) throw new Error("WABA_REACTION_RECEIPT_NOT_FOUND");
			}

			// Encontrar client WABA pela instance
			let client = await prismaService.wppClient.findFirstOrThrow({
				where: {
					instance,
					type: "WABA"
				}
			});
			let replyHints: ReplyHints | null = null;
			if (validated.type === "message") {
				const hints = templateReplyHints(validated.data);
				const resolved = await resolveWabaInbound(client, validated.phoneNumberId, validated.accountId, !!hints || privateReply);
				client = resolved.client;
				replyHints = resolved.verified ? hints : null;
			}
			logger.log("Client WABA encontrado. id: " + client.id);

			switch (validated.type) {
				case "message":
					logger.processName += "/message";
					logger.log("Processando mensagem WABA");
					if (validated.data.type === "text") {
						const probe = await functionalHealthProbeRegistry.handleOfficialInbound({
							clientId: client.id,
							instance,
							from: validated.data.from,
							body: validated.data.text.body
						});
						if (probe.handled) {
							logger.log("Mensagem de health-check WABA interceptada", { reason: probe.reason });
							logger.success("Webhook WABA finalizado como ignored");
							return {
								ignored: true,
								reason: probe.reason || "Webhook WABA de health-check ignorado"
							};
						}
					}
					const existingMessage = validated.data.id
						? await prismaService.wppMessage.findFirst({ where: { wabaId: validated.data.id } })
						: null;
					if (existingMessage && (existingMessage.instance !== instance || existingMessage.clientId !== client.id ||
						existingMessage.from !== validated.data.from)) throw new Error("WABA_MESSAGE_IDENTITY_MISMATCH");

					// Some legacy webhooks use the default WABA client. The new rule requires the provider's actual asset.
					const allowChatReassignment = !!validated.phoneNumberId && client.isActive &&
						client.WABAPhoneId === validated.phoneNumberId &&
						(!client.WABAAccountId || client.WABAAccountId === validated.accountId);
					const templateRecovery = existingMessage?.chatId === null && replyHints
						? await messagesDistributionService.recoverTemplateInbound(instance, client.id, existingMessage, replyHints)
						: null;
					if (templateRecovery === "already-recorded") {
						logger.success("Resposta de template já registrada.");
						return { ignored: true, reason: "Webhook WABA ignorado: resposta de template duplicada" };
					}
					let recovered: WppMessage | false | null = templateRecovery;
					if (!recovered && existingMessage?.chatId === null && !privateReply) {
						recovered = await messagesDistributionService.recoverTriageInbound(instance, client.id, existingMessage);
					}
					if (!recovered && existingMessage?.chatId === null && allowChatReassignment && !privateReply) {
						recovered = await messagesDistributionService.recoverChatReassignmentInbound(instance, client.id, existingMessage);
					}
					if (existingMessage && !recovered) {
						logger.log("Mensagem WABA já existe no banco de dados, ignorando processamento", {
							messageId: existingMessage.id,
							wabaId: existingMessage.wabaId
						});
						logger.success("Webhook WABA finalizado como ignored");
						return { ignored: true, reason: "Webhook WABA ignorado: mensagem duplicada" };
					}

					const processed = recovered || await messagesDistributionService.processMessage(instance, client.id,
						await messagesService.insertMessage(await WABAMessageParser.parse(
							client.id, validated.recipient, instance, validated.data, logger
						)), validated.contactName ?? undefined, false, { allowChatReassignment, replyHints, privateReply });

					if (processed.contactId) {
						logger.log("Verificando necessidade de atualizar expiration da conversa");
						const isUpdated = await this.checkAndUpdateContactConversationExpiration(
							logger,
							processed.contactId,
							+processed.timestamp
						);

						if (isUpdated) {
							logger.log("Expiration da conversa atualizada com sucesso!");
						} else {
							logger.log("Nenhuma atualização na expiration da conversa.");
						}
					}

					logger.log("Mensagem WABA processada com sucesso");
					break;
				case "status":
					logger.processName += "/status";
					logger.log("Processando status WABA");
					if (isFunctionalHealthStatus(client.id, validated.data.biz_opaque_callback_data)) {
						const reason = "Webhook WABA de status de health-check ignorado";
						logger.log(reason, { messageId: validated.data.id, status: validated.data.status, errors: validated.data.errors });
						logger.success(reason);
						return { ignored: true, reason };
					}
					const status = WABAMessageParser.parseStatus(validated.data);
					await messagesDistributionService.processMessageStatus("waba", validated.data.id, status, {
						statusTimestamp: validated.data.timestamp,
						throwIfNotFound: true
					});

					if (validated.data.errors && validated.data.errors[0]) {
						const error = validated.data.errors[0];
						await this.processFailedStatus({ logger, statusData: validated.data, error, client });
					}

					if (validated.data.conversation && validated.data.conversation.expiration_timestamp) {
						await this.processConversationState({
							logger,
							statusData: validated.data,
							client
						});
					}
					logger.log("Status WABA processado");
					break;
				default:
					logger.processName += "/unknown";
					logger.failed("Tipo de entrada desconhecido");
			}

			logger.success("Webhook WABA processado com sucesso");
			return { ignored: false };
		} catch (err: any) {
			if (!logOptions || logOptions.shouldLogFailure(err)) logger.failed(err);
			throw err;
		}
	}

	// private async downloadAndStoreFile(instance: string, url: string, mime: string, filename?: string) {
	//   // Implementação futura
	// }

	private async processFailedStatus({
		logger,
		statusData,
		error,
		client
	}: {
		logger: ProcessingLogger;
		statusData: WABAMessageStatusData;
		error: { code: number; title: string; message: string; error_data?: { details: string } };
		client: WppClient;
	}) {
		try {
			logger.log("Processando status de falha WABA", { messageId: statusData.id });
			const message = await prismaService.wppMessage.findFirst({
				where: { OR: [{ wabaId: statusData.id }, { gupshupId: statusData.id }] },
				include: { WppContact: true }
			});
			if (!message || !message.WppContact) {
				logger.log("Mensagem ou contato não encontrado para processar falha");
				return;
			}
			const contact = message.WppContact;
			const chat = await chatsService.getChatForContact(client.id, contact);
			const systemMessage = `Ocorreu um erro ao enviar a mensagem para o número do WhatsApp.\nCódigo do erro: ${error.code}.\nDescrição: ${error.message}.`;
			await messagesDistributionService.addThirdpartyMessage(
				client.instance,
				systemMessage,
				"META",
				true,
				contact,
				chat,
				message.id
			);
		} catch (err) {
			logger.log("Erro ao processar status de falha WABA", {
				error: sanitizeErrorMessage(err)
			});
		}
	}

	private async processConversationState({
		logger,
		statusData
	}: {
		logger: ProcessingLogger;
		statusData: WABAMessageStatusData;
		client: WppClient;
	}) {
		try {
			if (!statusData.conversation?.expiration_timestamp) return;
			logger.log("Atualizando expiration da conversa", {
				expiration: statusData.conversation.expiration_timestamp
			});

			const message = await prismaService.wppMessage.findFirst({
				where: { wabaId: statusData.id },
				include: { WppContact: true }
			});
			if (!message?.WppContact) return;

			const contact = message.WppContact;
			const currentExpiration = contact.conversationExpiration ? Number(contact.conversationExpiration) : null;
			const newExpiration = Number(statusData.conversation.expiration_timestamp) * 1000;

			if (Number.isNaN(newExpiration)) {
				logger.log("Expiration inválida recebida, ignorando atualização.");
				return;
			}

			if (currentExpiration && currentExpiration >= newExpiration) {
				logger.log("Contato já possui janela de conversa maior ou igual, nenhuma atualização aplicada.", {
					currentExpiration,
					newExpiration
				});
				return;
			}

			await prismaService.wppContact.update({
				where: { id: contact.id },
				data: { conversationExpiration: newExpiration.toString() }
			});
		} catch (err) {
			logger.log("Erro ao processar estado de conversa WABA", {
				error: sanitizeErrorMessage(err)
			});
		}
	}

	private async checkAndUpdateContactConversationExpiration(
		process: ProcessingLogger,
		contactId: number,
		messageTimestamp: number
	) {
		process.log("Verificando necessidade de atualizar expiration da conversa");
		let isUpdated = false;

		const contact = await prismaService.wppContact.findUnique({
			where: { id: contactId }
		});
		if (!contact) {
			process.log("Contato não encontrado ao verificar expiration da conversa");
			return;
		}
		process.log("Contato encontrado", contact);
		const curExpirationTime = contact.conversationExpiration ? Number(contact.conversationExpiration) : null;
		const isContactWindowExpired = !curExpirationTime || Date.now() > curExpirationTime;
		const isMessageWithinWindow = curExpirationTime ? messageTimestamp < curExpirationTime : false;

		process.log("Verificando janelas de tempo", {
			isContactWindowExpired,
			isMessageWithinWindow,
			expiration: curExpirationTime,
			messageTimestamp
		});

		if (isContactWindowExpired && !isMessageWithinWindow) {
			process.log("Atualizando expiration da conversa");
			const currMessageDate = new Date(messageTimestamp);
			const updatedExpiration = new Date(currMessageDate.getTime() + 24 * 60 * 60 * 1000).getTime().toString();

			await prismaService.wppContact.update({
				where: { id: contactId },
				data: { conversationExpiration: updatedExpiration }
			});
			process.log("Expiration da conversa atualizada", { contactId, updatedExpiration });
			isUpdated = true;
		}
		process.log("Verificação de atualização da expiration da conversa concluída", { isUpdated });
		return isUpdated;
	}
}

export default new WABAService();
