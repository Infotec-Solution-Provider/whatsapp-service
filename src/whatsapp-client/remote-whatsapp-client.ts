import "dotenv/config";
import { businessChannelUrl, remoteControlBase } from "../utils/remote-control-host";
import { File, SocketEventType, SocketServerAdminRoom, SocketServerChatRoom } from "../sdk-local";
import { TemplateMessage } from "../adapters/template.adapter";
import CreateMessageDto from "../dtos/create-message.dto";
import messageQueueService from "../services/message-queue.service";
import messagesDistributionService from "../services/messages-distribution.service";
import messagesService from "../services/messages.service";
import prismaService from "../services/prisma.service";
import contactsService from "../services/contacts.service";
import type { ContactAvatarVariant } from "../services/contact-avatars/contact-avatar-types";
import internalChatsService from "../services/internal-chats.service";
import MessageDto, {
	MessageReactionEvent,
	MessageRevokedEvent,
	RemoteMessageJobResponse
} from "../types/remote-client.types";
import {
	EditMessageOptions,
	Mentions,
	SendFileType,
	SendMessageOptions,
	SendTemplateOptions,
	SendReactionOptions,
	SendReactionResult,
	WhatsappGroup
} from "../types/whatsapp-instance.types";
import ProcessingLogger from "../utils/processing-logger";
import WhatsappClient from "./whatsapp-client";
import socketService from "../services/socket.service";
import { Prisma, WppMessageStatus } from "@prisma/client";
import { Logger } from "@in.pulse-crm/utils";
import axios from "axios";
import parametersService from "../services/parameters.service";
import { buildRemoteSendFileOptions } from "../utils/remote-send-file-options";
import { shouldApplyRemoteStatus } from "../utils/remote-message-status";
import messageReactionsService from "../services/message-reactions.service";
import { MessageReactionError } from "../utils/message-reaction";

const LEGACY_INTERNAL_GROUP_WHATSAPP_SYNC_DEFAULT = process.env["ENABLE_INTERNAL_GROUP_WHATSAPP_SYNC"] !== "false";

function isGroupMessagePayload(payload: Prisma.JsonValue | undefined): boolean {
	if (payload == null || typeof payload !== "object" || Array.isArray(payload)) return false;
	const message = payload["message"];
	return message != null && typeof message === "object" && !Array.isArray(message) && message["isGroup"] === true;
}

interface BaseSendMessageOptions {
	to: string;
	quotedId?: string | null;
	mentions?: Mentions;
	isGroup?: boolean;
}

export interface SendFileOptions extends BaseSendMessageOptions {
	text: string;
	sendAsAudio?: boolean;
	sendAsDocument?: boolean;
	fileUrl?: string;
	fileName?: string;
	fileType?: SendFileType;
	file?: File;
}

export interface SendTextOptions extends BaseSendMessageOptions {
	text: string;
}

export type RemoteSendMessageOptions = SendTextOptions | SendFileOptions;

class RemoteWhatsappClient implements WhatsappClient {
	private readonly jobRequestTimeoutMs = Number(process.env["REMOTE_MESSAGE_JOB_REQUEST_TIMEOUT_MS"] || 10000);
	private readonly jobRequestMaxAttempts = Math.max(
		1,
		Number(process.env["REMOTE_MESSAGE_JOB_REQUEST_MAX_ATTEMPTS"] || 3)
	);

	private isRetryableJobRequestError(error: unknown): boolean {
		if (!axios.isAxiosError(error)) return false;
		if (["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EPIPE", "EAI_AGAIN"].includes(error.code || "")) {
			return true;
		}
		return !!error.response && [502, 503, 504].includes(error.response.status);
	}

