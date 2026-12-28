import { ClosedChatScheduleError, crmScheduleTarget, crmWindowEnabled, prepareCrmWindow, writeCrmWindow, type ScheduleTarget } from "./crm-schedule-window";
import { crmRepurchaseEnabled, reviewChatReturn, type ChatRepurchase, type RepurchaseConfirmation } from "./crm-repurchase";
import walletsService from "./wallets.service";
import { attendanceChatAudience, walletHistoryFilter } from "./wallet-membership";
import { parseChatStartDestination } from "../utils/chat-start-destination";
import { findChatForContactChannel } from "./chat-channel-scope";
import { isTransferAllowedByTenant, transferChatToSectorQueue } from "./chat-sector-transfer";
import { chatMutationState, requireChatMutationState, type ChatMutationState } from "./chat-mutation-state";
import { enqueueTriageNotice } from "../triage/trigger-notices";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { cancelTriageTx, lockSession, readTriageAiHandoff, TRIAGE_CHAT_MARKER } from "../triage/runtime";
import { Customer, SessionData, SocketEventType, SocketServerMonitorRoom, SocketServerUserRoom } from "../sdk-local";
import { Logger, sanitizeErrorMessage } from "@in.pulse-crm/utils";
import { Prisma, WppChat, WppContact, WppMessage, WppSchedule, WppSector } from "@prisma/client";
import { BadRequestError, ConflictError, NotFoundError, UnauthorizedError } from "@rgranatodutra/http-errors";
import { TemplateMessage } from "../adapters/template.adapter";
import exatronSatisfactionBot from "../bots/exatron-satisfaction.bot";
import { CustomerSchedule } from "../message-flow/base/base.step";
import ProcessingLogger from "../utils/processing-logger";
import instancesService from "./instances.service";
import messagesDistributionService from "./messages-distribution.service";
import prismaService from "./prisma.service";
import socketService from "./socket.service";
import transferHistoryService from "./transfer-history.service";
import { operatorActionActor, recordChatAction, recordChatOpening } from "./chat-action-writer";
import getUsersClient from "./users.service";
import whatsappService, { SendTemplateData } from "./whatsapp.service";
import { transferReasonMode, validateTransferReason } from "../parameters/transfer-reason";
import parametersService from "./parameters.service";
import contactsService from "./contacts.service";
import { contactAvatarsEnabled, presentContactAvatars, scheduleContactAvatar } from "./contact-avatar-routing.service";
import { withPublicMessageDirection } from "../utils/public-message-direction";
import {
	ChatScope,
	buildAgentFinishMessage,
	buildAgentTransferHistoryReason,
	buildAgentTransferMessage,
	buildManualTransferMessage,
	buildSyntheticSession,
	buildSystemFinishMessage,
	normalizeInlineText
} from "../utils/chat-scope";
import { TemplateVariables } from "../types/whatsapp-api.types";
import messagePresentationService from "./message-presentation.service";
import chatUserPreferencesService from "./chat-user-preferences.service";
import publicReportFieldsService from "./public-report-fields.service";
import { buildConversationActivityQueries, PublicConversationsFilters } from "../utils/public-conversation-activity";
import { assertMonitorPeopleAdmin, monitorPeopleContactWhere } from "./monitor/monitor-people-scope";
import { isCrmScheduleAllowed, usesCrmHolidayCalendar } from "./crm-holiday-calendar.service";
import { formatCrmScheduleDate, HolidayScheduleError, writeCrmScheduleWithHolidayGuard } from "./crm-holiday-schedule.service";
export type { PublicConversationsFilters } from "../utils/public-conversation-activity";

interface InpulseResult {
	CODIGO: number;
	NOME: string;
	TIPO: "ATIVO" | "RECEP" | "AMBOS" | null;
	ESUCESSO: "SIM" | "NAO" | null;
	EVENDA: "SIM" | "NAO" | null;
	NOME_ACAO: string | null;
	ECONTATO: "SIM" | "NAO";
	COD_ACAO: number | null;
	PRIORIDADE: "SIM" | "NAO" | null;
	PROPOSTA: "SIM" | "NAO" | null;
	FIDELIZARCOTACAO: "SIM" | "NAO" | null;
	PESQUISA_SATISFACAO: "S" | "N";
	EPEDIDO: "SIM" | "NAO" | null;
	QTDE_FIDELIZARCOTACAO: number;
	ALTERA_DURACAO: "S" | "N" | null;
	CANCELAPROPOSTA: "SIM" | "NAO";
	UTILIZAR_AGENDA: "SIM" | "NAO" | null;
	NAOECOMPRA: "SIM" | "NAO";
	ECOMPRA: "SIM" | "NAO" | null;
	ENEGOCIACAO: "SIM" | "NAO" | null;
	WHATS_ACAO: string | null;
	WHATS_URGENCIA_AGENDAMENTO: "MUITO_ALTA" | "ALTA" | "MEDIA" | "NORMAL" | null;
	WHATS_ALTERAR_AGENDAMENTO: number; // 0/1
}

interface ChatsFilters {
	userId?: string;
	isFinished?: string;
}

interface ChatReturnReview {
	command: ChatRepurchase;
	enabled: boolean;
	pending: boolean;
}

interface SystemStartNewChatProps {
	instance: string;
	contact: WppContact;
	systemMessage?: string;
	sectorId?: number | null;
	userId?: number | null;
	agentId?: number | null;
	pendingSchedule?: Pick<WppSchedule, "id" | "scheduleDate">;
}

interface EnsureActiveChatForAgentProps {
	instance: string;
	contactId: number;
	/** Opcional: “Iniciar chat” do Assistente cria o chat sem agente (agent_id nulo). */
	agentId?: number | null;
	systemMessage?: string;
	sectorId?: number | null;
	userId?: number | null;
}

type TriageAgentAction = { triageRunId?: number | null; instance?: string | null; agentId?: number | null };

async function requireTriageAgentOwner(
	chatId: number,
	input: TriageAgentAction,
	clientId?: number,
	tx?: Prisma.TransactionClient
) {
	if (input.triageRunId == null) return;
	const { instance, agentId, triageRunId } = input;
	if (!instance || !agentId) throw new BadRequestError("Identifique a empresa e o agente da triagem.");
	if (tx) await lockSession(tx, instance, chatId);
	const handoff = await readTriageAiHandoff(instance, chatId, tx);
	const chat = await (tx ?? prismaService).wppChat.findFirst({
		where: { id: chatId, instance, isFinished: false, agentId, userId: null, walletId: null, botId: null },
		select: { id: true }
	});
	if (!chat || !handoff || handoff.runId !== triageRunId || handoff.agentId !== agentId ||
		(clientId !== undefined && handoff.channelId !== clientId)) {
		throw new ConflictError("O atendimento já saiu do agente indicado pela triagem.");
	}
}

interface SendInternalAgentMessageData extends TriageAgentAction {
	clientId?: number | null;
	text?: string | null;
	fileId?: number | null;
	quotedId?: number | null;
	agentId?: number | null;
	/** Tenant do chat; sem ele, busca sem escopo (ai-service antigo). */
	instance?: string | null;
}

export interface AgentTransferInput extends TriageAgentAction {
	instance: string;
	agentId: number;
	agentName?: string | null;
	userId: number;
	reason?: string | null;
}

export interface AgentFinishInput extends TriageAgentAction {
	instance: string;
	agentId: number;
	agentName?: string | null;
	resultId?: number | null;
	reason?: string | null;
}

export interface AgentSendTemplateInput extends TriageAgentAction {
	instance: string;
	agentId: number;
	clientId?: number | null;
	templateName: string;
	templateId?: string | null;
	templateLanguage?: string | null;
	templateVariables: TemplateVariables;
	components: string[];
}

const FETCH_OPERATOR_NAME_QUERY = "SELECT NOME FROM operadores WHERE CODIGO = ?";

/**
 * Repassa o erro HTTP sem a causa original: a causa pode trazer a configuração da
 * chamada ao provedor (com credenciais) e iria inteira no corpo da resposta.
 */
function withoutErrorCause(error: unknown) {
	if (error instanceof BadRequestError) {
		return new BadRequestError(error.message);
	}

	return error;
}

export const FETCH_CUSTOMERS_QUERY = "SELECT * FROM clientes WHERE CODIGO IN (?)";
const PUBLIC_CUSTOMERS_QUERY = "SELECT CODIGO, RAZAO, CPF_CNPJ, COD_ERP FROM clientes WHERE CODIGO IN (?)";

interface PublicCustomerRow {
	CODIGO: number | string;
	RAZAO: string | null;
	CPF_CNPJ: string | null;
	COD_ERP: string | null;
}
const FETCH_RESULT_QUERY = "SELECT * FROM resultados WHERE CODIGO = ?";

type GuardedCrmSchedule = { at: string; confirmed: boolean };

/**
 * Converte uma data JavaScript para o formato aceito pelo MySQL: YYYY-MM-DD HH:MM:SS
 */
