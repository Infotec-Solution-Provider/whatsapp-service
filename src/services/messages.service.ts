import { walletHistoryFilter } from "./wallet-membership";
import walletsService from "./wallets.service";
import { assertChatReportSize, buildChatReportQuery } from "./chat-report-export";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { SessionData, SocketEventType, SocketServerChatRoom } from "../sdk-local";
import { Prisma, WppMessage } from "@prisma/client";
import { NotFoundError, UnauthorizedError } from "@rgranatodutra/http-errors";
import CreateMessageDto from "../dtos/create-message.dto";
import prismaService from "./prisma.service";
import socketService from "./socket.service";
import { Mentions } from "../types/whatsapp-instance.types";
import whatsappService from "./whatsapp.service";
import ProcessingLogger from "../utils/processing-logger";
import instancesService from "./instances.service";
import localSyncService from "./local-sync.service";
import { safeEncode } from "../utils/safe-encode";
import { withPublicMessageDirection } from "../utils/public-message-direction";
import { messageMentionPatch, operatorMentionEntities } from "../utils/message-mention-persistence";
import messageMentionsService from "./message-mentions.service";
import chatUserPreferencesService from "./chat-user-preferences.service";
import publicReportFieldsService from "./public-report-fields.service";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { lockActiveContactRow } from "./contact-identity-lock";

interface FetchMessagesFilter {
	minDate?: string;
	maxDate?: string;
	userId?: number | null;
	chatId?: number | null;
	contactId?: number | null;
}

export interface PublicMessageExportFilters {
	sentFrom: Date;
	sentTo: Date;
	limit: number;
	afterId?: number;
}

interface EditMessageOptions {
	messageId: number;
	text: string;
	mentions?: Mentions;
}

const PERSISTABLE_WPP_MESSAGE_FIELDS = new Set([
	"instance",
	"wwebjsId",
	"wwebjsIdStanza",
	"wabaId",
	"gupshupId",
	"gupshupRequestId",
	"from",
	"to",
	"type",
	"quotedId",
	"chatId",
	"contactId",
	"isForwarded",
	"isEdited",
	"body",
	"timestamp",
	"statusTimestamp",
	"sentAt",
	"status",
	"fileId",
	"fileName",
	"fileType",
	"fileSize",
	"userId",
	"agentId",
	"billingCategory",
	"clientId"
]);

class MessagesService {
	private getPersistableMessageFields(data: Record<string, unknown>): Partial<WppMessage> {
		const persistableData: Partial<WppMessage> = {};

		for (const [key, value] of Object.entries(data)) {
			if (PERSISTABLE_WPP_MESSAGE_FIELDS.has(key)) {
				(persistableData as Record<string, unknown>)[key] = value;
			}
		}

		return persistableData;
	}

	private async resolveIncomingQuotedId(instance: string, quotedId: unknown) {
		if (quotedId == null) {
			return null;
		}

		if (typeof quotedId === "number" && Number.isInteger(quotedId)) {
			return quotedId;
		}

		if (typeof quotedId !== "string") {
			return null;
		}

		const normalizedQuotedId = quotedId.trim();

		if (!normalizedQuotedId) {
			return null;
		}

		const quotedMessage = await prismaService.wppMessage.findFirst({
			where: {
				instance,
				OR: [
					{ wwebjsIdStanza: normalizedQuotedId },
					{ wwebjsId: normalizedQuotedId },
					{ wabaId: normalizedQuotedId },
					{ gupshupId: normalizedQuotedId }
				]
			},
			select: {
				id: true
			}
		});

		if (quotedMessage) {
			return quotedMessage.id;
		}

		if (!/^\d+$/.test(normalizedQuotedId)) {
			return null;
		}

		const quotedMessageById = await prismaService.wppMessage.findFirst({
			where: {
				instance,
				id: Number(normalizedQuotedId)
			},
			select: {
				id: true
			}
		});

		return quotedMessageById?.id ?? null;
	}