	private async runIdempotentJobRequest<T>(request: () => Promise<T>): Promise<T> {
		let lastError: unknown;
		for (let attempt = 1; attempt <= this.jobRequestMaxAttempts; attempt += 1) {
			try {
				return await request();
			} catch (error) {
				lastError = error;
				if (!this.isRetryableJobRequestError(error) || attempt === this.jobRequestMaxAttempts) throw error;
				const backoffMs = 250 * 2 ** (attempt - 1) + Math.floor(Math.random() * 100);
				await new Promise((resolve) => setTimeout(resolve, backoffMs));
			}
		}
		throw lastError;
	}
	private resolveGroupId(message: MessageDto): string | null {
		if (message.groupId) {
			return message.groupId;
		}

		const candidates = [message.from, message.to];
		for (const candidate of candidates) {
			if (typeof candidate === "string" && candidate.endsWith("@g.us")) {
				return candidate.replace(/@g\.us$/, "");
			}
		}

		return null;
	}

	private readonly clientUrl: string;
	public readonly profilePictureHost: string | null;

	constructor(
		public readonly id: number,
		public readonly instance: string,
		public readonly name: string,
		public _phone: string,
		clientUrl: string
	) {
		this.clientUrl = businessChannelUrl(clientUrl, instance, id);
		this.profilePictureHost = remoteControlBase(clientUrl);
	}

	public async handleQr(qr: string) {
		const client = await prismaService.wppClient.findUnique({
			where: {
				id: this.id
			},
			include: {
				sectors: true
			}
		});

		if (client) {
			prismaService.wppClient.update({
				data: {
					phone: null
				},
				where: {
					id: this.id
				}
			});
			client.sectors.forEach((sector) => {
				const room: SocketServerAdminRoom = `${this.instance}:${sector.id}:admin`;

				socketService.emit(SocketEventType.WwebjsQr, room, {
					qr,
					phone: this.name
				});
			});
		}
	}

	get phone(): string {
		return this._phone;
	}

	public async handleAuthSuccess(phoneNumber: string) {
		const client = await prismaService.wppClient.update({
			data: {
				phone: phoneNumber
			},
			where: {
				id: this.id
			},
			select: {
				sectors: true
			}
		});

		this._phone = phoneNumber;

		if (client) {
			client.sectors.forEach((sector) => {
				const room: SocketServerAdminRoom = `${this.instance}:${sector.id}:admin`;

				socketService.emit(SocketEventType.WwebjsAuth, room, {
					phone: this.name,
					success: true
				});
			});
		}
	}