function formatDateForMySQL(date: Date): string {
	const year = date.getFullYear();
	const month = String(date.getMonth() + 1).padStart(2, "0");
	const day = String(date.getDate()).padStart(2, "0");
	const hours = String(date.getHours()).padStart(2, "0");
	const minutes = String(date.getMinutes()).padStart(2, "0");
	const seconds = String(date.getSeconds()).padStart(2, "0");

	return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

class ChatsService {
	public async getChatForContact(clientId: number, contact: WppContact): Promise<WppChat | null> {
		return findChatForContactChannel(prismaService,clientId,contact);
	}

	public async getUserChatsBySession(session: SessionData, includeMessages = true, includeContact = true, chatIds?: number[]) {
		const walletIds = (await walletsService.getUserWallets(session)).map(row => row.id);
		const history = walletHistoryFilter(session.userId, walletIds);
		const foundChats = await prismaService.wppChat.findMany({
			where: {
				isFinished: false,
				instance: session.instance,
				...(chatIds ? { id: { in: chatIds } } : {}),
				...attendanceChatAudience(session, walletIds)
			},
			include: { contact: true, schedule: true }
		});

		const preferences = await chatUserPreferencesService.getMap(
			session,
			foundChats.map((chat) => chat.id),
			"wpp"
		);

		const chats: Array<
			WppChat & {
				customer: Customer | null;
				contact: WppContact | null;
				lastMessage?: WppMessage | null;
				isUnread?: boolean;
				isPinned?: boolean;
			}
		> = [];
		const contactIds = foundChats
			.map((chat) => chat.contactId)
			.filter((contactId): contactId is number => typeof contactId === "number");
		const messages: Array<WppMessage> =
			includeMessages && contactIds.length
				? await prismaService.wppMessage.findMany({
						where: { instance: session.instance, ...history, contactId: { in: contactIds } }
					})
				: [];
		const lastMessageByContact = new Map<number, WppMessage>();
		const unreadContactIds = new Set<number>();

		if (!includeMessages && contactIds.length) {
			const [lastMessageGroups, unreadMessages] = await Promise.all([
				prismaService.wppMessage.groupBy({
					by: ["contactId"],
					where: { instance: session.instance, ...history, contactId: { in: contactIds } },
					_max: { id: true }
				}),
				prismaService.wppMessage.findMany({
					where: {
						instance: session.instance,
						...history,
						contactId: { in: contactIds },
						status: { not: "READ" },
						AND: [
							{ from: { not: { startsWith: "me" } } },
							{ from: { not: { startsWith: "system" } } },
							{ from: { not: { startsWith: "bot" } } },
							{ from: { not: { startsWith: "thirdparty" } } }
						]
					},
					select: { contactId: true },
					distinct: ["contactId"]
				})
			]);
			const lastMessageIds = lastMessageGroups
				.map((group) => group._max.id)
				.filter((id): id is number => typeof id === "number");
			const lastMessages = lastMessageIds.length
				? await prismaService.wppMessage.findMany({ where: { id: { in: lastMessageIds } } })
				: [];

			for (const message of lastMessages) {
				if (message.contactId !== null) lastMessageByContact.set(message.contactId, message);
			}
			for (const message of unreadMessages) {
				if (message.contactId !== null) unreadContactIds.add(message.contactId);
			}
		}
		const customerIds = includeContact
			? foundChats
					.filter((chat) => typeof chat.contact?.customerId === "number")
					.map((c) => c.contact!.customerId!)
			: [];

		const customers = customerIds.length
			? await instancesService.executeQuery<Array<Customer>>(session.instance, FETCH_CUSTOMERS_QUERY, [
					foundChats
						.filter((chat) => typeof chat.contact?.customerId === "number")
						.map((c) => c.contact!.customerId!)
				])
			: [];

		for (const foundChat of foundChats) {
			const { contact, ...chat } = foundChat;

			let customer: Customer | null = null;

			if (includeContact && typeof contact?.customerId == "number") {
				customer = customers.find((c) => c.CODIGO === contact.customerId) || null;
			}

			const contactId = contact?.id;
			const lastMessage = contactId ? lastMessageByContact.get(contactId) || null : null;
			const preference = preferences.get(`wpp:${foundChat.id}`);
			chats.push({
				...chat,
				customer,
				contact: contact || null,
				isPinned: preference?.isPinned ?? false,
				...(!includeMessages ? { lastMessage, isUnread: !!contactId && unreadContactIds.has(contactId) } : {}),
				...(preference?.isMarkedUnread ? { isUnread: true } : {})
			});
		}

		if (session.instance === "vollo") {
			for (const message of [...messages, ...chats.flatMap((chat) => chat.lastMessage ? [chat.lastMessage] : [])]) {
				try {
					message.body = decodeURIComponent(message.body);
				} catch {
					// Keep the original body when it is not URI encoded.
				}
			}
		}

		const presentedLastMessages = await messagePresentationService.hydrate(
			session.instance,
			chats.flatMap((chat) => (chat.lastMessage ? [chat.lastMessage] : []))
		);
		const lastMessagesById = new Map(presentedLastMessages.map((message) => [message.id, message]));
		return {
			chats: await presentContactAvatars(session, chats.map((chat) => ({
				...chat,
				...(chat.lastMessage ? { lastMessage: lastMessagesById.get(chat.lastMessage.id) } : {})
			}))),
			messages: await messagePresentationService.hydrate(session.instance, messages)
		};
	}

	/**
	 * Página de mensagens de um chat do tenant do escopo (e do setor, quando o escopo
	 * trouxer). A sessão usa messagesScopeFromSession; a rota interna, só o tenant.
	 */
	public async getChatMessagesPage(scope: ChatScope, chatId: number, limit: number, beforeId: number | null) {
		const { instance } = scope;
		const chat = await prismaService.wppChat.findFirst({
			where: {
				id: chatId,
				instance,
				...(scope.sectorId != null ? { OR: [{ sectorId: scope.sectorId }, ...(scope.actor ? [{ walletId: { not: null } }] : [])] } : {})
			},
			select: { id: true, walletId: true, userId: true }
		});

		if (!chat) throw new BadRequestError("Chat not found!");
		if (scope.actor) await walletsService.assertChatMember(scope.actor, chat);

		const page = await prismaService.wppMessage.findMany({
			where: {
				instance,
				chatId,
				...(beforeId ? { id: { lt: beforeId } } : {})
			},
			orderBy: { id: "desc" },
			take: limit + 1
		});
		const hasMore = page.length > limit;
		const messages = page.slice(0, limit).reverse();
		if (instance === "vollo") {
			for (const message of messages) {
				try {
					message.body = decodeURIComponent(message.body);
				} catch {
					// Keep the original body when it is not URI encoded.
				}
			}
		}
		const quotedIds = messages
			.map((message) => message.quotedId)
			.filter((id): id is number => typeof id === "number");
		const quotedMessages = quotedIds.length
			? await prismaService.wppMessage.findMany({
					where: { id: { in: quotedIds }, instance }
				})
			: [];
		if (instance === "vollo") {
			for (const message of quotedMessages) {
				try {
					message.body = decodeURIComponent(message.body);
				} catch {
					// Keep the original body when it is not URI encoded.
				}
			}
		}

		return {
			messages: (await messagePresentationService.hydrate(instance, messages)).map(withPublicMessageDirection),
			quotedMessages: (await messagePresentationService.hydrate(instance, quotedMessages)).map(
				withPublicMessageDirection
			),
			nextCursor: hasMore && messages.length ? messages[0]!.id : null
		};
	}

	public async getChatsMonitor(session: SessionData, includeMessages = true, includeCustomer = true) {
		const isTI = session.sectorId === 3 || session.instance !== "nunes";

		const walletIds = session.role === "ADMIN" ? [] : (await walletsService.getUserWallets(session)).map(wallet => wallet.id);
		const walletAccess = session.role === "ADMIN" ? {} : { OR: [{ walletId: null }, { userId: session.userId }, { walletId: { in: walletIds } }] };
		const ongoingChats = await prismaService.wppChat.findMany({
			where: {
				instance: session.instance,
				...walletAccess,
				isFinished: false,
				...(isTI ? {} : { sectorId: session.sectorId })
			},
			include: {
				contact: {
					include: {
						WppMessage: includeMessages && (session.role === "ADMIN" || { where: walletHistoryFilter(session.userId, walletIds) })
					}
				},
				schedule: true
			}
		});

		const finishedChats = await prismaService.wppChat.findMany({
			where: {
				instance: session.instance,
				...walletAccess,
				...(isTI ? {} : { sectorId: session.sectorId }),
				isFinished: true
			},
			include: {
				contact: true,
				schedule: true
			}
		});

		const chats: Array<WppChat & { customer: Customer | null; contact: WppContact | null }> = [];
		const messages: Array<WppMessage> = [];
		const customerIds = includeCustomer
			? ongoingChats
					.filter((chat) => typeof chat.contact?.customerId === "number")
					.map((c) => c.contact!.customerId!)
			: [];

		const customers = customerIds.length
			? await instancesService.executeQuery<Array<Customer>>(session.instance, FETCH_CUSTOMERS_QUERY, [
					ongoingChats
						.filter((chat) => typeof chat.contact?.customerId === "number")
						.map((c) => c.contact!.customerId!)
				])
			: [];

		for (const foundChat of ongoingChats) {
			const { contact, ...chat } = foundChat;

			let customer: Customer | null = null;

			if (includeCustomer && typeof contact?.customerId == "number") {
				customer = customers.find((c) => c.CODIGO === contact.customerId) || null;
			}

			chats.push({ ...chat, customer, contact: contact || null });

			if (includeMessages && contact) {
				const decodedMessages = contact.WppMessage.map((msg) => {
					if (session.instance === "vollo" && typeof msg.body === "string") {
						try {
							return {
								...msg,
								body: decodeURIComponent(msg.body)
							};
						} catch (e) {
							return msg;
						}
					}
					return msg;
				});

				messages.push(...decodedMessages);
			}
		}

		for (const foundChat of finishedChats) {
			const { contact, ...chat } = foundChat;

			let customer: Customer | null = null;

			if (includeCustomer && typeof contact?.customerId == "number") {
				customer = customers.find((c) => c.CODIGO === contact.customerId) || null;
			}

			chats.push({ ...chat, customer, contact: contact || null });
		}

		return { chats: await presentContactAvatars(session, chats), messages: await messagePresentationService.hydrate(session.instance, messages) };
	}

	public async getChats(filters: ChatsFilters) {
		const whereClause: Prisma.WppChatWhereInput = {};

		if (filters.userId) {
			whereClause.userId = +filters.userId;
		}

		if (filters.isFinished) {
			whereClause.isFinished = filters.isFinished === "true" ? true : false;
		}

		const chats = await prismaService.wppChat.findMany({
			include: {
				messages: true,
				contact: true,
				schedule: true
			},
			where: whereClause
		});

		return chats;
	}

	public async getPublicConversations(session: SessionData, filters: PublicConversationsFilters) {
		if (filters.updatedFrom || filters.updatedTo) {
			const query = buildConversationActivityQueries(session.instance, filters);
			const [counts, ids] = await Promise.all([
				prismaService.$queryRawUnsafe<Array<{ total: bigint | number }>>(query.countSql, ...query.values),
				prismaService.$queryRawUnsafe<Array<{ id: number }>>(query.pageSql, ...query.pageValues)
			]);
			const total = Number(counts[0]?.total ?? 0);
			const items = ids.length ? await prismaService.wppChat.findMany({
				where: { instance: session.instance, id: { in: ids.map(({ id }) => Number(id)) } },
				orderBy: [{ startedAt: "desc" }, { id: "desc" }],
				include: { contact: true, sector: true, _count: { select: { messages: true } } }
			}) : [];
			return {
				items: await this.presentPublicConversations(session.instance, items),
				pagination: {
					page: filters.page, limit: filters.limit, total, totalPages: Math.ceil(total / filters.limit),
					hasNextPage: filters.page * filters.limit < total, hasPreviousPage: filters.page > 1
				},
				activityWindow: { from: filters.updatedFrom, to: filters.updatedTo, semantics: "activity" }
			};
		}
		const where: Prisma.WppChatWhereInput = {
			instance: session.instance,
			...(filters.isFinished === undefined ? {} : { isFinished: filters.isFinished }),
			...(filters.userId === undefined ? {} : { userId: filters.userId }),
			...(filters.sectorId === undefined ? {} : { sectorId: filters.sectorId }),
			...(filters.contactId === undefined ? {} : { contactId: filters.contactId }),
			...(filters.startedFrom || filters.startedTo
				? {
						startedAt: {
							...(filters.startedFrom ? { gte: filters.startedFrom } : {}),
							...(filters.startedTo ? { lte: filters.startedTo } : {})
						}
					}
				: {}),
			...(filters.finishedFrom || filters.finishedTo
				? {
						finishedAt: {
							...(filters.finishedFrom ? { gte: filters.finishedFrom } : {}),
							...(filters.finishedTo ? { lte: filters.finishedTo } : {})
						}
					}
				: {}),
			...(filters.search
				? {
						contact: {
							OR: [
								{ name: { contains: filters.search } },
								{ phone: { contains: filters.search } },
								{ whatsappId: { contains: filters.search } }
							]
						}
					}
				: {})
		};

		const skip = (filters.page - 1) * filters.limit;
		const [total, items] = await Promise.all([
			prismaService.wppChat.count({ where }),
			prismaService.wppChat.findMany({
				where,
				skip,
				take: filters.limit,
				orderBy: [{ startedAt: "desc" }, { id: "desc" }],
				include: {
					contact: true,
					sector: true,
					_count: { select: { messages: true } }
				}
			})
		]);

		return {
			items: await this.presentPublicConversations(session.instance, items),
			pagination: {
				page: filters.page,
				limit: filters.limit,
				total,
				totalPages: Math.ceil(total / filters.limit),
				hasNextPage: skip + items.length < total,
				hasPreviousPage: filters.page > 1
			}
		};
	}

	public async getPublicConversationById(session: SessionData, id: number) {
		const chat = await prismaService.wppChat.findFirst({
			where: { id, instance: session.instance },
			include: {
				contact: true,
				sector: true,
				_count: { select: { messages: true } }
			}
		});

		if (!chat) throw new NotFoundError("Conversation not found!");

		const [conversation] = await this.presentPublicConversations(session.instance, [chat]);
		return conversation;
	}

	/** Itens das rotas BI de conversa: cliente do ERP no contato e campo `report`. */
	private async presentPublicConversations<T extends WppChat & { contact: WppContact | null }>(
		instance: string,
		chats: T[]
	) {
		const customerIds = Array.from(
			new Set(
				chats
					.map((chat) => chat.contact?.customerId)
					.filter((id): id is number => typeof id === "number" && id > 0)
			)
		);
		const customers = customerIds.length
			? await instancesService.executeQuery<PublicCustomerRow[]>(instance, PUBLIC_CUSTOMERS_QUERY, [customerIds])
			: [];
		const customersById = new Map(
			customers.map((row) => [
				Number(row.CODIGO),
				{
					id: Number(row.CODIGO),
					name: row.RAZAO || null,
					cpfCnpj: row.CPF_CNPJ || null,
					erpCode: row.COD_ERP || null
				}
			])
		);
		const presented = chats.map((chat) => ({
			...chat,
			contact: chat.contact
				? { ...chat.contact, customer: customersById.get(chat.contact.customerId ?? 0) ?? null }
				: null
		}));

		return publicReportFieldsService.withConversationReport(instance, presented);
	}

	/**
	 * Chat com contato, cliente do CRM e histórico do contato. Sem escopo, busca em
	 * todos os tenants (rota interna chamada pelo ai-service antigo); com
	 * `withMessages: false`, não carrega o histórico (`messages: []`). A opção
	 * `withCustomer: false` evita buscar a ficha do CRM quando basta o contato.
	 */
	public async getChatById(id: number, scope?: ChatScope, opts: { withMessages?: boolean; withCustomer?: boolean } = {}) {
		const chat = await prismaService.wppChat.findFirst({
			where: {
				id,
				...(scope ? { instance: scope.instance } : {}),
				...(scope && scope.sectorId !== null && scope.sectorId !== undefined ? { sectorId: scope.sectorId } : {})
			},
			include: {
				contact: true
			}
		});

		if (!chat) {
			return null;
		}

		if (scope?.actor) await walletsService.assertChatMember(scope.actor, chat);
		const history = scope?.actor && opts.withMessages !== false
			? walletHistoryFilter(scope.actor.userId, (await walletsService.effectiveWallets(scope.instance, scope.actor.userId)).map(w => w.id))
			: {};
		const rawMessages =
			opts.withMessages !== false && chat.contactId
				? await prismaService.wppMessage.findMany({
						where: { instance: chat.instance, contactId: chat.contactId, ...history },
						orderBy: { timestamp: "asc" }
					})
				: [];

		const messages = rawMessages.length ? await messagePresentationService.hydrate(chat.instance, rawMessages) : [];
		if (opts.withCustomer !== false && chat.contact?.customerId) {
			try {
				const customerRes = await instancesService.executeQuery<Customer[]>(
					chat.instance,
					FETCH_CUSTOMERS_QUERY,
					[[chat.contact.customerId]]
				);
				const customer = customerRes[0];

				return { ...chat, customer, messages };
			} catch (err: any) {
				Logger.error("Erro ao buscar cliente para o chat:", err);
				return { ...chat, messages };
			}
		}

		return { ...chat, messages };
	}

	/** Resposta do agente de IA (texto ou arquivo), gravada com agentId para não contar como resposta humana. */
	public async sendInternalAgentMessage(chatId: number, data: SendInternalAgentMessageData) {
		const chat = await prismaService.wppChat.findFirst({
			where: { id: chatId, ...(data.instance ? { instance: data.instance } : {}) },
			include: {
				contact: true,
				sector: true
			}
		});

		if (!chat) {
			throw new NotFoundError("Chat não encontrado.");
		}

		const contactAddress = chat.contact ? contactsService.resolveContactAddress(chat.contact) : null;

		if (!contactAddress) {
			throw new BadRequestError("Contato sem identificador WhatsApp para envio.");
		}

		if ((!data.text || !data.text.trim()) && !data.fileId) {
			throw new BadRequestError("É necessário informar texto ou fileId para enviar a mensagem do agente.");
		}

		const clientId = await this.resolveAgentClientId(chat, data.clientId);
		const beforeProviderSubmit = data.triageRunId == null ? undefined : () => requireTriageAgentOwner(chatId, data, clientId);
		await beforeProviderSubmit?.();

		try {
			return await whatsappService.sendBotMessage(contactAddress, clientId, {
				chat,
				text: data.text ?? "",
				quotedId: data.quotedId ?? null,
				fileId: data.fileId ?? null,
				agentId: data.agentId ?? null,
				...(beforeProviderSubmit && { beforeProviderSubmit })
			});
		} catch (error) {
			throw withoutErrorCause(error);
		}
	}

	/**
	 * Canal das ações do agente: o informado; senão o último usado no chat; senão o
	 * padrão do setor. Recusa canal de outro tenant.
	 */
	private async resolveAgentClientId(chat: WppChat & { sector: WppSector | null }, providedClientId?: number | null) {
		let clientId =
			typeof providedClientId === "number" && Number.isInteger(providedClientId) && providedClientId > 0
				? providedClientId
				: null;

		if (clientId === null) {
			const latestChatMessage = await prismaService.wppMessage.findFirst({
				where: {
					chatId: chat.id,
					clientId: { not: null }
				},
				orderBy: [{ sentAt: "desc" }, { id: "desc" }],
				select: { clientId: true }
			});

			clientId = latestChatMessage?.clientId ?? null;
		}

		if (clientId === null) {
			clientId = chat.sector?.defaultClientId ?? null;
		}

		if (clientId === null) {
			Logger.error(`[agent-send] No clientId available to send agent message for chat ${chat.id}`);
			throw new BadRequestError("Não foi possível determinar o client do WhatsApp para este chat.");
		}

		const client = whatsappService.getClient(clientId);

		if (client && client.instance !== chat.instance) {
			throw new BadRequestError("O canal de WhatsApp informado não pertence a esta empresa.");
		}

		return clientId;
	}

	public async transferToSectorQueue(session: SessionData, chatId: number, sectorId: number, expected?: ChatMutationState, rawReason?: unknown) {
		const reason = validateTransferReason(transferReasonMode(await parametersService.getTransferReason(session.instance)), rawReason);
		const { chat, previousSectorId, previousUserId, previousWalletId, name } = await transferChatToSectorQueue(
			session,
			chatId,
			sectorId,
			expected,
			reason
		);
		const logger = new ProcessingLogger(session.instance, "sector-transfer", String(chatId), {});
		await this.runAfterAgentAction(logger, "sincronizar o chat", () => this.syncChatToLocal(chat));
		await this.runAfterAgentAction(logger, "registrar a transferência", async () => {
			const { label } = await this.describeTransferOrigin(session, {
				userId: previousUserId, walletId: previousWalletId, sectorId: previousSectorId
			});
			await messagesDistributionService.addSystemMessage(chat,
				buildManualTransferMessage(session.name, label, `Fila do setor ${name}`, name)
			);
		});
		await this.runAfterAgentAction(logger, "avisar as telas", async () => {
			const data = { chatId };
			await socketService.emit(SocketEventType.WppChatTransfer, `${session.instance}:chat:${chatId}`, data);
			await socketService.emit(
				SocketEventType.WppChatTransfer,
				`${session.instance}:${previousSectorId}:monitor`,
				data
			);
			if (previousWalletId) await socketService.emit(SocketEventType.WppChatTransfer, `${session.instance}:wallet:${previousWalletId}`, data);
			if (previousUserId && previousUserId > 0)
				await socketService.emit(
					SocketEventType.WppChatTransfer,
					`${session.instance}:user:${previousUserId}`,
					data
				);
			await messagesDistributionService.notifyChatStarted(logger, chat);
		});
		return { chatId, sectorId };
	}

	public async getTransferAttendanceContext(token: string, session: SessionData, id: number, userId: number | null) {
		const { instance } = session;
		const chats = await prismaService.wppChat.findFirst({
			where: { id, instance, isFinished: false }
		});
		if (!chats) throw new NotFoundError("Atendimento não encontrado ou já encerrado.");
		await walletsService.assertChatMember(session, chats);
		if (!isTransferAllowedByTenant(session, userId ?? undefined) || (
			!chats.walletId && session.role !== "ADMIN" && !(session.userId > 0 && chats.userId === session.userId) &&
			!(await parametersService.canTransferFromContactSearch(instance, session.userId))
		)) throw new UnauthorizedError("Seu perfil não permite transferir este atendimento.");

		let destination;
		if (userId !== null && userId !== -1) {
			const usersService = getUsersClient();
			usersService.setAuth(token);
			destination = await usersService.getUserById(userId);
			const hidden = destination?.DESATIVAR_EXIBICAO_WHATS;
			if (!destination || destination.ATIVO === "NAO" || String(hidden) === "true" || (Number.isFinite(Number(hidden)) && Number(hidden) !== 0)) {
				throw new BadRequestError("Usuário indisponível para receber atendimentos.");
			}
		}
		return { chats, destination };
	}

	public async transferAttendance(token: string, session: SessionData, id: number, target: number | { walletId: number }, expected?: ChatMutationState, rawReason?: unknown) {
		const { instance } = session;
		const userId = typeof target === "number" ? target : null;
		const walletId = typeof target === "number" ? null : target.walletId;
		const { chats, destination } = await this.getTransferAttendanceContext(token, session, id, userId);
		requireChatMutationState(chats, expected);
		const reason = validateTransferReason(transferReasonMode(await parametersService.getTransferReason(instance)), rawReason);

		const { walletName, ...chat } = await chatUserPreferencesService.withUnreadAssignment(async (tx) => {
			let walletName: string | null = null;
			if (walletId !== null) {
				if (chats.contactId !== null && await tx.wppContact.findFirst({
					where: { id: chats.contactId, instance, isOnlyAdmin: true }, select: { id: true }
				})) {
					throw new BadRequestError("Contatos restritos à supervisão não podem ser encaminhados a uma carteira.");
				}
				walletName = (await walletsService.requireAssignmentWallet(session, walletId, tx)).name;
			}
			await cancelTriageTx(tx, chats);
			const updated = await tx.wppChat.updateMany({
				where: { id, instance, isFinished: false, walletId: chats.walletId, userId: chats.userId, sectorId: chats.sectorId, botId: chats.botId, agentId: chats.agentId, ...expected },
				data: { userId, walletId, agentId: null, botId: null }
			});
			if (!updated.count) throw new ConflictError("O atendimento mudou. Consulte-o novamente antes de transferir.");
			const nextChat = { ...chats, userId, walletId, agentId: null, botId: null, walletName };
			await transferHistoryService.recordTransferInTransaction(tx, {
				previousChat: chats,
				nextChat,
				source: "manual",
				initiatedByUserId: session.userId,
				reason
			});
			return nextChat;
		}, { instance, recipientId: userId, chatId: id });

		if (walletId !== null && chats.walletId === walletId && chats.userId === null && chats.botId === null && chats.agentId === null) return;

		const logger = new ProcessingLogger(instance, "manual-transfer", String(id), {});
		await this.runAfterAgentAction(logger, "sincronizar o chat", () => this.syncChatToLocal(chat));

		const event = SocketEventType.WppChatTransfer;
		const monitorRoom: SocketServerMonitorRoom = `${chat.instance}:${chat.sectorId!}:monitor`;

		await this.runAfterAgentAction(logger, "registrar a mensagem de sistema", async () => {
			const { label, sector } = await this.describeTransferOrigin(session, chats);
			const destinationLabel = walletName !== null ? `Carteira ${walletName}`
				: userId === -1 ? `Supervisão${sector}`
				: `${normalizeInlineText(destination?.NOME, 191) ?? `Operador #${userId}`}${sector}`;
			await messagesDistributionService.addSystemMessage(chat,
				buildManualTransferMessage(session.name, label, destinationLabel)
			);
		});
		const pushUserId = walletId === null && chats.userId !== userId
			? messagesDistributionService.notifyAssignedOperator(logger, chat, "new_conversation")
			: undefined;
		await this.runAfterAgentAction(logger, "avisar as telas", async () => {
			const data = { chatId: chat.id, pushUserId };
			// The chat room resolves against the new wallet after the write. Notify its members only as recipients.
			if (walletId === null) await socketService.emit(event, `${instance}:chat:${chat.id}`, data);
			if (chats.walletId && chats.walletId !== walletId) await socketService.emit(event, `${instance}:wallet:${chats.walletId}`, data);
			if (chats.userId && chats.userId > 0 && chats.userId !== userId) {
				await socketService.emit(event, `${instance}:user:${chats.userId}`, data);
			}
			if (walletId !== null) {
				if (chats.userId === -1) await socketService.emit(event, `${instance}:${chats.sectorId!}:admin`, data);
				await messagesDistributionService.notifyChatStarted(logger, chat);
			} else if (userId !== null) {
				await socketService.emit(SocketEventType.WppChatStarted, monitorRoom, data);
				await socketService.emit(SocketEventType.WppChatStarted, userId === -1
					? `${instance}:${chat.sectorId!}:admin` : `${instance}:user:${userId}`, data);
			}
		});
	}

	private async describeTransferOrigin(session: SessionData, previous: Pick<WppChat, "userId" | "walletId" | "sectorId">) {
		const { instance } = session;
		const { userId, walletId, sectorId } = previous;
		const isOperator = userId !== null && userId > 0;
		const [sectorRow, operatorNameRows, walletRow] = await Promise.all([
			sectorId !== null ? prismaService.wppSector.findFirst({
				where: { id: sectorId, instance }, select: { name: true }
			}).catch(() => null) : null,
			isOperator && userId !== session.userId
				? instancesService.executeQuery<Array<{ NOME?: string }>>(
					instance, FETCH_OPERATOR_NAME_QUERY, [userId], { timeoutMs: 2500 }
				).catch(() => null)
				: null,
			!isOperator && walletId !== null ? prismaService.wppWallet.findFirst({
				where: { id: walletId, instance }, select: { name: true }
			}).catch(() => null) : null
		]);
		const sectorName = normalizeInlineText(sectorRow?.name, 191);
		const sector = sectorName ? ` (${sectorName})` : "";
		if (isOperator) {
			const name = userId === session.userId ? session.name : operatorNameRows?.[0]?.NOME;
			return { label: `${normalizeInlineText(name, 191) ?? `Operador #${userId}`}${sector}`, sector };
		}
		if (walletId !== null) return { label: `Carteira ${normalizeInlineText(walletRow?.name, 191) ?? `#${walletId}`}`, sector };
		return { label: `${userId === -1 ? "Supervisão" : "Sem responsável"}${sector}`, sector };
	}

	public async getFinishResult(instance: string, resultId: number) {
		return instancesService.executeQuery<InpulseResult[]>(instance, FETCH_RESULT_QUERY, [resultId]);
	}

	public async finishChatById(
		token: string | null,
		session: SessionData,
		id: number,
		resultId: number,
		scheduleDate: Date | null,
		reason?: string,
		options: {
			systemMessage?: string;
			agentActor?: { name: string | null };
			expectedChat?: Pick<WppChat, "instance" | "contactId" | "userId" | "sectorId">;
			expectedState?: ChatMutationState;
			expectedResult?: InpulseResult;
			repurchase?: RepurchaseConfirmation;
			beforeMutation?: (tx: Prisma.TransactionClient) => Promise<void>;
		} = {}
	) {
		const logger = new ProcessingLogger(
			session.instance,
			"finish-chat",
			`chat_${id}_result_${resultId}_${Date.now()}`,
			{ chatId: id, resultId, userId: session.userId, reason }
		);
		const checkHolidaySchedule = scheduleDate !== null && usesCrmHolidayCalendar(session.instance);
		let guardedSchedule: GuardedCrmSchedule | undefined;
		let chatFinished = false;

		const checkWindow = crmWindowEnabled(session.instance);
		const checkRepurchase = crmRepurchaseEnabled(session.instance);
		let review: ChatReturnReview | undefined;
		let windowTarget: ScheduleTarget | undefined;
		try {
			logger.log(`Iniciando finalização do chat. Chat ID: ${id}, Resultado ID: ${resultId}`);

			const scopedChat = await prismaService.wppChat.findFirst({
				where: { id, instance: session.instance, ...options.expectedChat, ...options.expectedState },
				select: {
					id: true, instance: true, botId: true, walletId: true, userId: true, isFinished: true,
					contact: checkHolidaySchedule || checkWindow || checkRepurchase ? { select: { customerId: true } } : false
				}
			});

			if (!scopedChat) {
				logger.log(`Chat não encontrado na instância ${session.instance}. Chat ID: ${id}`);
				throw new NotFoundError("Chat não encontrado.");
			}

			if (session.userId > 0) await walletsService.assertChatMember(session, scopedChat);

			logger.log(`Buscando resultado no banco de dados da instância com resultId: ${resultId}`);
			const results = await this.getFinishResult(session.instance, resultId);

			const result = results[0];
			if (options.expectedResult && JSON.stringify(result) !== JSON.stringify(options.expectedResult)) {
				throw new ConflictError("O resultado do atendimento mudou. Consulte-o novamente.");
			}
			if (result) {
				logger.log(`Resultado encontrado. Nome: ${result.NOME}, Código: ${result.CODIGO}`);
			} else {
				logger.log(`Aviso: Resultado não encontrado para resultId ${resultId}`);
			}

			const shouldTriggerSurvey = session.instance === "exatron" && result?.WHATS_ACAO === "trigger-survey";

			const { instance, userId } = session;
			const usersService = getUsersClient();
			usersService.setAuth(token || "");

			logger.log(`Buscando usuário que finalizou o atendimento. UserId: ${userId}`);
			// Sessões sintéticas (sistema e agente virtual) usam userId <= 0: não há usuário a buscar.
			const user = resultId !== -50 && userId > 0 ? await usersService.getUserById(userId) : null;
			if (user) {
				logger.log(`Usuário encontrado: ${user.NOME} (ID: ${user.CODIGO})`);
			} else {
				logger.log(`Chat finalizado pelo sistema (resultId: -50, sessão sem usuário ou usuário não encontrado)`);
			}

			if (shouldTriggerSurvey) {
				logger.log("Resultado configurado para pesquisa de satisfação. Não finalizando atendimento.");

				const chat = await prismaService.wppChat.findFirst({
					where: { id, instance },
					include: {
						contact: true
					}
				});

				if (!chat) {
					throw new Error(`Chat ${id} não encontrado para disparo da pesquisa`);
				}

				if (!chat.contact) {
					throw new Error(`Chat ${id} sem contato para disparo da pesquisa`);
				}

				const surveyUpdate = (tx: Pick<Prisma.TransactionClient,"wppChat">) => tx.wppChat.update({
					where: { id: chat.id, ...options.expectedState },
					data: {
						...(scopedChat.botId === TRIAGE_CHAT_MARKER ? { botId: null } : {}),
						isFinished: false,
						finishedAt: null,
						finishedBy: null,
						resultId
					}
				});
				const surveyChat = scopedChat.botId === TRIAGE_CHAT_MARKER || options.beforeMutation
					? await withDatabaseTenant(instance, () => prismaService.$transaction(async tx => {
						await options.beforeMutation?.(tx);
						await cancelTriageTx(tx, scopedChat);
						return surveyUpdate(tx);
					}))
					: await surveyUpdate(prismaService);

				await this.syncChatToLocal(surveyChat);
				await messagesDistributionService.addSystemMessage(
					surveyChat,
					"Pesquisa de satisfação iniciada. O atendimento seguirá ativo durante a coleta das respostas."
				);

				logger.log(`Iniciando bot de satisfação. WHATS_ACAO: ${result?.WHATS_ACAO}`);
				const contactAddress = contactsService.resolveContactAddress(chat.contact);
				if (!contactAddress) {
					throw new Error(`Chat ${id} sem identificador de contato para disparo da pesquisa`);
				}
				await exatronSatisfactionBot.startBot(surveyChat, chat.contact, contactAddress);
				logger.success(`Pesquisa de satisfação disparada sem finalizar o chat. Chat ID: ${chat.id}`);
				return;
			}

			const customerId = scopedChat.contact?.customerId;
			if (checkHolidaySchedule && scheduleDate && !scopedChat.isFinished && result?.COD_ACAO === 2 &&
				result.FIDELIZARCOTACAO === "SIM" && user) {
				if (!Number.isFinite(scheduleDate.getTime())) throw new BadRequestError("Informe uma data válida para agendar o retorno.");
				guardedSchedule = { at: formatCrmScheduleDate(scheduleDate), confirmed: false };
			}
			if (guardedSchedule && customerId && (scopedChat.userId ?? 0) > 0) {
				try {
					const lastCampaign = await this.getLastInpulseSchedule(instance, customerId);
					if (lastCampaign && Number(lastCampaign.OPERADOR) !== -2 &&
						!await isCrmScheduleAllowed(instance, guardedSchedule.at.slice(0, 10))) {
						throw new HolidayScheduleError("SCHEDULE_HOLIDAY_BLOCKED");
					}
				} catch (error) {
					if (error instanceof HolidayScheduleError) throw error;
					throw new HolidayScheduleError("SCHEDULE_HOLIDAY_CHECK_UNAVAILABLE");
				}
			}

			if ((checkRepurchase || (checkWindow && result?.COD_ACAO === 2)) && !scopedChat.isFinished &&
				result?.FIDELIZARCOTACAO === "SIM" && user && customerId && scopedChat.userId && scopedChat.userId > 0) {
				const last = await this.getLastInpulseSchedule(instance, customerId);
				if (last && Number(last.OPERADOR) !== -2) {
					const manual = result.COD_ACAO === 2;
					if (checkWindow && manual)
						windowTarget = await prepareCrmWindow(instance, customerId, scopedChat.userId, scheduleDate, last);
					if (checkRepurchase) {
						let date = await this.getScheduleDate(result, scheduleDate);
						// Completed records generate a +30 day follow-up even for a result without a date.
						if (!manual && !date && last.CONCLUIDO === "SIM") {
							date = new Date();
							date.setDate(date.getDate() + 30);
						}
						if (manual || date) {
							const target = windowTarget ?? crmScheduleTarget(customerId, scopedChat.userId, date, last);
							const command = { target, chatId: id, actorId: userId, ...(!manual && { automatic: true }),
								...(options.repurchase && { repurchase: options.repurchase }) };
							const { enabled } = await reviewChatReturn(instance, "chatPreview", command);
							review = { command, enabled, pending: false };
							if (enabled) windowTarget = target;
						}
					}
				}
			}

			logger.log(`Atualizando chat no banco de dados. Marcando como finalizado`);
			const finishedAt = new Date();
			const finishResultName = resultId !== -50 ? result?.NOME ?? null : null;
			const finish = (tx: Pick<Prisma.TransactionClient,"wppChat">) => tx.wppChat.updateMany({
				where: {
					id,
					instance,
					isFinished: false,
					...(windowTarget ? { userId: windowTarget.operatorId, contact: { customerId: windowTarget.customerId } } : {}),
					walletId: scopedChat.walletId,
					...options.expectedChat,
					...options.expectedState
				},
				data: {
					isFinished: true,
					...(scopedChat.botId === TRIAGE_CHAT_MARKER ? { botId: null } : {}),
					finishedAt,
					finishedBy: userId,
					resultId
				}
			});
			const updateResult = await withDatabaseTenant(instance, () => prismaService.$transaction(async tx => {
				await options.beforeMutation?.(tx);
				const result = await finish(tx);
				if (!result.count) return result;
				const finishActor = options.agentActor
					? { source: "ai-agent" as const, name: options.agentActor.name }
					: userId > 0 ? operatorActionActor(session) : { source: "system" as const };
				const closedChat = await tx.wppChat.findUniqueOrThrow({ where: { id } });
				await recordChatAction(tx, closedChat, "FINISHED", finishActor, {
					occurredAt: finishedAt,
					fromSectorId: closedChat.sectorId,
					reason: reason ?? null,
					result: finishResultName
				});
				await cancelTriageTx(tx, scopedChat);
				await enqueueTriageNotice(tx, closedChat, "closed");
				return result;
			}));


			if (updateResult.count === 0) {
				if (options.expectedState) throw new ConflictError("O atendimento mudou durante a finalização.");
				if (options.expectedChat || windowTarget) throw new ConflictError("O atendimento mudou durante o agendamento.");
				logger.log(`Chat já estava finalizado. Ignorando nova tentativa de finalização. Chat ID: ${id}`);
				logger.success(`Finalização ignorada (idempotência). Chat ID: ${id}`);
				return;
			}
			chatFinished = true;

			const chat = await prismaService.wppChat.findUnique({
				where: { id },
				include: {
					contact: true
				}
			});

			if (!chat) {
				throw new Error(`Chat ${id} não encontrado após finalização`);
			}

			if (windowTarget && (chat.userId !== windowTarget.operatorId || chat.contact?.customerId !== windowTarget.customerId))
				throw new ClosedChatScheduleError();
			const event = SocketEventType.WppChatFinished;
			await socketService.emit(event, `${instance}:chat:${chat.id}`, {
				chatId: chat.id
			});

			await this.syncChatToLocal(chat);

			logger.log(
				`Chat atualizado com sucesso. Chat ID: ${chat.id}, Status: finalizado, Resultado ID: ${chat.resultId}`
			);

			let finishMsg: string;

			if (user) {
				finishMsg = `Atendimento finalizado por ${user.NOME}.\nResultado: ${results[0]?.NOME || "N/D"} `;
				logger.log(`Mensagem do usuário: "${finishMsg}"`);
			} else {
				finishMsg =
					options.systemMessage ??
					buildSystemFinishMessage(resultId !== -50 ? (result?.NOME ?? null) : null, reason);
				logger.log(`Mensagem do sistema: "${finishMsg}"`);
			}

			logger.log(`Adicionando mensagem de sistema ao chat`);
			await messagesDistributionService.addSystemMessage(chat, finishMsg);
			logger.log(`Mensagem de sistema adicionada com sucesso`);

			logger.log(`Emitindo evento de chat finalizado via socket para a sala: ${instance}:chat:${chat.id}`);

			logger.log(`Evento de socket emitido com sucesso`);

			if (chat.contact?.customerId && result) {
				logger.log(`Chat possui contato com cliente vinculado. Customer ID: ${chat.contact.customerId}`);

				logger.log(
					`Iniciando processo de fidelização. FIDELIZARCOTACAO: ${result?.FIDELIZARCOTACAO}, EVENDA: ${result?.EVENDA}`
				);

				const customer = await instancesService.executeQuery<Customer[]>(chat.instance, FETCH_CUSTOMERS_QUERY, [
					[chat.contact.customerId]
				]);

				if (windowTarget && !customer[0]) throw new ClosedChatScheduleError();
				if (customer[0] && user) {
					logger.log(
						`Cliente encontrado no banco de dados: ${customer[0].RAZAO} (ID: ${customer[0].CODIGO})`
					);
					await this.handleInpulseFidelization(
						chat.contact!,
						customer[0],
						chat,
						result,
						user.LOGIN,
						scheduleDate,
						guardedSchedule,
						windowTarget,
						review
					);
					logger.log(`Fidelização processada com sucesso`);
				} else {
					logger.log(`Aviso: Cliente não encontrado na base de dados para ID: ${chat.contact.customerId}`);
				}
			} else {
				logger.log(`Chat sem contato ou cliente vinculado. Pulando fidelização`);
			}

			logger.log(
				`Bot de satisfação não será acionado. Instance: ${chat.instance}, WHATS_ACAO: ${result?.WHATS_ACAO}`
			);

			logger.success(`Chat finalizado com sucesso. Chat ID: ${chat.id}`);
			return review?.pending ? { repurchasePending: true } : undefined;
		} catch (err) {
			logger.log(`Erro durante a finalização do chat: ${err instanceof Error ? err.message : String(err)}`);
			logger.log(`Stack trace: ${err instanceof Error ? err.stack : "N/A"}`);
			logger.failed(err);
			if (chatFinished && guardedSchedule && !guardedSchedule.confirmed && !(err instanceof HolidayScheduleError)) {
				throw new HolidayScheduleError("CHAT_FINISHED_SCHEDULE_UNCONFIRMED");
			}
			if (chatFinished && windowTarget) throw new ClosedChatScheduleError();
			throw err;
		}
	}

	public async handleInpulseFidelization(
		contact: WppContact,
		customer: Customer,
		chat: WppChat,
		result: InpulseResult,
		userLogin: string,
		scheduleDate?: Date | null,
		guardedSchedule?: GuardedCrmSchedule,
		windowTarget?: ScheduleTarget,
		review?: ChatReturnReview
	) {
		const logger = new ProcessingLogger(
			chat.instance,
			"fidelization",
			`customer_${customer.CODIGO}_chat_${chat.id}_${Date.now()}`,
			{ customerId: customer.CODIGO, chatId: chat.id, resultId: result.CODIGO }
		);

		try {
			logger.log(`Iniciando processamento de fidelização`);
			logger.log(`FIDELIZARCOTACAO: ${result.FIDELIZARCOTACAO}, UserId válido: ${(chat.userId || 0) > 0}`);
			logger.log(`Buscando última campanha para customer ${customer.CODIGO}`);
			const lastCampaign = await this.getLastInpulseSchedule(chat.instance, customer.CODIGO);

			if (windowTarget && (!lastCampaign || lastCampaign.CODIGO !== windowTarget.scheduleId ||
				chat.userId !== windowTarget.operatorId || customer.CODIGO !== windowTarget.customerId ||
				(lastCampaign.OPERADOR ?? null) !== windowTarget.expectedOperatorId ||
				(lastCampaign.originalDate?.replace(" ", "T") ?? null) !== windowTarget.expectedScheduledAt ||
				(lastCampaign.CONCLUIDO === "SIM") !== windowTarget.expectedCompleted))
				throw new ConflictError("A conversa foi finalizada, mas a agenda mudou. Confira a Monitoria.");

			if (!lastCampaign) {
				logger.log(`Aviso: Nenhuma campanha encontrada para customer ${customer.CODIGO}`);
				return;
			}

			await this.createHistoricoCli(lastCampaign, chat, contact, result, userLogin);

			if (result.FIDELIZARCOTACAO !== "SIM" || !((chat.userId || 0) > 0)) {
				logger.log(`Fidelização não necessária. Finalizando`);
				return;
			}

			logger.log(`Campanha encontrada. Código: ${lastCampaign.CODIGO}, Concluído: ${lastCampaign.CONCLUIDO}`);

			logger.log(`Criando histórico do cliente`);

			logger.log(`Histórico criado com sucesso`);

			if (lastCampaign.OPERADOR == -2) {
				logger.log(`Operador da campanha é -2. Finalizando sem agendar`);
				return;
			}

			logger.log(`Calculando nova data de agendamento baseado no código de ação: ${result.COD_ACAO}`);
			const newScheduleDate = review?.enabled ? null : await this.getScheduleDate(result, scheduleDate);

			// A concurrent change after preview must never turn a non-scheduling result into
			// an unreviewed CRM write. The previous date remains in force until approval.
			if (crmRepurchaseEnabled(chat.instance) && !review && (newScheduleDate || lastCampaign.CONCLUIDO !== "NAO"))
				throw new ClosedChatScheduleError();
			if (review?.enabled) {
				const receipt = await reviewChatReturn(chat.instance, "chatWrite", review.command);
				review.pending = receipt.pending;
				if (guardedSchedule) guardedSchedule.confirmed = true;
			} else if (crmWindowEnabled(chat.instance) && result.COD_ACAO === 2) {
				if (!windowTarget) throw new ClosedChatScheduleError();
				await writeCrmWindow(chat.instance, windowTarget);
				if (guardedSchedule) guardedSchedule.confirmed = true;
			} else if (lastCampaign.CONCLUIDO == "NAO") {
				logger.log(`Atualizando campanha para cliente ${customer.CODIGO}. Novo operador: ${chat.userId}.`);

				const params: Array<any> = [chat.userId];
				let updateQuery = `UPDATE campanhas_clientes SET OPERADOR = ?, FIDELIZA = 'S'`;

				if (newScheduleDate instanceof Date) {
					logger.log(
						`Nova data de agendamento calculada: ${newScheduleDate.toISOString()}. Atualizando campanha com nova data.`
					);
					updateQuery = updateQuery + `, DT_AGENDAMENTO = ?`;
					params.push(guardedSchedule?.at ?? formatDateForMySQL(newScheduleDate));
				}

				updateQuery = updateQuery + ` WHERE CODIGO = ?`;
				params.push(lastCampaign.CODIGO);

				if (guardedSchedule) {
					await writeCrmScheduleWithHolidayGuard(chat.instance, `${updateQuery} AND`, params, guardedSchedule.at);
					guardedSchedule.confirmed = true;
				} else {
					await instancesService.executeQuery(chat.instance, updateQuery, params);
				}
				logger.log(`Campanha atualizada com sucesso`);
			} else {
				const thirtyDaysLater = new Date();
				thirtyDaysLater.setDate(thirtyDaysLater.getDate() + 30);

				const insertQueryKeys = {
					CLIENTE: contact.customerId,
					CAMPANHA: lastCampaign.CAMPANHA,
					AGENDA: 0,
					DT_AGENDAMENTO: guardedSchedule?.at ?? formatDateForMySQL(newScheduleDate || thirtyDaysLater),
					CONCLUIDO: "NAO",
					FONE1: lastCampaign.FONE1,
					FONE2: lastCampaign.FONE2,
					FONE3: lastCampaign.FONE3,
					ORDEM: lastCampaign.ORDEM,
					FIDELIZA: "S",
					OPERADOR: chat.userId
				};

				const columns = Object.keys(insertQueryKeys);
				const insertQuery = `INSERT INTO campanhas_clientes (${columns.join(", ")})`;
				const placeholders = columns.map(() => "?").join(", ");
				const insertValues = Object.values(insertQueryKeys);

				if (guardedSchedule) {
					await writeCrmScheduleWithHolidayGuard(chat.instance, `${insertQuery} SELECT ${placeholders} FROM DUAL WHERE`, insertValues, guardedSchedule.at);
					guardedSchedule.confirmed = true;
				} else {
					await instancesService.executeQuery(chat.instance, `${insertQuery} VALUES (${placeholders})`, insertValues);
				}
				logger.log(`Nova campanha criada com sucesso`);
			}

			if (result.FIDELIZARCOTACAO === "SIM") {
				logger.log(`Criando fidelizações para a campanha`);
				await this.createFidelizacoes(chat, contact, result, lastCampaign);
				logger.log(`Fidelizações criadas com sucesso`);
			}

			logger.success(`Fidelização processada com sucesso`);
		} catch (err) {
			logger.log(`Erro durante fidelização: ${err instanceof Error ? err.message : String(err)}`);
			logger.failed(err);
			throw err;
		}
	}

	private async getScheduleDate(result: InpulseResult, scheduleDate?: Date | null) {
		const now = new Date();
		switch (result.COD_ACAO) {
			case 2:
				return scheduleDate || null;
			case 3:
				now.setMinutes(now.getMinutes() + 20);
				return now;
			case 4:
				now.setMonth(now.getMonth() + 1);
				return now;
			case 5:
				now.setMonth(now.getMonth() + 6);
				return now;
			case 11:
				now.setDate(now.getDate() + 1);
				return now;
			case 12:
				now.setDate(now.getDate() + 7);
				return now;
			case 13:
				now.setMonth(now.getMonth() + 3);
				return now;
			case 15:
				now.setMonth(now.getMonth() + 2);
				return now;
			case 16:
				now.setFullYear(now.getFullYear() + 1);
				return now;
			case 18:
				now.setHours(now.getHours() + 1);
				return now;
			case 19:
				now.setDate(now.getDate() + 2);
				return now;
			case 20:
				now.setDate(now.getDate() + 40);
				return now;
			default:
				return null;
		}
	}

	private async getLastInpulseSchedule(instance: string, customerId: number) {
		const query = crmWindowEnabled(instance) || crmRepurchaseEnabled(instance)
			? "SELECT cc.*, CAST(cc.DT_AGENDAMENTO AS CHAR) AS originalDate FROM campanhas_clientes cc WHERE cc.CLIENTE = ? ORDER BY cc.CODIGO DESC LIMIT 1"
			: "SELECT * FROM campanhas_clientes cc WHERE cc.CLIENTE = ? ORDER BY cc.CODIGO DESC LIMIT 1";
		const lastCampaign = await instancesService.executeQuery<Array<CustomerSchedule & { originalDate?: string | null }>>(instance, query, [customerId]);

		return lastCampaign[0] || null;
	}

	private async createHistoricoCli(
		lastIS: CustomerSchedule,
		chat: WppChat,
		contact: WppContact,
		result: InpulseResult,
		userLogin: string
	) {
		const logger = new ProcessingLogger(
			chat.instance,
			"historico-cli",
			`campaign_${lastIS.CODIGO}_chat_${chat.id}_${Date.now()}`,
			{ campaignCode: lastIS.CODIGO, chatId: chat.id }
		);

		try {
			logger.log(`Criando registro de histórico do cliente`);
			logger.log(`Campanha: ${lastIS.CAMPANHA}, Resultado: ${result.NOME}, Telefone: ${contact.phone}`);

			const campanha = await instancesService.executeQuery<any>(
				chat.instance,
				"SELECT * FROM campanhas WHERE CODIGO = ?",
				[lastIS.CAMPANHA]
			);

			if (!campanha || !campanha[0]) {
				logger.log(
					`Aviso: Campanha não encontrada para código ${lastIS.CAMPANHA}. Pulando criação de histórico.`
				);
				return null;
			}

			const ATIVO_RECEP = chat.type === "ACTIVE" ? "ATIVO" : "RECEP";
			const data = formatDateForMySQL(chat.finishedAt || new Date());
			const dto = {
				CAMPANHA: campanha[0]["NOME"],
				ATIVO_RECEP: ATIVO_RECEP,
				OPERADOR: userLogin,
				DATAHORA_INICIO: data,
				DATAHORA_FIM: data,
				RESULTADO: result.CODIGO,
				TELEFONE: contact.phone,
				OBSERVACAO: `Atendimento via WhatsApp - Código: ${chat.id}`,
				CLIENTE: contact.customerId,
				CC_CODIGO: lastIS.CODIGO
			};
			const query = `INSERT INTO historico_cli (${Object.keys(dto).join(", ")}) VALUES (${Object.keys(dto)
				.map(() => "?")
				.join(", ")})`;

			logger.log(
				`Inserindo registro com dados: ATIVO_RECEP=${ATIVO_RECEP}, OPERADOR=${chat.userId}, RESULTADO=${result.CODIGO}`
			);
			const historicoCli = await instancesService.executeQuery(chat.instance, query, Object.values(dto));

			logger.log(`Histórico do cliente criado com sucesso`);
			logger.success(`Histórico criado`);
			return historicoCli;
		} catch (err) {
			logger.log(`Erro ao criar histórico do cliente: ${err instanceof Error ? err.message : String(err)}`);
			logger.failed(err);
			throw err;
		}
	}

	private async createFidelizacoes(
		chat: WppChat,
		contact: WppContact,
		result: InpulseResult,
		lastCampaign: CustomerSchedule
	) {
		const logger = new ProcessingLogger(
			chat.instance,
			"create-fidelizacoes",
			`campaign_${lastCampaign.CODIGO}_chat_${chat.id}_${Date.now()}`,
			{ campaignCode: lastCampaign.CODIGO, chatId: chat.id, quantity: result.QTDE_FIDELIZARCOTACAO }
		);

		try {
			logger.log(`Criando registros de fidelização`);
			logger.log(
				`Cliente: ${contact.customerId}, Quantidade: ${result.QTDE_FIDELIZARCOTACAO}, Campanha: ${lastCampaign.CODIGO}`
			);

			const insertQueryKeys = {
				cliente: contact.customerId,
				cc_codigo: lastCampaign.CODIGO,
				qtde_fidelizar: result.QTDE_FIDELIZARCOTACAO,
				dt_criacao: formatDateForMySQL(new Date()),
				operador_criacao: chat.userId
			};

			const insertQuery = `INSERT INTO fidelizacoes (${Object.keys(insertQueryKeys).join(", ")}) VALUES (${Object.keys(
				insertQueryKeys
			)
				.map(() => "?")
				.join(", ")})`;
			const insertValues = Object.values(insertQueryKeys);

			logger.log(`Executando query de inserção de fidelizações`);
			await instancesService.executeQuery(chat.instance, insertQuery, insertValues);

			logger.log(`Fidelizações criadas com sucesso`);
			logger.success(`Fidelizações criadas`);
		} catch (err) {
			logger.log(`Erro ao criar fidelizações: ${err instanceof Error ? err.message : String(err)}`);
			logger.failed(err);
			throw err;
		}
	}

	public async systemFinishChatById(chatId: number, reason: string, expectedChat?: Pick<WppChat, "instance" | "contactId" | "userId" | "sectorId">) {
		const logger = new ProcessingLogger("system", "system-finish-chat", `chat_${chatId}_${Date.now()}`, {
			chatId,
			reason
		});

		try {
			logger.log(`Iniciando finalização do chat pelo sistema. Chat ID: ${chatId}, Motivo: ${reason}`);

			logger.log(`Buscando chat no banco de dados`);
			const chat = expectedChat
				? await prismaService.wppChat.findFirst({ where: { id: chatId, ...expectedChat }, include: { contact: true } })
				: await prismaService.wppChat.findUnique({ where: { id: chatId }, include: { contact: true } });

			if (!chat) {
				logger.log(`Erro: Chat não encontrado. Chat ID: ${chatId}`);
				throw new Error("Chat not found");
			}

			logger.log(
				`Chat encontrado. Instance: ${chat.instance}, Setor: ${chat.sectorId}, Contato: ${chat.contact?.phone}`
			);

			if (chat.isFinished) {
				logger.log(`Chat já estava finalizado. Interrompendo`);
				return;
			}

			logger.log(`Chat ainda está ativo. Procedendo com a finalização`);

			await this.finishChatById(
				null,
				{ instance: chat.instance, userId: -1, sectorId: -1, role: "ADMIN", name: "SYSTEM" },
				chatId,
				-50,
				null,
				reason,
				...(expectedChat ? [{ expectedChat }] : [])
			);

			logger.success(`Chat finalizado pelo sistema com sucesso`);
		} catch (err) {
			logger.log(`Erro ao finalizar chat pelo sistema: ${err instanceof Error ? err.message : String(err)}`);
			logger.failed(err);
			throw err;
		}
	}

	public async sendTemplateAndWait(session: SessionData, contactId: number, template: SendTemplateData, monitor = false) {
		if (monitor) assertMonitorPeopleAdmin(session);
		if (!template?.template || !Number.isSafeInteger(session.userId) || session.userId <= 0) {
			throw new BadRequestError("Selecione um template para enviar e aguardar resposta.");
		}
		const { instance, sectorId } = session;
		const recipient = async () => {
			const contact = await prismaService.wppContact.findFirst({
				where: { id: contactId, instance, isDeleted: false, isBlocked: false,
					...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false }),
					...(monitor ? monitorPeopleContactWhere(session) : {}) },
				select: { phone: true, whatsappId: true }
			});
			if (!contact) throw new NotFoundError("Contato não encontrado ou indisponível para envio.");
			const address = contactsService.resolveContactAddress(contact);
			if (!address) throw new BadRequestError("Contato sem identificador WhatsApp para envio do template.");
			const sector = await prismaService.wppSector.findFirst({
				where: { id: sectorId, instance },
				select: { defaultClientId: true, clients: { where: { instance, type: "WABA", isActive: true }, select: { id: true } } }
			});
			const clientId = sector?.defaultClientId;
			if (!clientId || !sector.clients.some(item => item.id === clientId)) {
				throw new BadRequestError("Aguardar resposta requer um canal oficial da Meta ativo no setor.");
			}
			const client = whatsappService.getClient(clientId);
			if (!client || client.instance !== instance) throw new BadRequestError("Canal indisponível para envio.");
			await this.checkIfChatExistsOrThrow(instance, contactId);
			return { client, address };
		};
		const { client, address } = await recipient();
		const prepared = await whatsappService.prepareManualTemplate(client, template);
		if (!prepared) throw new BadRequestError("Aguardar resposta requer um canal oficial da Meta.");
		await whatsappService.sendTemplate(session, client.id, address, template, null, contactId, {
			waiting: true, prepared,
			beforeProviderSubmit: async () => {
				// The catalog lookup can take time. Recheck access, destination and live chat ownership just before submission.
				const current = await recipient();
				if (current.client !== client || current.address !== address) {
					throw new ConflictError("O contato ou o canal mudou. Reabra a seleção.");
				}
			}
		});
	}

	public async startChatByContactId(
		session: SessionData,
		token: string,
		contactId: number,
		template?: SendTemplateData,
		rawDestination?: unknown,
		expected?: { clientId: number; asSupervision: boolean },
		monitor = false
	) {
		if (monitor) assertMonitorPeopleAdmin(session);
		const monitoredContact = monitor ? monitorPeopleContactWhere(session) : null;
		const destination = parseChatStartDestination(rawDestination);
		if (destination?.type === "supervision" && session.role !== "ADMIN") {
			throw new UnauthorizedError("Seu perfil não permite iniciar um atendimento na supervisão.");
		}

		const process = new ProcessingLogger(
			session.instance,
			"start-chat",
			`${session.userId}-${contactId}_${Date.now()}`,
			{ session, contactId }
		);

		try {
			const contact = await prismaService.wppContact.findFirst({
				where: { id: contactId, instance: session.instance, isDeleted: false,
					...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false }), ...monitoredContact }
			});

			if (!contact) {
				throw new NotFoundError("Contato não encontrado.");
			}
			if (destination?.type === "wallet" && contact.isOnlyAdmin) {
				throw new BadRequestError("Contatos restritos à supervisão não podem ser encaminhados a uma carteira.");
			}

			await this.checkIfChatExistsOrThrow(session.instance, contact.id);

			const contactAddress = contactsService.resolveContactAddress(contact);
			const sector = await prismaService.wppSector.findFirst({
				where: { id: session.sectorId, instance: session.instance }
			});
			if (!sector?.defaultClientId) {
				throw new BadRequestError("Nenhum cliente WhatsApp padrão configurado para o setor do usuário.");
			}
			const client = whatsappService.getClient(sector.defaultClientId);
			if (!client || client.instance !== session.instance) {
				throw new BadRequestError("Nenhum cliente WhatsApp encontrado para o setor especificado.");
			}
			if (template && !contactAddress) {
				throw new BadRequestError("Contato sem identificador WhatsApp para envio do template.");
			}
			const prepared = template ? await whatsappService.prepareManualTemplate(client, template) : undefined;
			const profilePicture = !contactAvatarsEnabled(session.instance) && contactAddress
				? await whatsappService.getProfilePictureUrl(session.instance, contactAddress, client.id)
				: null;

			const walletId = destination?.type === "wallet" ? destination.walletId : null;
			const useSupervision = destination
				? destination.type === "supervision"
				: (await parametersService.getSessionParams(session))["start_chats_as_admin"] === "true";
			if (expected && (client.id !== expected.clientId || useSupervision !== expected.asSupervision)) {
				throw new ConflictError("O canal ou o destino da abertura mudou. Consulte o atendimento novamente.");
			}
			const userId = walletId !== null ? null : useSupervision ? -1 : session.userId;
			const usersService = getUsersClient();
			usersService.setAuth(token);
			const user = await usersService.getUserById(session.userId);

			const newChat = await chatUserPreferencesService.withUnreadAssignment(async (tx) => {
				const contacts = await tx.$queryRawUnsafe<{ id: number; is_deleted: number; is_only_admin: number }[]>(
					"SELECT id,is_deleted,is_only_admin FROM contacts WHERE instance=? AND id=? FOR UPDATE", session.instance, contactId
				);
				if (!contacts.length) throw new NotFoundError("Contato não encontrado.");
				if (expected && (Number(contacts[0]?.is_deleted) === 1 ||
					(session.role !== "ADMIN" && Number(contacts[0]?.is_only_admin) === 1))) {
					throw new NotFoundError("Contato não encontrado.");
				}
				if (monitoredContact && !await tx.wppContact.findFirst({ where: { id: contactId, ...monitoredContact }, select: { id: true } })) {
					throw new NotFoundError("Contato não encontrado.");
				}
				await this.checkIfChatExistsOrThrow(session.instance, contactId, tx);

				if (walletId !== null) await walletsService.requireAssignmentWallet(session, walletId, tx);
				const created = await tx.wppChat.create({
					data: {
						instance: session.instance,
						type: "ACTIVE",
						avatarUrl: profilePicture,
						userId,
						walletId,
						contactId,
						sectorId: session.sectorId,
						startedAt: new Date()
					},
					include: {
						contact: true,
						messages: { where: { contactId } }
					}
				});
				await recordChatOpening(tx, created, operatorActionActor(session));
				return created;
			}, { instance: session.instance, recipientId: userId, initiatorId: session.userId }, Prisma.TransactionIsolationLevel.ReadCommitted);
			scheduleContactAvatar(session.instance, client.id, contact);
			await this.syncChatToLocal(newChat);

			const message = `Atendimento iniciado por ${user.NOME}.`;
			try {
				await messagesDistributionService.addSystemMessage(newChat, message, true);
				if (template && contactAddress) {
					await whatsappService.sendTemplate(session, client.id, contactAddress, template, newChat.id, contactId, { prepared });
				}
			} finally {
				// A conversa já foi atribuída e pode ser recuperada pela sincronização da fila.
				await messagesDistributionService.notifyChatStarted(process, newChat).catch(() => {
					process.log("Atendimento gravado. A notificação de início não foi confirmada.");
				});
			}

			console.log(`[startChatByContactId] Chat ${newChat.id} finalizado com sucesso`);

			return newChat;
		} catch (err) {
			process.log("Erro ao iniciar o atendimento ");
			process.failed(err);
			console.error(`[startChatByContactId] Erro:`, err);
			throw err;
		}
	}

	public async systemStartNewChat({
		instance,
		sectorId,
		userId,
		agentId,
		contact,
		systemMessage,
		pendingSchedule
	}: SystemStartNewChatProps) {
		const process = new ProcessingLogger(instance, "system-start-chat", `system-${contact.id}-${Date.now()}`, {
			instance,
			contactId: contact.id
		});

		try {
			process.log(`Starting chat for contact ID ${contact.id} in instance ${instance}`);
			process.log("Checking if chat already exists...");
			await this.checkIfChatExistsOrThrow(instance, contact.id);
			process.log("No existing chat found, proceeding to create a new chat...");

			const contactAddress = contactsService.resolveContactAddress(contact);
			const profilePicture = !contactAvatarsEnabled(instance) && contactAddress
				? await whatsappService.getProfilePictureUrl(instance, contactAddress)
				: null;
			const newChat = await chatUserPreferencesService.withUnreadAssignment(async tx => {
				if (pendingSchedule) {
					await tx.$queryRawUnsafe("SELECT id FROM contacts WHERE instance=? AND id=? FOR UPDATE", instance, contact.id);
					await this.checkIfChatExistsOrThrow(instance, contact.id, tx);
				}
				const created = await tx.wppChat.create({
					data: {
						instance,
						type: "ACTIVE",
						avatarUrl: profilePicture,
						userId: userId ?? null,
						agentId: agentId ?? null,
						contactId: contact.id,
						sectorId: sectorId ?? null,
						startedAt: new Date()
					},
					include: {
						contact: true,
						messages: {
							where: {
								contactId: contact.id
							}
						}
					}
				});
				if (pendingSchedule) {
					// The return may have been rescheduled after the job listed due rows.
					await tx.wppSchedule.update({
						where: { ...pendingSchedule, instance, contactId: contact.id, AND: [{ chatId: null }] },
						data: { chatId: created.id }
					});
				}
				await recordChatOpening(tx, created, { source: "system" });
				return created;
			}, { instance, recipientId: userId }, pendingSchedule ? Prisma.TransactionIsolationLevel.ReadCommitted : undefined);
			if (contactAvatarsEnabled(instance) && newChat.sectorId != null) {
				void prismaService.wppSector.findFirst({
					where: { id: newChat.sectorId, instance },
					select: { defaultClientId: true }
				}).then(sector => {
					scheduleContactAvatar(instance, sector?.defaultClientId ?? null, contact);
				}).catch(() => {
					process.log("Falha ao consultar o canal padrão para atualizar a foto do contato.");
				});
			}
			process.log(`Chat created with ID ${newChat.id}`);

			await this.syncChatToLocal(newChat);

			const message = systemMessage || `Atendimento iniciado pelo sistema.`;
			await messagesDistributionService.addSystemMessage(newChat as WppChat, message, true);
			await messagesDistributionService.notifyChatStarted(process, newChat as WppChat);

			return newChat;
		} catch (err: any) {
			process.log("Erro ao iniciar o atendimento pelo sistema:" + err.message);
			process.failed(err);
			throw new Error("Erro ao iniciar o atendimento pelo sistema: " + err.message, { cause: err });
		}
	}

	public async ensureActiveChatForAgent({
		instance,
		contactId,
		agentId,
		systemMessage,
		sectorId,
		userId
	}: EnsureActiveChatForAgentProps) {
		const existingChat = await prismaService.wppChat.findFirst({
			where: {
				instance,
				contactId,
				isFinished: false
			}
		});

		if (existingChat) {
			return { chat: existingChat, existed: true };
		}

		const contact = await prismaService.wppContact.findFirst({
			where: {
				id: contactId,
				instance,
				isDeleted: false
			},
			include: { sectors: true } as any
		});

		if (!contact) {
			throw new BadRequestError("Contato não encontrado.");
		}

		const inferredSectorId =
			typeof sectorId === "number"
				? sectorId
				: (((contact as any).sectors?.[0]?.sectorId as number | undefined) ?? null);

		const newChat = await this.systemStartNewChat({
			instance,
			contact,
			sectorId: inferredSectorId,
			userId: userId ?? null,
			agentId: agentId ?? null,
			...(systemMessage !== undefined ? { systemMessage } : {})
		});

		return { chat: newChat, existed: false };
	}

	/**
	 * Transferência pedida pelo agente de IA, sem token de usuário: atribui o operador
	 * (mesmo em chat sem dono), tira o agente e o robô do chat e avisa as telas.
	 */
	public async transferChatByAgent(chatId: number, input: AgentTransferInput) {
		const { instance, agentId, userId } = input;
		const logger = new ProcessingLogger(instance, "agent-transfer", `chat_${chatId}_agent_${agentId}_${Date.now()}`, {
			chatId,
			agentId,
			userId
		});

		try {
			await requireTriageAgentOwner(chatId, input);
			const previousChat = await prismaService.wppChat.findFirst({
				where: { id: chatId, instance, isFinished: false }
			});

			if (!previousChat) {
				throw new NotFoundError("Chat não encontrado ou já finalizado.");
			}

			const userName = await this.findOperatorName(instance, userId, logger);

			const chat = await chatUserPreferencesService.withUnreadAssignment(async (tx) => {
				await requireTriageAgentOwner(chatId, input, undefined, tx);
				await cancelTriageTx(tx, previousChat);
				const updated = await tx.wppChat.updateMany({
					where: {
						id: chatId, instance, isFinished: false,
						...(input.triageRunId != null && { agentId, userId: null, walletId: null, botId: null })
					},
					data: { userId, agentId: null, botId: null }
				});
				if (!updated.count) throw new NotFoundError("Chat não encontrado ou já finalizado.");
				const nextChat = await tx.wppChat.findUniqueOrThrow({ where: { id: chatId } });
				await transferHistoryService.recordTransferInTransaction(tx, {
					previousChat,
					nextChat,
					source: "ai-agent",
					initiatedByUserId: null,
					reason: buildAgentTransferHistoryReason(agentId, input.reason)
				});
				return nextChat;
			}, { instance, recipientId: userId, chatId });
			logger.log(`Chat ${chat.id} atribuído ao operador ${userId} (antes: ${previousChat.userId ?? "sem dono"}).`);

			// A transferência já foi gravada: falhas daqui em diante só são registradas,
			// para o ai-service não tratar como transferência que não aconteceu.
			await this.runAfterAgentAction(logger, "sincronizar o chat no CRM", () => this.syncChatToLocal(chat));
			await this.runAfterAgentAction(logger, "gravar a mensagem de sistema", () =>
				messagesDistributionService.addSystemMessage(
					chat,
					buildAgentTransferMessage(input.agentName, agentId, userName, userId)
				)
			);
			await this.runAfterAgentAction(logger, "avisar as telas", async () => {
				await socketService.emit(SocketEventType.WppChatTransfer, `${instance}:chat:${chat.id}`, {
					chatId: chat.id
				});

				if (chat.sectorId !== null) {
					const monitorRoom: SocketServerMonitorRoom = `${instance}:${chat.sectorId}:monitor`;
					await socketService.emit(SocketEventType.WppChatStarted, monitorRoom, { chatId: chat.id });
				}

				const userRoom: SocketServerUserRoom = `${instance}:user:${userId}`;
				await socketService.emit(SocketEventType.WppChatStarted, userRoom, { chatId: chat.id });
			});

			const data = { chatId: chat.id, userId, userName };
			logger.success(data);

			return data;
		} catch (err) {
			logger.failed(err);
			throw err;
		}
	}

	/** Encerramento pedido pelo agente de IA, sem token de usuário (resultado padrão −50). */
	public async finishChatByAgent(chatId: number, input: AgentFinishInput) {
		const { instance, agentId } = input;
		await requireTriageAgentOwner(chatId, input);
		const chat = await prismaService.wppChat.findFirst({
			where: { id: chatId, instance }
		});

		if (!chat) {
			throw new NotFoundError("Chat não encontrado.");
		}

		await this.finishChatById(
			null,
			buildSyntheticSession(instance, chat.sectorId),
			chat.id,
			input.resultId ?? -50,
			null,
			input.reason ?? undefined,
			{
				systemMessage: buildAgentFinishMessage(input.agentName, agentId, input.reason),
				agentActor: { name: input.agentName ?? null },
				...(input.triageRunId != null && {
					expectedState: chatMutationState(chat),
					beforeMutation: (tx) => requireTriageAgentOwner(chatId, input, undefined, tx)
				})
			}
		);
	}

	/** Template disparado pelo agente de IA; a mensagem fica com agentId (não conta como resposta humana). */
	public async sendTemplateByAgent(chatId: number, input: AgentSendTemplateInput, authenticatedService = false) {
		const { instance, agentId } = input;
		const chat = await prismaService.wppChat.findFirst({
			where: { id: chatId, instance, isFinished: false },
			include: { contact: true, sector: true }
		});

		if (!chat) {
			throw new NotFoundError("Chat não encontrado ou já finalizado.");
		}

		const contactAddress = chat.contact ? contactsService.resolveContactAddress(chat.contact) : null;

		if (!chat.contact || !contactAddress) {
			throw new BadRequestError("Contato sem identificador WhatsApp para envio.");
		}

		const clientId = await this.resolveAgentClientId(chat, input.clientId);
		const beforeProviderSubmit = input.triageRunId == null ? undefined : () => requireTriageAgentOwner(chatId, input, clientId);
		await beforeProviderSubmit?.();

		if (!whatsappService.getClient(clientId)) {
			throw new BadRequestError("Client do WhatsApp não encontrado.");
		}

		if (!whatsappService.clientSupportsTemplates(clientId)) {
			throw new BadRequestError("Este canal não oferece templates.");
		}

		let templates: TemplateMessage[];

		try {
			templates = await whatsappService.getTemplates(clientId, instance, authenticatedService ? "automation" : "manual");
		} catch (error) {
			Logger.error(
				`[agent-send-template] Falha ao listar templates | instance=${instance} | clientId=${clientId}: ${sanitizeErrorMessage(error)}`
			);
			throw new BadRequestError("Não foi possível consultar os templates deste canal agora. Tente novamente em instantes.");
		}

		const templateName = input.templateName.trim();
		const templateLanguage = input.templateLanguage?.trim() || null;
		const template = (Array.isArray(templates) ? templates : []).find(
			(item) => item.name === templateName && (!templateLanguage || item.language === templateLanguage) &&
				(!input.templateId || (item.source === "waba" && item.raw?.id === input.templateId))
		);

		if (!template) {
			throw new NotFoundError(
				`Template “${templateName}”${templateLanguage ? ` (${templateLanguage})` : ""} não encontrado neste canal.`
			);
		}

		const variables = { ...input.templateVariables };
		if (template.source === "waba") {
			const bindings = (template as import("../adapters/template.adapter").WABATemplateMessage).variableSources;
			if (input.components.length) variables.bodyValues = input.components;
			else if (bindings?.length) variables.bodyValues = bindings.map(source => source === "manual" ? "" : input.templateVariables[source]);
			if (variables.bodyValues?.some(value => !value?.trim())) {
				throw new BadRequestError("Faltam valores para o corpo do template. Confira o mapeamento do agente.");
			}
		}
		try {
			await whatsappService.sendTemplate(
				buildSyntheticSession(instance, chat.sectorId),
				clientId,
				contactAddress,
				{ template, templateVariables: variables, components: input.components },
				chat.id,
				chat.contact.id,
				{ agentId, ...(beforeProviderSubmit && { beforeProviderSubmit }) }
			);
		} catch (error) {
			throw withoutErrorCause(error);
		}
	}

	/** Nome do operador no CRM do tenant; falha de consulta não impede a transferência (fica o código). */
	private async findOperatorName(instance: string, userId: number, logger: ProcessingLogger) {
		let rows: Array<{ NOME?: unknown }>;

		try {
			rows = await instancesService.executeQuery<Array<{ NOME?: unknown }>>(instance, FETCH_OPERATOR_NAME_QUERY, [
				userId
			]);
		} catch (error) {
			logger.log(`Nome do operador ${userId} indisponível (CRM): ${sanitizeErrorMessage(error)}`);
			return null;
		}

		if (!Array.isArray(rows)) {
			logger.log(`Resposta inesperada do CRM ao buscar o operador ${userId}; seguindo com o código.`);
			return null;
		}

		// Consulta respondida sem linha: o operador não existe neste tenant e o chat ficaria sem dono visível.
		if (rows.length === 0) {
			throw new BadRequestError(`Operador #${userId} não encontrado nesta empresa.`);
		}

		const name = rows[0]?.NOME;

		return typeof name === "string" && name.trim() ? name.trim() : null;
	}

	private async runAfterAgentAction(logger: ProcessingLogger, step: string, action: () => Promise<unknown>) {
		try {
			await action();
		} catch (error) {
			logger.log(`Falha ao ${step} depois da ação do agente: ${sanitizeErrorMessage(error)}`);
			Logger.error(`[agent-action] Falha ao ${step}: ${sanitizeErrorMessage(error)}`);
		}
	}

	private async checkIfChatExistsOrThrow(
		instance: string,
		contactId: number,
		db: Pick<Prisma.TransactionClient, "wppChat"> = prismaService
	) {
		const existingChat = await db.wppChat.findFirst({
			where: {
				instance,
				contactId,
				isFinished: false
			}
		});
		if (existingChat) {
			throw new ConflictError("Alguém já está atendendo esse contato!");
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

	public async syncChatToLocal(chat: WppChat) {
        if (tenantSqlEnabled()) return;
		try {
			const startedAt = this.formatDateForMySQL(chat.startedAt);
			const finishedAt = this.formatDateForMySQL(chat.finishedAt);

			const query = `
				INSERT INTO wpp_chats (
					id, original_id, instance, type, avatar_url, user_id, contact_id,
					sector_id, started_at, finished_at, finished_by,
					result_id, is_finished, is_schedule
				)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON DUPLICATE KEY UPDATE
					type = VALUES(type),
					avatar_url = VALUES(avatar_url),
					user_id = VALUES(user_id),
					contact_id = VALUES(contact_id),
					sector_id = VALUES(sector_id),
					started_at = VALUES(started_at),
					finished_at = VALUES(finished_at),
					finished_by = VALUES(finished_by),
					result_id = VALUES(result_id),
					is_finished = VALUES(is_finished),
					is_schedule = VALUES(is_schedule)
			`;

			await instancesService.executeQuery(chat.instance, query, [
				chat.id,
				chat.id,
				chat.instance,
				chat.type,
				chat.avatarUrl,
				chat.userId,
				chat.contactId,
				chat.sectorId,
				startedAt,
				finishedAt,
				chat.finishedBy,
				chat.resultId,
				chat.isFinished,
				chat.isSchedule
			]);
		} catch (error) {
			console.error("[syncChatToLocal] Erro ao sincronizar chat:", error);
			throw error;
		}
	}
}

export default new ChatsService();
