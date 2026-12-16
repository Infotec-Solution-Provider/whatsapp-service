import { Customer, CustomersClient, SessionData, UsersClient } from "../sdk-local";
import { Logger } from "@in.pulse-crm/utils";
import { Prisma, type WppContact } from "@prisma/client";
import { BadRequestError, InternalServerError, UnauthenticatedError, UnauthorizedError } from "@rgranatodutra/http-errors";
import axios from "axios";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { PaginationHelper } from "../utils/pagination-helper";
import type { ContactSalesFilters } from "./contact-sales-filters";
import getCustomersClient from "./customers.service";
import prismaService from "./prisma.service";
import getUsersClient from "./users.service";
import { monitorPeopleContactWhere, monitorPeopleSector } from "./monitor/monitor-people-scope";

// ============================================================================
// Types
// ============================================================================

export interface ContactSearchFilters {
	ids?: number[] | null;
	id?: number | null;
	name?: string | null;
	phone?: string | null;
	customerIds?: number[] | null;
	customerId?: number | null;
	customerErp?: string | null;
	customerCnpj?: string | null;
	customerName?: string | null;
	hasCustomer?: boolean | null;
	sectorIds?: number[] | null;
	purchaseStatus?: "with_purchases" | "without_purchases" | null;
	purchaseFrom?: string | null;
	purchaseTo?: string | null;
	campaignIds?: number[] | null;
	segmentIds?: number[] | null;
	registeredFrom?: string | null;
	registeredTo?: string | null;
	loyaltyOperatorIds?: number[] | null;
}

export interface PaginationParams {
	page: number;
	perPage: number;
}

export interface PaginatedResult<T> {
	data: T[];
	pagination: {
		page: number;
		perPage: number;
		total: number;
		totalPages: number;
		hasNext: boolean;
		hasPrev: boolean;
	};
}

export interface EnrichedContact {
	id: number;
	instance: string;
	name: string;
	phone: string;
	customerId: number | null;
	isDeleted: boolean;
	sectors?: { sectorId: number }[];
	customer: Customer | null;
	chatingWith: string | null;
	activeChatId: number | null;
	activeChatVisible?: false;
}

// ============================================================================
// Query Builder - Constrói condições Prisma de forma composável
// ============================================================================

class ContactQueryBuilder {
	private conditions: Prisma.WppContactWhereInput[] = [];

	constructor(instance: string) {
		// Condições base sempre aplicadas
		this.conditions.push({ instance, isDeleted: false });
	}

	withId(id: number | null | undefined): this {
		if (typeof id === "number" && Number.isFinite(id)) {
			this.conditions.push({ id });
		}
		return this;
	}

	withIds(ids: number[] | null | undefined): this {
		if (ids && ids.length > 0) {
			this.conditions.push({ id: { in: ids } });
		}
		return this;
	}

	withName(name: string | null | undefined): this {
		const trimmed = name?.trim();
		if (trimmed) {
			this.conditions.push({ name: { contains: trimmed } });
		}
		return this;
	}

	withPhone(phone: string | null | undefined): this {
		const digits = phone?.replace(/\D/g, "");
		if (digits) {
			this.conditions.push({ phone: { contains: digits } });
		}
		return this;
	}

	withCustomerId(customerId: number | null | undefined): this {
		if (typeof customerId === "number" && Number.isFinite(customerId)) {
			this.conditions.push({ customerId });
		}
		return this;
	}

	withCustomerIds(customerIds: number[]): this {
		if (customerIds.length > 0) {
			this.conditions.push({ customerId: { in: customerIds } });
		}
		return this;
	}

	withHasCustomer(hasCustomer: boolean | null | undefined): this {
		if (hasCustomer === true) {
			this.conditions.push({ customerId: { not: null } });
		} else if (hasCustomer === false) {
			this.conditions.push({ customerId: null });
		}
		return this;
	}

	withSectors(sectorIds: number[] | null | undefined): this {
		if (sectorIds && sectorIds.length > 0) {
			this.conditions.push({
				sectors: { some: { sectorId: { in: sectorIds } } }
			} as Prisma.WppContactWhereInput);
		}
		return this;
	}

	build(): Prisma.WppContactWhereInput {
		if (this.conditions.length === 1) {
			return this.conditions[0]!;
		}
		return { AND: this.conditions };
	}
}

// ============================================================================
// Customer Search - Busca IDs de clientes por filtros externos
// ============================================================================