	public async handleMessageReceived(message: MessageDto): Promise<number | null> {
		const id = message.wwebjsIdStanza || message.wwebjsId;
		if (!id) throw new Error("Remote inbound message has no stable provider ID");
		const process = new ProcessingLogger(this.instance, "rc-message-receive", id, message);

		try {
			process.log("Handling message received");

			if (message.isGroup) {
				const groupId = this.resolveGroupId(message);
				if (!groupId) {
					process.log("Group message ignored: groupId is missing from payload.");
					process.success({ ignored: true, reason: "missing-group-id" });
					return null;
				}

				if (
					!(await parametersService.isInternalGroupWhatsappSyncEnabled(
						this.instance,
						LEGACY_INTERNAL_GROUP_WHATSAPP_SYNC_DEFAULT
					))
				) {
					process.log("Group message ignored: WhatsApp group synchronization is disabled.");
					process.success({ ignored: true, reason: "group-sync-disabled" });
					return null;
				}

				const { isGroup, authorName, contactName, sender, recipient, participant, ...cleanMessage } = message;
				const canonicalMessage = { ...cleanMessage, instance: this.instance, clientId: this.id };
				const findExistingGroupMessage = () =>
					prismaService.internalMessage.findFirst({
						where: {
							OR: [
								...(message.wwebjsIdStanza ? [{ wwebjsIdStanza: message.wwebjsIdStanza }] : []),
								...(message.wwebjsId ? [{ wwebjsId: message.wwebjsId }] : [])
							]
						}
					});
				let savedGroupMessage = await findExistingGroupMessage();
				if (!savedGroupMessage) {
					try {
						savedGroupMessage =
							(await internalChatsService.receiveMessage(
								this.instance,
								groupId,
								canonicalMessage,
								contactName || authorName || message.from
							)) || null;
					} catch (error) {
						if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002")
							throw error;
						savedGroupMessage = await findExistingGroupMessage();
						if (!savedGroupMessage) throw error;
					}
				}
				process.success({ groupId, synced: true });
				return savedGroupMessage?.id ?? null;
			} else {
				const identity = message.sender ?? null;
				const normalizedWhatsappId = identity?.lid
					? identity.lid.includes("@") ? identity.lid : `${identity.lid}@lid`
					: message.from;
				const normalizedPhone = identity?.phone || null;

				let resolvedContactId: number | null = null;
				if (!message.from.startsWith("me:")) {
					const contact = await contactsService.getOrCreateContact(
						this.instance,
						message.contactName || message.authorName || normalizedPhone || normalizedWhatsappId,
						normalizedPhone,
						normalizedWhatsappId
					);
					resolvedContactId = contact.id;
				}

				const { isGroup, groupId, authorName, contactName, sender, recipient, participant, ...cleanMessage } =
					message;
				const savedMsg = await messagesService.insertOrGetIncomingMessage({
					...cleanMessage,
					instance: this.instance,
					clientId: this.id,
					contactId: resolvedContactId
				}, true);

				// Enfileira a mensagem para processamento
				await messageQueueService.enqueue({
					instance: this.instance,
					clientId: this.id,
					messageId: savedMsg.id,
					contactPhone: normalizedWhatsappId,
					contactName: message.contactName,
					retryForever: true
				});

				process.log("Message enqueued successfully");
				process.success(savedMsg);
				return savedMsg.id;
			}
		} catch (err: any) {
			process.log(`Failed to handle message received: ${err?.message}`);
			process.failed(err);
			throw err;
		}
	}

	public async handleMessageEdited(message: MessageDto) {
		const targetMessageId = message.editedTargetMessageId;
		const process = new ProcessingLogger(
			this.instance,
			"rc-message-edit-receive",
			targetMessageId || message.wwebjsIdStanza || Date.now().toString(),
			message
		);

		if (!targetMessageId) {
			process.log("Message edit ignored: target message ID is missing from payload.");
			process.success({ ignored: true, reason: "missing-target-message-id" });
			return;
		}

		if (message.editContentAvailable === false) {
			process.log("Message edit observed without available content; original message was preserved.");
			process.success({ ignored: true, reason: "edit-content-unavailable", targetMessageId });
			return;
		}

		if (message.isGroup) {
			const groupId = this.resolveGroupId(message);
			if (!groupId) {
				process.log("Group message edit ignored: groupId is missing from payload.");
				process.success({ ignored: true, reason: "missing-group-id" });
				return;
			}

			if (
				!(await parametersService.isInternalGroupWhatsappSyncEnabled(
					this.instance,
					LEGACY_INTERNAL_GROUP_WHATSAPP_SYNC_DEFAULT
				))
			) {
				process.log("Group message edit ignored: WhatsApp group synchronization is disabled.");
				process.success({ ignored: true, reason: "group-sync-disabled" });
				return;
			}

			await internalChatsService.receiveMessageEdit(groupId, targetMessageId, message.body, {
				instance: this.instance, clientId: this.id, mentionEntities: message.mentionEntities,
			});
			process.success({ groupId, targetMessageId, synced: true });
			return;
		}

		await messagesDistributionService.processMessageEdit("wwebjs", targetMessageId, message.body, {
			instance: this.instance, clientId: this.id, mentionEntities: message.mentionEntities,
		});
		process.success({ targetMessageId, synced: true });
	}

	public async handleMessageReaction(event: MessageReactionEvent) {
		await messageReactionsService.receive(this, event, LEGACY_INTERNAL_GROUP_WHATSAPP_SYNC_DEFAULT);
	}