	public async insertMessage(data: CreateMessageDto, requireActiveContact = false) {
		delete (data as any)["isGroup"];
		delete (data as any)["authorName"];
		delete (data as any)["groupId"];

		const { clientId, contactId, chatId, quotedId, ...rest } = this.getPersistableMessageFields(
			data as unknown as Record<string, unknown>
		);
		const createData: any = { ...rest, ...messageMentionPatch(data) };
		createData.quotedId = await this.resolveIncomingQuotedId(data.instance, quotedId);

		if (typeof contactId === "number" && contactId > 0) {
			createData.WppContact = { connect: { id: contactId } };
		}
		if (typeof chatId === "number" && chatId > 0) {
			createData.WppChat = { connect: { id: chatId } };
		}
		if (typeof clientId === "number" && clientId > 0) {
			createData.client = { connect: { id: clientId } };
		}
		const message = requireActiveContact && typeof contactId === "number" && contactId > 0
			? await withDatabaseTenant(data.instance, () => prismaService.$transaction(async tx => {
				await lockActiveContactRow(tx, data.instance, contactId);
				return tx.wppMessage.create({ data: createData });
			}))
			: await prismaService.wppMessage.create({ data: createData });
		await this.syncMessageToLocal(message);
		return message;
	}

	/**
	 * Persists a remote inbound message exactly once by its provider ID. The
	 * inbox worker may safely call this again after a crash between message
	 * persistence and downstream queue creation.
	 */
	public async insertOrGetIncomingMessage(data: CreateMessageDto, requireActiveContact = false) {
		const stableIds = [data.wwebjsIdStanza, data.wwebjsId].filter(
			(value): value is string => typeof value === "string" && value.trim().length > 0
		);
		if (stableIds.length === 0) {
			throw new Error("Remote inbound message has no stable provider ID");
		}

		const existing = await prismaService.wppMessage.findFirst({
			where: {
				OR: [
					...(data.wwebjsIdStanza ? [{ wwebjsIdStanza: data.wwebjsIdStanza }] : []),
					...(data.wwebjsId ? [{ wwebjsId: data.wwebjsId }] : [])
				]
			}
		});
		if (existing) {
			await this.syncMessageToLocal(existing, true);
			return existing;
		}

		try {
			const inserted = await this.insertMessage({ ...data }, requireActiveContact);
			await this.syncMessageToLocal(inserted, true);
			return inserted;
		} catch (error) {
			if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
			const racedMessage = await prismaService.wppMessage.findFirst({
				where: {
					OR: [
						...(data.wwebjsIdStanza ? [{ wwebjsIdStanza: data.wwebjsIdStanza }] : []),
						...(data.wwebjsId ? [{ wwebjsId: data.wwebjsId }] : [])
					]
				}
			});
			if (!racedMessage) throw error;
			await this.syncMessageToLocal(racedMessage, true);
			return racedMessage;
		}
	}

	public async updateMessage(
		id: number,
		data: Partial<WppMessage> & { mentionEntities?: unknown },
		strictLocalSync = false,
		contactBinding?: { instance: string; chatId: number; contactId: number | null },
	) {
		const { contactId, chatId, clientId, ...rest } = this.getPersistableMessageFields(
			data as Record<string, unknown>
		) as Partial<WppMessage>;
		const previous =
			data.body !== undefined && data.mentionEntities === undefined && data.mentionMetadata === undefined
				? await prismaService.wppMessage.findUnique({ where: { id }, select: { body: true } })
				: undefined;
		const updateData: any = { ...rest, ...messageMentionPatch(data, previous ?? undefined) };

		if (typeof contactId === "number" && contactId > 0) {
			updateData.WppContact = { connect: { id: contactId } };
		}

		if (typeof chatId === "number" && chatId > 0) {
			updateData.WppChat = { connect: { id: chatId } };
		}

		if (typeof clientId === "number" && clientId > 0) {
			updateData.client = { connect: { id: clientId } };
		}

		const args = {
			where: { id },
			data: updateData,
			include: { WppChat: true } as const
		};
		const message = contactBinding?.contactId
			? await withDatabaseTenant(contactBinding.instance, () => prismaService.$transaction(async tx => {
				await lockActiveContactRow(tx, contactBinding.instance, contactBinding.contactId!);
				const chat = await tx.wppChat.findFirst({
					where: { id: contactBinding.chatId, instance: contactBinding.instance, contactId: contactBinding.contactId },
					select: { id: true },
				});
				if (!chat) throw new Error("CONTACT_IDENTITY_CHANGED");
				return tx.wppMessage.update({ ...args, where: { id, instance: contactBinding.instance } });
			}, { isolationLevel: "ReadCommitted" }))
			: await prismaService.wppMessage.update(args);

		await this.syncMessageToLocal(message, strictLocalSync);
		return message;
	}