class CustomerSearcher {
	constructor(private readonly customersService: CustomersClient) {}

	async searchByFilters(filters: ContactSearchFilters): Promise<number[] | null> {
		const hasFilters = !!(
			filters.customerErp ||
			filters.customerCnpj ||
			filters.customerName ||
			filters.purchaseStatus ||
			filters.purchaseFrom ||
			filters.purchaseTo ||
			filters.campaignIds?.length ||
			filters.segmentIds?.length ||
			filters.registeredFrom ||
			filters.registeredTo ||
			filters.loyaltyOperatorIds?.length
		);
		if (!hasFilters) {
			return null; // Null significa "sem filtro de cliente"
		}

		const ids = new Set<number>();

		const perPage = 100;
		const requestFilters: Record<string, string> = {
			perPage: String(perPage),
			...(filters.customerErp?.trim() ? { COD_ERP: filters.customerErp.trim() } : {}),
			...(filters.customerCnpj?.trim() ? { CPF_CNPJ: filters.customerCnpj.replace(/\D/g, "") } : {}),
			...(filters.customerName?.trim() ? { RAZAO: filters.customerName.trim() } : {}),
			...(filters.purchaseStatus ? { purchaseStatus: filters.purchaseStatus } : {}),
			...(filters.purchaseFrom ? { purchaseFrom: filters.purchaseFrom } : {}),
			...(filters.purchaseTo ? { purchaseTo: filters.purchaseTo } : {}),
			...(filters.campaignIds?.length ? { campaignIds: filters.campaignIds.join(",") } : {}),
			...(filters.segmentIds?.length ? { segmentIds: filters.segmentIds.join(",") } : {}),
			...(filters.registeredFrom ? { registeredFrom: filters.registeredFrom } : {}),
			...(filters.registeredTo ? { registeredTo: filters.registeredTo } : {}),
			...(filters.loyaltyOperatorIds?.length ? { loyaltyOperatorIds: filters.loyaltyOperatorIds.join(",") } : {})
		};

		for (let page = 1; ; page++) {
			const response = await this.customersService.getCustomers({
				...requestFilters,
				page: String(page)
			});

			this.extractCustomerIds(response.data, ids);
			const totalRows = Number(response.page?.totalRows ?? response.data?.length ?? 0);
			if (page * perPage >= totalRows || !response.data?.length) break;
		}

		return Array.from(ids);
	}

	private extractCustomerIds(data: any[] | undefined, ids: Set<number>): void {
		(data || []).forEach((c: any) => {
			if (typeof c?.CODIGO === "number" && Number.isFinite(c.CODIGO)) {
				ids.add(c.CODIGO);
			}
		});
	}
}

// ============================================================================
// Contact Enricher - Enriquece contatos com dados de cliente e chat
// ============================================================================

class ContactEnricher {
	private instance: string;

	constructor(
		instance: string,
		private readonly customersService: CustomersClient,
		private readonly usersService: UsersClient
	) {
		this.instance = instance;
	}

	async enrich(contacts: any[], matchedCustomers?: Map<number, Customer>, monitor?: { sectorId: number | null }): Promise<EnrichedContact[]> {
		if (contacts.length === 0) return [];

		const customerIds = this.extractUniqueCustomerIds(contacts);

		// Busca paralela de chats e clientes
		const [chats, customersMap] = await Promise.all([
			this.fetchActiveChats(contacts.map((contact) => contact.id), !!matchedCustomers || !!monitor, monitor?.sectorId != null),
			matchedCustomers ?? this.fetchCustomers(customerIds)
		]);

		const chatsMap = this.buildChatsMap(chats);

		// Enriquece cada contato
		return Promise.all(contacts.map((contact) => this.enrichContact(contact, customersMap, chatsMap, monitor?.sectorId ?? null)));
	}

	private extractUniqueCustomerIds(contacts: any[]): number[] {
		const ids = new Set<number>();
		contacts.forEach((c) => {
			if (typeof c.customerId === "number" && Number.isFinite(c.customerId)) {
				ids.add(c.customerId);
			}
		});
		return Array.from(ids);
	}

	private async fetchActiveChats(contactIds: number[], required = false, includeSector = false): Promise<any[]> {
		try {
			return await prismaService.wppChat.findMany({
				where: { instance: this.instance, isFinished: false, contactId: { in: contactIds } },
				select: { id: true, contactId: true, userId: true, ...(includeSector ? { sectorId: true } : {}) },
				// buildChatsMap keeps the last entry: newest active chat wins.
				orderBy: { id: "asc" }
			});
		} catch (error) {
			if (required) throw error;
			return [];
		}
	}