	public async sendReaction(options: SendReactionOptions): Promise<SendReactionResult> {
		try {
			const response = await axios.post<SendReactionResult>(`${this.clientUrl}/api/send-reaction`, options, { timeout: 30_000 });
			return response.data;
		} catch (error) {
			const status = axios.isAxiosError(error) ? error.response?.status : undefined;
			if (status && [400, 404, 409, 501, 503].includes(status)) {
				throw new MessageReactionError(
					status === 404 ? "Mensagem não localizada no provedor, ou versão remota sem suporte a reações." :
					status === 503 ? "Canal indisponível antes de enviar a reação." : "O provedor não permitiu reagir a esta mensagem.", status);
			}
			throw new MessageReactionError("Resultado da reação incerto; não repetir automaticamente.", 502, "REACTION_DELIVERY_UNKNOWN");
		}
	}

	public async handleMessageRevoked(event: MessageRevokedEvent) {
		if (event.isGroup) {
			if (
				!event.groupId ||
				!(await parametersService.isInternalGroupWhatsappSyncEnabled(
					this.instance,
					LEGACY_INTERNAL_GROUP_WHATSAPP_SYNC_DEFAULT
				))
			) {
				return;
			}
			await internalChatsService.receiveMessageRevoked(event.groupId, event.targetMessageId);
			return;
		}

		const currentMessage = await prismaService.wppMessage.findFirst({
			where: { OR: [{ wwebjsIdStanza: event.targetMessageId }, { wwebjsId: event.targetMessageId }] }
		});
		if (!currentMessage) {
			return;
		}

		const message = await messagesService.updateMessage(currentMessage.id, {
			body: "Mensagem apagada",
			status: "REVOKED" as WppMessageStatus,
			fileId: null,
			fileName: null,
			fileType: null,
			fileSize: null
		});
		if (!message.chatId) {
			return;
		}

		const room: SocketServerChatRoom = `${message.instance}:chat:${message.chatId}`;
		await socketService.emit(SocketEventType.WppMessageDelete, room, {
			messageId: message.id,
			contactId: message.contactId || 0
		});
	}

	public async handleMessageStatus(messageId: string, status: string): Promise<void> {
		try {
			const candidates = await prismaService.wppMessage.findMany({
				where: {
					wwebjsIdStanza: messageId, clientId: this.id, instance: this.instance
				},
				select: { id: true, status: true },
				take: 2
			});
			if (candidates.length > 1) throw new Error("REMOTE_RECEIPT_AMBIGUOUS_MESSAGE");
			const currentMessage = candidates[0];

			if (!currentMessage) {
				// The canonical event key selects at most one row. Inspect the JSON in memory
				// because the tenant SQL adapter only supports scalar query filters here.
				const groupEvent = await prismaService.remoteInboundEventInbox.findFirst({
					where: {
						clientId: this.id, eventType: "message-received", providerMessageId: messageId,
						status: "COMPLETED"
					},
					select: { payload: true }
				});
				if (isGroupMessagePayload(groupEvent?.payload)) return;

				const groupMessage = await prismaService.internalMessage.findFirst({
					where: {
						clientId: this.id, instance: this.instance,
						OR: [{ wwebjsIdStanza: messageId }, { wwebjsIdStanza: null, wwebjsId: messageId }]
					},
					select: { id: true }
				});
				// A participant receipt is not a status for the entire group.
				// The internal outbound queue already owns its send outcome.
				if (groupMessage) return;

				// The durable inbox retries after the outbound job links the provider ID.
				// No detached timer or successful completion before the update exists.
				throw new Error("REMOTE_RECEIPT_MESSAGE_NOT_FOUND");
			}

			if (!shouldApplyRemoteStatus(currentMessage.status, status)) {
				return;
			}

			const message = await messagesService.updateMessage(currentMessage.id, {
				status: status as WppMessageStatus
			});

			if (message.chatId === null) {
				return;
			}

			const chatRoom: SocketServerChatRoom = `${message.instance}:chat:${message.chatId}`;
			socketService.emit(SocketEventType.WppMessageStatus, chatRoom, {
				messageId: message.id,
				contactId: message.contactId!,
				status: status as WppMessageStatus
			});
		} catch (err) {
			throw err;
		}
	}