	public async markContactMessagesAsRead(instance: string, contactId: number, userId?: number) {
		const memberIds = userId ? (await walletsService.effectiveWallets(instance, userId)).map(row => row.id) : [];
		const history = userId ? walletHistoryFilter(userId, memberIds) : {};
		const allowedChats = userId ? { OR: [{ walletId: null }, { userId }, { walletId: { in: memberIds } }] } : {};
		await prismaService.wppMessage.updateMany({
			where: {
				instance, AND: [history],
				OR: [
					{
						to: {
							startsWith: "me:"
						}
					},
					{
						to: "system"
					}
				],
				contactId
			},
			data: {
				status: "READ"
			}
		});

		const chat = await prismaService.wppChat.findFirst({
			where: {
				instance,
				contactId,
				...allowedChats,
				isFinished: false
			}
		});

		if (chat && userId) await chatUserPreferencesService.markRead({ instance, userId }, "wpp", chat.id);

		if (chat) {
			const room: SocketServerChatRoom = `${instance}:chat:${chat.id}`;
			socketService.emit(SocketEventType.WppContactMessagesRead, room, { contactId, ...(userId !== undefined ? { userId } : {}) });
		}

		if (tenantSqlEnabled()) return;
		const localRead = async () => {
			const denied = userId ? await prismaService.wppChat.findMany({
				where: { instance, contactId, walletId: { not: null, notIn: memberIds }, OR: [{ userId: null }, { userId: { not: userId } }] }, select: { id: true }
			}) : [];
			const skip = denied.length ? " AND (chat_id IS NULL OR chat_id NOT IN (" + denied.map(() => "?").join(",") + "))" : "";
			return instancesService.executeQuery(instance,
				"UPDATE wpp_messages SET status = 'READ' WHERE contact_id = ? AND (`to` LIKE 'me:%' OR `to` = 'system')" + skip,
				[contactId, ...denied.map(row => row.id)]);
		};
		try {
			await localRead();
		} catch (err: any) {
			const errMsg = String(err?.message || "");
			if (errMsg.includes("wpp_messages") && errMsg.includes("doesn't exist")) {
				try {
					await localSyncService.ensureLocalTables(instance);
					await localRead();
					return;
				} catch (retryErr) {
					console.error(
						"[markContactMessagesAsRead] Erro ao sincronizar mensagens locais após criar tabelas:",
						retryErr
					);
					return;
				}
			}

			console.error("[markContactMessagesAsRead] Erro ao sincronizar mensagens locais:", err);
		}
	}

	public async getMessageById(session: SessionData, id: number) {
		const message = await prismaService.wppMessage.findUnique({
			where: { id }
		});

		if (!message) {
			throw new NotFoundError("Message not found!");
		}

		if (message.instance !== session.instance) {
			throw new UnauthorizedError("This message does not belong to your instance!");
		}

		if (message.chatId) {
			const chat = await prismaService.wppChat.findFirst({ where: { instance: session.instance, id: message.chatId }, select: { userId: true, walletId: true } });
			if (chat) await walletsService.assertChatMember(session, chat);
		}
		return message;
	}

	public async fetchMessages(session: SessionData, filters: FetchMessagesFilter) {
		const history = walletHistoryFilter(session.userId, (await walletsService.getUserWallets(session)).map(w => w.id));
		const minDate = new Date(filters.minDate || "2000-01-01");
		minDate.setHours(0, 0, 0, 0);

		const maxDate = new Date(filters.maxDate || "2099-12-31");
		maxDate.setHours(23, 59, 59, 999);

		if (filters.userId) {
			const chats = await prismaService.wppChat.findMany({
				where: {
					instance: session.instance,
					userId: filters.userId
				}
			});

			const contactIds: number[] = [];
			chats.forEach((chat) => {
				if (chat.contactId) {
					contactIds.push(chat.contactId);
				}
			});

			const messages = await prismaService.wppMessage.findMany({
				where: {
					...history,
					instance: session.instance,
					sentAt: {
						gte: minDate,
						lte: maxDate
					},
					contactId: {
						in: contactIds
					}
				},
				include: {
					WppContact: true
				}
			});

			return messages;
		}
		if (filters.chatId) {
			const messages = await prismaService.wppMessage.findMany({
				where: {
					...history,
					instance: session.instance,
					chatId: filters.chatId
				},
				include: {
					WppContact: true
				}
			});

			return messages;
		}
		if (filters.contactId) {
			const messages = await prismaService.wppMessage.findMany({
				where: {
					...history,
					instance: session.instance,
					contactId: filters.contactId
				},
				include: {
					WppContact: true
				}
			});

			return messages;
		}

		const messages = await prismaService.wppMessage.findMany({
			where: {
				...history,
				instance: session.instance,
				sentAt: {
					gte: minDate,
					lte: maxDate
				}
			},
			include: {
				WppContact: true
			}
		});

		return messages;
	}