	private async fetchCustomers(customerIds: number[]): Promise<Map<number, Customer>> {
		const result = new Map<number, Customer>();
		const batchSize = 100;
		for (let offset = 0; offset < customerIds.length; offset += batchSize) {
			const batch = customerIds.slice(offset, offset + batchSize);
			try {
				const response = await this.customersService.ax.post<{ data: Customer[] }>(
					"/api/customers/search/matches", { customerIds: batch, filters: {} }, { timeout: 15_000 }
				);
				const requested = new Set(batch);
				for (const customer of response.data.data) {
					if (requested.has(customer.CODIGO)) result.set(customer.CODIGO, customer);
				}
			} catch (error) {
				const cause = error instanceof Error && error.cause ? error.cause : error;
				if (axios.isAxiosError(cause) && [404, 405].includes(cause.response?.status ?? 0)) {
					return this.fetchLegacyCustomers(customerIds);
				}
				Logger.debug(`[ContactEnricher] Erro ao buscar clientes: ${error}`);
			}
		}
		return result;
	}

	private async fetchLegacyCustomers(customerIds: number[]): Promise<Map<number, Customer>> {
		const result = new Map<number, Customer>();

		const batchSize = 10;

		for (let i = 0; i < customerIds.length; i += batchSize) {
			const batch = customerIds.slice(i, i + batchSize);

			await Promise.all(
				batch.map(async (id) => {
					try {
						const resp = await this.customersService.getCustomers({
							CODIGO: id.toString(),
							perPage: "1"
						});

						const customer = resp?.data?.[0];
						if (customer?.CODIGO === id) {
							result.set(id, customer);
						}
					} catch (err) {
						Logger.debug(`[ContactEnricher] Erro ao buscar cliente ${id}: ${err}`);
					}
				})
			);
		}

		return result;
	}

	private buildChatsMap(chats: any[]): Map<number, any> {
		return new Map(chats.map((chat) => [chat.contactId, chat]));
	}

	private async enrichContact(
		contact: any,
		customersMap: Map<number, Customer>,
		chatsMap: Map<number, any>,
		monitorSectorId: number | null
	): Promise<EnrichedContact> {
		const customer = contact.customerId ? (customersMap.get(contact.customerId) ?? null) : null;
		const hiddenCustomer = monitorSectorId !== null && Number(customer?.SETOR) !== monitorSectorId;
		const chat = chatsMap.get(contact.id);
		const hiddenChat = chat && monitorSectorId !== null && chat.sectorId !== monitorSectorId;
		const chatingWith = hiddenChat ? null : await this.resolveChatingWith(chat);

		return {
			...contact,
			...(hiddenCustomer ? { customerId: null } : {}),
			customer: hiddenCustomer ? null : customer,
			chatingWith,
			activeChatId: chat?.id ?? null,
			...(hiddenChat ? { activeChatVisible: false } : {})
		};
	}

	private async resolveChatingWith(chat: any): Promise<string | null> {
		if (!chat?.userId) return null;

		try {
			const user = await this.usersService.getUserById(chat.userId);
			return user?.NOME || "Supervisão";
		} catch {
			return "Supervisão";
		}
	}
}

// ============================================================================
// Contact Search Service - Serviço principal de busca
// ============================================================================

class ContactSearchService {
	private customersService: CustomersClient;
	private usersService: UsersClient;

	constructor(token: string) {
		const normalized = token.replace(/^Bearer\s+/i, "");
		this.customersService = getCustomersClient();
		this.usersService = getUsersClient();
		this.customersService.setAuth(normalized);
		this.usersService.setAuth(normalized);
	}

	async enrichContacts(instance: string, contacts: any[]): Promise<EnrichedContact[]> {
		if (contacts.length === 0) {
			return [];
		}

		const enricher = new ContactEnricher(instance, this.customersService, this.usersService);
		return enricher.enrich(contacts);
	}

	async getContactSummary(instance: string, contactId: number): Promise<EnrichedContact | null> {
		const contact = await prismaService.wppContact.findFirst({
			where: { id: contactId, instance },
			include: { sectors: true } as any
		});
		if (!contact) {
			return null;
		}

		const [summary] = await this.enrichContacts(instance, [contact]);
		return summary ?? null;
	}