	public async getProfilePictureUrl(_phone: string): Promise<string | null> {
		return null;
	}

	public async readContactProfile(jid: string, account: string, signal: AbortSignal, variant: ContactAvatarVariant = "preview") {
		const secret = process.env["WWEBJS_PROFILE_PICTURE_INTERNAL_KEY"];
		if (!secret || Buffer.byteLength(secret) < 32 || !this.profilePictureHost) {
			return { status: "unavailable" } as const;
		}
		const path = `/channels/${encodeURIComponent(this.instance)}/${this.id}/api/profile-picture/${encodeURIComponent(jid)}`;
		try {
			const response = await axios.get<{ status: string; url?: unknown; variant?: unknown }>(this.profilePictureHost + path, {
				timeout: 5_000,
				signal,
				maxRedirects: 0,
				maxContentLength: 8_192,
				params: variant === "image" ? { variant } : undefined,
				headers: { Authorization: `Bearer ${secret}`, "X-WhatsApp-Account": account },
			});
			if (variant === "image" && response.data.variant !== "image") return { status: "unsupported" } as const;
			if (response.data.status === "available" && typeof response.data.url === "string") {
				return { status: "photo", url: response.data.url } as const;
			}
			if (response.data.status === "unavailable") return { status: "absent" } as const;
		} catch (error) {
			if (axios.isAxiosError(error) && error.response?.status === 501) return { status: "unsupported" } as const;
		}
		return { status: "unavailable" } as const;
	}

	public async isValidWhatsapp(phone: string): Promise<boolean> {
		Logger.debug(`Can't validate whatsapp number from Remote Whatsapp Client for phone ${phone}`);
		return false;
	}

	private buildRemoteMessageOptions(props: SendMessageOptions, isGroup: boolean): RemoteSendMessageOptions {
		return {
			text: props.text || "",
			to: props.to,
			quotedId: props.quotedId || null,
			isGroup,
			...(props.mentions ? { mentions: props.mentions } : {}),
			...("file" in props && props.file ? buildRemoteSendFileOptions(props) : {})
		};
	}

	public async sendMessage(props: SendMessageOptions, isGroup: boolean): Promise<CreateMessageDto> {
		const id = `send-msg-${Date.now()}`;
		const process = new ProcessingLogger(this.instance, "rc-send-message", id, props);

		try {
			process.log("Sending message via wwebjs-api");

			const options = this.buildRemoteMessageOptions(props, isGroup);

			console.log(`URL: ${this.clientUrl}/api/send-message`, options);
			const response = await axios.post<MessageDto>(`${this.clientUrl}/api/send-message`, options);

			if (!response.data) {
				throw new Error("No response from send-message endpoint");
			}

			const { isGroup: _ignore, groupId, authorName, ...messageData } = response.data;

			process.log("Message sent successfully from wwebjs-api");

			process.success(response.data);

			return messageData;
		} catch (err: any) {
			process.log(`Failed to send message: ${err?.message}`);
			process.failed(err);
			throw err;
		}
	}

	public async submitMessageJob(
		props: SendMessageOptions,
		isGroup: boolean,
		idempotencyKey: string
	): Promise<RemoteMessageJobResponse> {
		const options = this.buildRemoteMessageOptions(props, isGroup);
		return this.runIdempotentJobRequest(async () => {
			const response = await axios.post<RemoteMessageJobResponse>(
				`${this.clientUrl}/api/send-message/jobs`,
				{ ...options, isGroup },
				{
					headers: { "Idempotency-Key": idempotencyKey },
					timeout: this.jobRequestTimeoutMs
				}
			);
			return response.data;
		});
	}