	public async exportChatReport(session: SessionData, filters: Record<string, unknown>) {
		const query = buildChatReportQuery(session, filters);
		const messages = await prismaService.wppMessage.findMany(query);
		assertChatReportSize(messages.length);
		return messages;
	}

	public async exportPublicMessages(session: SessionData, filters: PublicMessageExportFilters) {
		const page = await prismaService.wppMessage.findMany({
			where: {
				instance: session.instance,
				sentAt: {
					gte: filters.sentFrom,
					lte: filters.sentTo
				},
				...(filters.afterId === undefined ? {} : { id: { gt: filters.afterId } })
			},
			orderBy: { id: "asc" },
			take: filters.limit + 1
		});
		const hasMore = page.length > filters.limit;
		const items = page.slice(0, filters.limit);

		return {
			items: await publicReportFieldsService.withMessageReport(
				session.instance,
				items.map(withPublicMessageDirection)
			),
			pagination: {
				limit: filters.limit,
				nextCursor: hasMore && items.length ? items[items.length - 1]!.id : null,
				hasMore
			}
		};
	}

	public async editMessage({ options, session }: { options: EditMessageOptions; session: SessionData }) {
		const process = new ProcessingLogger(
			session.instance,
			"message-edit",
			`${options.messageId}_${Date.now()}`,
			options
		);

		try {
			process.log("Procurando mensagem no banco de dados...");
			const originalMessage = await prismaService.wppMessage.findFirstOrThrow({
				where: { id: options.messageId, instance: session.instance },
				include: { WppChat: true }
			});
			process.log("Mensagem encontrada:", originalMessage);
			const externalMessageId = originalMessage.wwebjsIdStanza || originalMessage.wwebjsId;
			if (!externalMessageId) {
				throw new Error("Original message does not have a WhatsApp message ID.");
			}
			await whatsappService.editMessage({
				options: {
					messageId: externalMessageId,
					text: options.text,
					mentions: options.mentions || null
				},
				session,
				logger: process
			});
			process.log("Mensagem editada com sucesso.");

			const updatedMsg = await this.updateMessage(originalMessage.id, {
				body: options.text,
				...(options.mentions ? { mentionEntities: operatorMentionEntities(options.mentions) } : {}),
				isEdited: true
			});
			process.log("Mensagem atualizada no banco de dados.", updatedMsg);

			if (updatedMsg.WppChat) {
				const [presented] = await messageMentionsService.hydrate(session.instance, [updatedMsg]);
				const room: SocketServerChatRoom = `${session.instance}:chat:${updatedMsg.WppChat.id}`;
				socketService.emit(SocketEventType.WppMessageEdit, room, {
					messageId: updatedMsg.id,
					contactId: updatedMsg.contactId || 0,
					newText: updatedMsg.body,
					...(presented?.mentionEntities !== undefined ? { mentionEntities: presented.mentionEntities } : {})
				});
				process.log("Notificação via socket enviada.", room);
			} else {
				process.log("A mensagem não pertence a um chat, pulando notificação via socket.");
			}

			process.success(updatedMsg);
			return updatedMsg;
		} catch (err) {
			process.log("Erro ao editar a mensagem.", (err as Error).message);
			process.failed(err);
			throw new Error("Failed to edit message: " + (err as Error).message);
		}
	}