	private async loadPageSectors(contacts: WppContact[]) {
		if (contacts.length === 0) return [];
		const links = await prismaService.wppContactSector.findMany({
			where: { contactId: { in: contacts.map(contact => contact.id) } },
		});
		const sectors = new Map<number, typeof links>();
		for (const link of links) {
			const entries = sectors.get(link.contactId) ?? [];
			entries.push(link);
			sectors.set(link.contactId, entries);
		}
		return contacts.map(contact => ({ ...contact, sectors: sectors.get(contact.id) ?? [] }));
	}

	async searchForSales(session: SessionData, filters: ContactSearchFilters, pagination: PaginationParams,
		sales: ContactSalesFilters): Promise<PaginatedResult<EnrichedContact>> {
		const { page, perPage } = pagination;
		if (![page, perPage].every(Number.isSafeInteger) || page < 1 || perPage < 1 || perPage > 100 ||
			!Number.isSafeInteger((page - 1) * perPage) || filters.hasCustomer === false) {
			throw new BadRequestError("Filtros ou paginação inválidos.");
		}
		const { instance } = session;
		const where = new ContactQueryBuilder(instance).withId(filters.id).withIds(filters.ids)
			.withName(filters.name).withPhone(filters.phone).withSectors(filters.sectorIds)
			.withCustomerId(filters.customerId).withCustomerIds(filters.customerIds ?? []).build();
		const eligible: Prisma.WppContactWhereInput = {
			isBlocked: false, customerId: { not: null }, ...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false }),
			OR: [{ whatsappId: null }, { NOT: { whatsappId: { endsWith: "@g.us" } } }],
		};
		const crmFilters = {
			...(filters.customerErp ? { COD_ERP: filters.customerErp } : {}),
			...(filters.customerCnpj ? { CPF_CNPJ: filters.customerCnpj } : {}),
			...(filters.purchaseStatus ? { purchaseStatus: filters.purchaseStatus } : {}),
			...(filters.purchaseFrom ? { purchaseFrom: filters.purchaseFrom } : {}),
			...(filters.purchaseTo ? { purchaseTo: filters.purchaseTo } : {}),
			...(filters.registeredFrom ? { registeredFrom: filters.registeredFrom } : {}),
			...(filters.registeredTo ? { registeredTo: filters.registeredTo } : {}),
			...(filters.campaignIds?.length ? { campaignIds: filters.campaignIds.join(",") } : {}),
			...(filters.segmentIds?.length ? { segmentIds: filters.segmentIds.join(",") } : {}),
			...(filters.loyaltyOperatorIds?.length ? { loyaltyOperatorIds: filters.loyaltyOperatorIds.join(",") } : {}),
		};
		const deadline = Date.now() + 15_000;
		const unavailable = () => new InternalServerError("Não foi possível aplicar os filtros de venda. Tente novamente.");
		const match = async (customerIds: number[]) => {
			const timeout = deadline - Date.now();
			if (timeout <= 0) throw unavailable();
			try {
				const response = await this.customersService.ax.post<{ data: Customer[] }>("/api/customers/search/matches", {
					customerIds, filters: crmFilters, sales: { ...sales, customerName: filters.customerName || undefined },
				}, { timeout });
				const customers = response.data.data;
				const requested = new Set(customerIds);
				if (!Array.isArray(customers) || customers.some(customer => !requested.has(customer.CODIGO))) throw unavailable();
				return new Map(customers.map(customer => [customer.CODIGO, customer]));
			} catch (error) {
				const cause = error instanceof Error && error.cause ? error.cause : error;
				if (axios.isAxiosError(cause)) {
					if (cause.response?.status === 400) throw new BadRequestError("Filtros de venda inválidos.");
					if (cause.response?.status === 401) throw new UnauthenticatedError("Sessão expirada ao consultar clientes.");
					if (cause.response?.status === 403) throw new UnauthorizedError("Sem acesso aos filtros de venda selecionados.");
				}
				throw unavailable();
			}
		};
		// Validate the CRM permission before counting, even for an empty contact list.
		await match([]);
		return withDatabaseTenant(instance, async () => {
			const offset = PaginationHelper.calculateOffset(page, perPage);
			const results: WppContact[] = [];
			const customers = new Map<number, Customer>();
			let total = 0;
			let before: number | undefined;
			const batchSize = 100;
			for (;;) {
				if (Date.now() >= deadline) throw unavailable();
				const batch: WppContact[] = await prismaService.wppContact.findMany({
					where: { AND: [where, eligible, ...(before === undefined ? [] : [{ id: { lt: before } }])] },
					orderBy: { id: "desc" }, take: batchSize,
				});
				if (!batch.length) break;
				const usable = batch.filter(contact => contact.customerId !== null && /\d/.test(contact.phone ?? ""));
				const ids = [...new Set(usable.map(contact => contact.customerId!))];
				const matched = ids.length ? await match(ids) : new Map<number, Customer>();
				for (const contact of usable) {
					const customer = matched.get(contact.customerId!);
					if (!customer) continue;
					if (total++ < offset || results.length >= perPage) continue;
					results.push(contact);
					customers.set(customer.CODIGO, customer);
				}
				if (batch.length < batchSize) break;
				before = batch[batch.length - 1]!.id;
			}
			const pageContacts = await this.loadPageSectors(results);
			const data = await new ContactEnricher(instance, this.customersService, this.usersService).enrich(pageContacts, customers);
			return { data, pagination: PaginationHelper.buildPaginationResponse(page, perPage, total) };
		});
	}

	async search(
		instance: string,
		filters: ContactSearchFilters,
		pagination: PaginationParams,
		monitor?: { session: SessionData; customer?: Customer }
	): Promise<PaginatedResult<EnrichedContact>> {
		const page = Math.max(1, pagination.page);
		const perPage = Math.max(1, Math.min(100, pagination.perPage));

		// 1. Busca IDs de clientes se houver filtros de cliente
		const customerSearcher = new CustomerSearcher(this.customersService);
		const matchedCustomerIds = await customerSearcher.searchByFilters(filters);

		// Se buscou por filtros de cliente mas não encontrou nenhum, retorna vazio
		if (matchedCustomerIds !== null && matchedCustomerIds.length === 0) {
			return this.emptyResult(page, perPage);
		}

		// 2. Constrói query de contatos
		const queryBuilder = new ContactQueryBuilder(instance)
			.withIds(filters.ids)
			.withId(filters.id)
			.withName(filters.name)
			.withPhone(filters.phone)
			.withSectors(filters.sectorIds);

		// Aplica filtros de cliente de forma combinada
		if (filters.customerIds && filters.customerIds.length > 0) {
			queryBuilder.withCustomerIds(filters.customerIds);
		} else if (matchedCustomerIds !== null) {
			queryBuilder.withCustomerIds(matchedCustomerIds);
		}
		if (filters.customerId !== null && filters.customerId !== undefined) {
			queryBuilder.withCustomerId(filters.customerId);
		}
		if (filters.hasCustomer !== null && filters.hasCustomer !== undefined) {
			queryBuilder.withHasCustomer(filters.hasCustomer);
		}

		const contactFilters = queryBuilder.build();
		const whereConditions = monitor ? { AND: [contactFilters, monitorPeopleContactWhere(monitor.session)] } : contactFilters;
		// 3. Executa busca no banco
		const total = await prismaService.wppContact.count({ where: whereConditions });
		const contacts = await prismaService.wppContact.findMany({
			where: whereConditions,
			skip: (page - 1) * perPage,
			take: perPage,
			orderBy: { id: "desc" }
		});

		if (contacts.length === 0) {
			return this.emptyResult(page, perPage);
		}

		// 4. Enriquece contatos com dados de cliente e chat
		const enricher = new ContactEnricher(instance, this.customersService, this.usersService);
		const pageContacts = await this.loadPageSectors(contacts);
		const visibleCustomer = monitor?.customer ? new Map([[monitor.customer.CODIGO, monitor.customer]]) : undefined;
		const enrichedContacts = await enricher.enrich(pageContacts, visibleCustomer, monitor ? { sectorId: monitorPeopleSector(monitor.session) } : undefined);
		const totalPages = Math.ceil(total / perPage);

		return {
			data: enrichedContacts,
			pagination: {
				page,
				perPage,
				total,
				totalPages,
				hasNext: page < totalPages,
				hasPrev: page > 1
			}
		};
	}

	private emptyResult(page: number, perPage: number): PaginatedResult<EnrichedContact> {
		return {
			data: [],
			pagination: {
				page,
				perPage,
				total: 0,
				totalPages: 0,
				hasNext: false,
				hasPrev: false
			}
		};
	}
}

export default ContactSearchService;