	public async getMessageJob(jobId: string): Promise<RemoteMessageJobResponse> {
		return this.runIdempotentJobRequest(async () => {
			const response = await axios.get<RemoteMessageJobResponse>(
				`${this.clientUrl}/api/send-message/jobs/${encodeURIComponent(jobId)}`,
				{ timeout: this.jobRequestTimeoutMs }
			);
			return response.data;
		});
	}

	public async editMessage(props: EditMessageOptions): Promise<void> {
		const id = `edit-msg-${Date.now()}`;
		const process = new ProcessingLogger(this.instance, "rc-edit-message", id, props);

		try {
			process.log("Editing message via wwebjs-api");

			const response = await axios.post(`${this.clientUrl}/api/edit-message`, props);

			if (!response.data) {
				throw new Error("No response from edit-message endpoint");
			}

			process.log("Message edited successfully from wwebjs-api");
			process.success({ status: "success", endpoint: "/api/edit-message" });
		} catch (err: any) {
			process.log(`Failed to edit message: ${err?.message}`);
			process.failed(err);
			throw err;
		}
	}

	public async getGroups(): Promise<WhatsappGroup[]> {
		try {
			const response = await axios.get<WhatsappGroup[]>(`${this.clientUrl}/api/groups`);
			return response.data || [];
		} catch (err: any) {
			Logger.error(`RemoteWhatsappClient.getGroups failed: ${err?.message}`);
			return [];
		}
	}

	public async getTemplates(): Promise<TemplateMessage[]> {
		return [];
	}

	public async sendTemplate(
		props: SendTemplateOptions,
		chatId: number,
		contactId: number
	): Promise<CreateMessageDto> {
		Logger.debug("RemoteWhatsappClient.sendTemplate not implemented", { props, chatId, contactId });
		throw new Error("Method not implemented.");
	}

	public async forwardMessage(to: string, messageId: string, isGroup: boolean): Promise<void> {
		const process = new ProcessingLogger(this.instance, "rc-forward-message", messageId, {
			to,
			messageId,
			isGroup
		});

		try {
			process.log("Buscando mensagem original para encaminhamento");

			const originalMessage = await prismaService.wppMessage.findFirst({
				where: {
					OR: [
						{ wwebjsIdStanza: messageId },
						{ wwebjsId: messageId },
						{ wabaId: messageId },
						{ gupshupId: messageId }
					]
				}
			});

			if (!originalMessage) {
				throw new Error(`Mensagem não encontrada para forward: ${messageId}`);
			}

			try {
				process.log("Tentando encaminhamento nativo no wwebjs-api");
				await axios.post(`${this.clientUrl}/api/send-forwarded-message`, {
					to,
					sourceMessageId: messageId,
					isGroup
				});
				process.success("Mensagem encaminhada com marcador nativo");
				return;
			} catch (nativeForwardErr: any) {
				process.log(`Falha no encaminhamento nativo, aplicando fallback: ${nativeForwardErr?.message}`);
			}

			process.log("Mensagem original encontrada", {
				id: originalMessage.id,
				type: originalMessage.type,
				hasFile: !!originalMessage.fileId
			});

			const forwardedText = originalMessage.body?.trim()
				? `${originalMessage.body} (encaminhada)`
				: "(encaminhada)";

			const options: RemoteSendMessageOptions = {
				to,
				text: forwardedText,
				quotedId: null,
				isGroup
			};

			process.log("Enviando mensagem encaminhada para o endpoint remoto", options);
			await axios.post(`${this.clientUrl}/api/send-message`, options);
			process.success("Mensagem encaminhada com fallback de envio normal");
		} catch (err: any) {
			process.log(`Failed to forward message: ${err?.message}`);
			process.failed(err);
			throw err;
		}
	}
}

export default RemoteWhatsappClient;