	public async syncMessageToLocal(message: WppMessage, strict = false) {
        if (tenantSqlEnabled()) return;
		const query = `
				INSERT INTO wpp_messages (
					id, instance, wwebjs_id, wwebjs_id_stanza, waba_id, gupshup_id, gupshup_request_id,
					\`from\`, \`to\`, type, quoted_id, chat_id, contact_id, is_forwarded, is_edited,
					body, timestamp, sent_at, status, file_id, file_name, file_type, file_size,
					user_id, billing_category, client_id
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON DUPLICATE KEY UPDATE
					wwebjs_id = VALUES(wwebjs_id),
					wwebjs_id_stanza = VALUES(wwebjs_id_stanza),
					waba_id = VALUES(waba_id),
					gupshup_id = VALUES(gupshup_id),
					gupshup_request_id = VALUES(gupshup_request_id),
					\`from\` = VALUES(\`from\`),
					\`to\` = VALUES(\`to\`),
					type = VALUES(type),
					quoted_id = VALUES(quoted_id),
					chat_id = VALUES(chat_id),
					contact_id = VALUES(contact_id),
					is_forwarded = VALUES(is_forwarded),
					is_edited = VALUES(is_edited),
					body = VALUES(body),
					timestamp = VALUES(timestamp),
					sent_at = VALUES(sent_at),
					status = VALUES(status),
					file_id = VALUES(file_id),
					file_name = VALUES(file_name),
					file_type = VALUES(file_type),
					file_size = VALUES(file_size),
					user_id = VALUES(user_id),
					billing_category = VALUES(billing_category),
					client_id = VALUES(client_id)
			`;

		try {
			const sentAt = this.formatDateForMySQL(message.sentAt);

			await instancesService.executeQuery(message.instance, query, [
				message.id,
				message.instance,
				message.wwebjsId,
				message.wwebjsIdStanza,
				message.wabaId,
				message.gupshupId,
				message.gupshupRequestId,
				message.from,
				message.to,
				message.type,
				message.quotedId,
				message.chatId,
				message.contactId,
				message.isForwarded ? 1 : 0,
				message.isEdited ? 1 : 0,
				safeEncode(message.body) || "",
				message.timestamp,
				sentAt,
				message.status,
				message.fileId,
				safeEncode(message.fileName),
				message.fileType,
				message.fileSize,
				message.userId,
				message.billingCategory,
				message.clientId
			]);

			// Atualizar wpp_last_messages se a mensagem tiver contactId
			if (message.contactId) {
				const lastMessageQuery = `
					INSERT INTO wpp_last_messages (
						instance, contact_id, chat_id, message_id, \`from\`, \`to\`, type, body,
						timestamp, sent_at, status, file_id, file_name, file_type, file_size,
						user_id, billing_category, client_id
					)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
					ON DUPLICATE KEY UPDATE
						message_id = IF(VALUES(sent_at) >= sent_at, VALUES(message_id), message_id),
						chat_id = IF(VALUES(sent_at) >= sent_at, VALUES(chat_id), chat_id),
						\`from\` = IF(VALUES(sent_at) >= sent_at, VALUES(\`from\`), \`from\`),
						\`to\` = IF(VALUES(sent_at) >= sent_at, VALUES(\`to\`), \`to\`),
						type = IF(VALUES(sent_at) >= sent_at, VALUES(type), type),
						body = IF(VALUES(sent_at) >= sent_at, VALUES(body), body),
						timestamp = IF(VALUES(sent_at) >= sent_at, VALUES(timestamp), timestamp),
						sent_at = IF(VALUES(sent_at) >= sent_at, VALUES(sent_at), sent_at),
						status = IF(VALUES(sent_at) >= sent_at, VALUES(status), status),
						file_id = IF(VALUES(sent_at) >= sent_at, VALUES(file_id), file_id),
						file_name = IF(VALUES(sent_at) >= sent_at, VALUES(file_name), file_name),
						file_type = IF(VALUES(sent_at) >= sent_at, VALUES(file_type), file_type),
						file_size = IF(VALUES(sent_at) >= sent_at, VALUES(file_size), file_size),
						user_id = IF(VALUES(sent_at) >= sent_at, VALUES(user_id), user_id),
						billing_category = IF(VALUES(sent_at) >= sent_at, VALUES(billing_category), billing_category),
						client_id = IF(VALUES(sent_at) >= sent_at, VALUES(client_id), client_id)
				`;

				await instancesService.executeQuery(message.instance, lastMessageQuery, [
					message.instance,
					message.contactId,
					message.chatId,
					message.id,
					message.from,
					message.to,
					message.type,
					safeEncode(message.body) || "",
					message.timestamp,
					sentAt || this.formatDateForMySQL(new Date(0)),
					message.status,
					message.fileId,
					safeEncode(message.fileName),
					message.fileType,
					message.fileSize,
					message.userId,
					message.billingCategory,
					message.clientId
				]);
			}
		} catch (error: any) {
			const errMsg = String(error?.message || "");
			if (errMsg.includes("wpp_messages") && errMsg.includes("doesn't exist")) {
				try {
					await localSyncService.ensureLocalTables(message.instance);
					const sentAt = this.formatDateForMySQL(message.sentAt);
					await instancesService.executeQuery(message.instance, query, [
						message.id,
						message.instance,
						message.wwebjsId,
						message.wwebjsIdStanza,
						message.wabaId,
						message.gupshupId,
						message.gupshupRequestId,
						message.from,
						message.to,
						message.type,
						message.quotedId,
						message.chatId,
						message.contactId,
						message.isForwarded ? 1 : 0,
						message.isEdited ? 1 : 0,
						safeEncode(message.body) || "",
						message.timestamp,
						sentAt,
						message.status,
						message.fileId,
						safeEncode(message.fileName),
						message.fileType,
						message.fileSize,
						message.userId,
						message.billingCategory,
						message.clientId
					]);

					// Atualizar wpp_last_messages após retry se tiver contactId
					if (message.contactId) {
						const lastMessageQuery = `
							INSERT INTO wpp_last_messages (
								instance, contact_id, chat_id, message_id, \`from\`, \`to\`, type, body,
								timestamp, sent_at, status, file_id, file_name, file_type, file_size,
								user_id, billing_category, client_id
							)
							VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
							ON DUPLICATE KEY UPDATE
								message_id = IF(VALUES(sent_at) >= sent_at, VALUES(message_id), message_id),
								chat_id = IF(VALUES(sent_at) >= sent_at, VALUES(chat_id), chat_id),
								\`from\` = IF(VALUES(sent_at) >= sent_at, VALUES(\`from\`), \`from\`),
								\`to\` = IF(VALUES(sent_at) >= sent_at, VALUES(\`to\`), \`to\`),
								type = IF(VALUES(sent_at) >= sent_at, VALUES(type), type),
								body = IF(VALUES(sent_at) >= sent_at, VALUES(body), body),
								timestamp = IF(VALUES(sent_at) >= sent_at, VALUES(timestamp), timestamp),
								sent_at = IF(VALUES(sent_at) >= sent_at, VALUES(sent_at), sent_at),
								status = IF(VALUES(sent_at) >= sent_at, VALUES(status), status),
								file_id = IF(VALUES(sent_at) >= sent_at, VALUES(file_id), file_id),
								file_name = IF(VALUES(sent_at) >= sent_at, VALUES(file_name), file_name),
								file_type = IF(VALUES(sent_at) >= sent_at, VALUES(file_type), file_type),
								file_size = IF(VALUES(sent_at) >= sent_at, VALUES(file_size), file_size),
								user_id = IF(VALUES(sent_at) >= sent_at, VALUES(user_id), user_id),
								billing_category = IF(VALUES(sent_at) >= sent_at, VALUES(billing_category), billing_category),
								client_id = IF(VALUES(sent_at) >= sent_at, VALUES(client_id), client_id)
						`;

						await instancesService.executeQuery(message.instance, lastMessageQuery, [
							message.instance,
							message.contactId,
							message.chatId,
							message.id,
							message.from,
							message.to,
							message.type,
							safeEncode(message.body) || "",
							message.timestamp,
							sentAt || this.formatDateForMySQL(new Date(0)),
							message.status,
							message.fileId,
							safeEncode(message.fileName),
							message.fileType,
							message.fileSize,
							message.userId,
							message.billingCategory,
							message.clientId
						]);
					}

					return;
				} catch (retryError) {
					console.error("[syncMessageToLocal] Erro ao sincronizar mensagem após criar tabelas:", retryError);
					if (strict) throw retryError;
					return;
				}
			}

			console.error("[syncMessageToLocal] Erro ao sincronizar mensagem:", error);
			if (strict) throw error;
		}
	}

	private formatDateForMySQL(date: Date | null | undefined): string | null {
		if (!date) return null;
		const year = date.getFullYear();
		const month = String(date.getMonth() + 1).padStart(2, "0");
		const day = String(date.getDate()).padStart(2, "0");
		const hours = String(date.getHours()).padStart(2, "0");
		const minutes = String(date.getMinutes()).padStart(2, "0");
		const seconds = String(date.getSeconds()).padStart(2, "0");
		return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
	}
}

export default new MessagesService();
