import { Request, Response, Router } from "express";
import { cachedDirectoryAvatars } from "../services/contact-avatar-routing.service";
import { BadRequestError, NotFoundError } from "@rgranatodutra/http-errors";
import isAuthenticated from "../middlewares/is-authenticated.middleware";
import isAdmin from "../middlewares/is-admin.middleware";
import protectedRead from "../middlewares/protected-read";
import onlyLocal from "../middlewares/only-local.middleware";
import contactsService, {
	ContactAlreadyExistsError,
	DeletedContactConflictError,
	ContactsFilters
} from "../services/contacts.service";
import contactActionRequestsService from "../services/contact-action-requests.service";
import ContactSearchService from "../services/contact-search.service";
import { parseContactCrmFilters, parseContactSalesFilters } from "../services/contact-sales-filters";
import { parseContactActivityFilter } from "../services/contact-activity-filter";
import { parseScheduleFilter } from "../services/contact-schedule-filter";
import parametersService, { CONTACT_APPROVAL_PARAMETERS } from "../services/parameters.service";
import { TRANSFER_FROM_CONTACT_SEARCH } from "../parameters/transfer-from-contact-search";
import { isTransferAllowedByTenant } from "../services/chat-sector-transfer";
import { parseCustomerProfileContact, parseCustomerProfileContactEdit } from "../services/contact-edit.contract";
import getCustomersClient, { findCustomerForContact } from "../services/customers.service";
import { readStartChatCards, type CardCustomer } from "../services/start-chat-cards/reader";
import database from "../services/prisma.service";
import instancesService from "../services/instances.service";
import walletsService from "../services/wallets.service";
import positiveResourceId from "../utils/positive-resource-id";
import { assertMonitorPeopleAdmin, monitorPeopleCustomerAllowed } from "../services/monitor/monitor-people-scope";

async function requireProfileCustomer(req: Request, customerId: number, monitor = false) {
	if (monitor) assertMonitorPeopleAdmin(req.session);
	const customer = await findCustomerForContact(req.headers.authorization || "", customerId);
	if (!customer || (monitor && !monitorPeopleCustomerAllowed(req.session, customer.SETOR))) {
		throw new NotFoundError("Cliente não encontrado ou sem acesso.");
	}
	return customer;
}

async function profileCustomerId(req: Request, monitor = false) {
	const customerId = positiveResourceId(req.params["id"]);
	await requireProfileCustomer(req, customerId, monitor);
	return customerId;
}

class ContactsController {
	constructor(public readonly router: Router) {
		this.router.get("/api/whatsapp/customer/:id/contacts", isAuthenticated, protectedRead("contacts.customer", this.getCustomerContacts));
		this.router.post("/api/whatsapp/customer/:id/contacts", isAuthenticated, this.createCustomerProfileContact);
		this.router.put("/api/whatsapp/customer/:id/contacts/:contactId", isAuthenticated, this.updateCustomerProfileContact);
		this.router.delete("/api/whatsapp/customer/:id/contacts/:contactId", isAuthenticated, this.unlinkCustomerProfileContact);
		this.router.get("/api/whatsapp/contacts/customer", isAuthenticated, protectedRead("contacts.search", this.getContactsWithCustomer));
		this.router.post("/api/internal/whatsapp/contacts/customer", onlyLocal, this.getInternalContactsWithCustomer);
		this.router.get("/api/whatsapp/contacts", isAuthenticated, protectedRead("contacts.list", this.getContacts));
		this.router.get("/api/whatsapp/contacts/deleted", isAuthenticated, isAdmin, protectedRead("contacts.deleted", this.getDeletedContacts));
		this.router.get("/api/whatsapp/contacts/start-chat-cards", isAuthenticated, (_req, res, next) => {
			res.setHeader("Cache-Control", "private, no-store");
			next();
		}, protectedRead("contacts.start-chat-cards", this.getStartChatCards));
		this.router.get("/api/whatsapp/contacts/:contactId", isAuthenticated, protectedRead("contacts.detail", this.getContactDetail));
		this.router.post("/api/whatsapp/customers/:id/contacts", isAuthenticated, this.createContact);
		this.router.post("/api/whatsapp/contacts", isAuthenticated, this.createContact);
		this.router.post("/api/whatsapp/contacts/:contactId/reactivate", isAuthenticated, this.reactivateContact);
		this.router.post("/api/whatsapp/contacts/:contactId/sectors", isAuthenticated, this.addSectorToContact);
		this.router.put("/api/whatsapp/contacts/:contactId", isAuthenticated, this.updateContact);
		this.router.delete("/api/whatsapp/contacts/:contactId", isAuthenticated, this.deleteContact);
	}

	private async addSectorToContact(req: Request, res: Response) {
		const contactId = Number(req.params["contactId"]);
		const sectorId = req.body?.sectorId;

		if (!sectorId) {
			res.status(400).send({ message: "sectorId is required" });
			return;
		}

		const contact = await contactsService.addSectorToContact(req.session, contactId, sectorId);

		res.status(200).send({
			message: "Sector added to contact successfully!",
			data: contact
		});
	}

	private async getCustomerContacts(req: Request) {
		if (req.query["profile"] === "true") {
			const monitor = req.query["monitor"] === "true";
			return contactsService.getCustomerProfileContacts(req.session, await profileCustomerId(req, monitor), monitor);
		}
		const data = await contactsService.getCustomerContacts(req.session.instance, Number(req.params["id"]));

		return {
			message: "Chats retrieved successfully!",
			data
		};
	}

	private async createCustomerProfileContact(req: Request, res: Response) {
		const { name, phone, monitor } = parseCustomerProfileContact(req.body);
		const customerId = positiveResourceId(req.params["id"]);
		const customer = await requireProfileCustomer(req, customerId, monitor);
		try {
			const data = await contactsService.createCustomerProfileContact(req.session, customerId, name, phone,
				monitor ? { crmSectorId: customer.SETOR } : undefined);
			res.status(200).send({ message: "Contato de WhatsApp adicionado ao cliente.", data });
		} catch (error) {
			if (!(error instanceof ContactAlreadyExistsError) && !(error instanceof DeletedContactConflictError)) throw error;
			res.status(409).send({
				message: "Este número já tem um cadastro indisponível para vincular nesta ficha.",
				code: "CONTACT_ALREADY_EXISTS"
			});
		}
	}

	private async updateCustomerProfileContact(req: Request, res: Response) {
		const contactId = positiveResourceId(req.params["contactId"]);
		const name = parseCustomerProfileContactEdit(req.body);
		const data = await contactsService.updateCustomerProfileContact(req.session, await profileCustomerId(req), contactId, name);
		res.status(200).send({ message: "Contato de WhatsApp atualizado.", data });
	}

	private async unlinkCustomerProfileContact(req: Request, res: Response) {
		const contactId = positiveResourceId(req.params["contactId"]);
		const data = await contactsService.unlinkCustomerProfileContact(req.session, await profileCustomerId(req), contactId);
		res.status(200).send({ message: "Contato de WhatsApp desvinculado do cliente.", data });
	}

	private async getContacts(req: Request) {
		const data = await contactsService.getContacts(req.session.instance);

		return {
			message: "Chats retrieved successfully!",
			data
		};
	}

	private async getContactDetail(req: Request) {
		const data = await contactsService.getContactDetail(req.session, req.params["contactId"]);
		return { message: "Contact retrieved successfully.", data };
	}

	private async getStartChatCards(req: Request) {
		const { session } = req;
		return readStartChatCards(session, req.query, {
			whatsapp: async <T>(sql: string, params: unknown[]) => database.$queryRawUnsafe<T[]>(sql, ...params),
			crm: <T>(sql: string, params: unknown[]) => instancesService.executeQuery<T[]>(session.instance, sql, params, { timeoutMs: 6000 }),
			wallets: async () => (await walletsService.getUserWallets(session)).map(wallet => wallet.id),
			customers: async customerIds => {
				const client = getCustomersClient();
				client.setAuth((req.headers.authorization ?? "").replace(/^Bearer\s+/i, ""));
				const result = await client.ax.post<{ data: CardCustomer[] }>("/api/customers/search/matches",
					{ customerIds, filters: {} }, { timeout: 6000 });
				const rows = result.data?.data;
				if (!Array.isArray(rows) || rows.some(row => !row || !customerIds.includes(row.CODIGO)))
					throw new Error("Resposta inválida na consulta de clientes.");
				return rows;
			}
		});
	}

	private async getContactsWithCustomer(req: Request) {
		const monitor = req.query["monitor"] === "true";
		if (monitor) assertMonitorPeopleAdmin(req.session);
		const sales = parseContactSalesFilters(req.query);
		const crm = parseContactCrmFilters(req.query);
		const activity = parseContactActivityFilter(req.query, req.session);
		const schedule = parseScheduleFilter(req.query, req.session);
		const parseNumberList = (value: string | undefined) => {
			if (!value) {
				return null;
			}

			const parsed = value
				.split(",")
				.map((item) => Number(item))
				.filter((item) => !Number.isNaN(item));

			return parsed.length ? parsed : null;
		};

		const idParam = req.query["id"] as string | undefined;
		const id = idParam ? Number(idParam) : null;
		const ids = parseNumberList(req.query["ids"] as string | undefined);
		const customerIds = parseNumberList(req.query["customerIds"] as string | undefined);
		const sectorIdsParam = req.query["sectorIds"] as string | undefined;
		const sectorIds = sectorIdsParam
			? sectorIdsParam
					.split(",")
					.map((id) => Number(id))
					.filter((id) => !Number.isNaN(id))
			: null;

		const page = req.query["page"] ? Number(req.query["page"]) : 1;
		const perPage = req.query["perPage"] ? Number(req.query["perPage"]) : 20;

		const filters: ContactsFilters = {
			ids,
			id,
			name: (req.query["name"] as string) || null,
			phone: (req.query["phone"] as string) || null,
			customerIds,
			customerId: req.query["customerId"] ? Number(req.query["customerId"]) : null,
			customerErp: (req.query["customerErp"] as string) || null,
			customerCnpj: (req.query["customerCnpj"] as string) || null,
			customerName: (req.query["customerName"] as string) || null,
			hasCustomer: activity?.hasCustomer ?? null,
			sectorIds,
			purchaseStatus:
				req.query["purchaseStatus"] === "with_purchases" || req.query["purchaseStatus"] === "without_purchases"
					? req.query["purchaseStatus"]
					: null,
			purchaseFrom: (req.query["purchaseFrom"] as string) || null,
			purchaseTo: (req.query["purchaseTo"] as string) || null,
			campaignIds: parseNumberList(req.query["campaignIds"] as string | undefined),
			segmentIds: parseNumberList(req.query["segmentIds"] as string | undefined),
			registeredFrom: (req.query["registeredFrom"] as string) || null,
			registeredTo: (req.query["registeredTo"] as string) || null,
			loyaltyOperatorIds: parseNumberList(req.query["loyaltyOperatorIds"] as string | undefined),
			page,
			perPage
		};

		// Check if local sync is enabled via parameter
		const parameters = await parametersService.getSessionParams(req.session);
		const useLocalSync = parameters["use_local_contacts_sync"] === "true";

		let result;
		if (monitor) {
			if ((idParam === undefined) === (req.query["customerId"] === undefined)) {
				throw new BadRequestError("Selecione um contato ou cliente da Monitoria.");
			}
			const direct = idParam === undefined
				? { customerId: positiveResourceId(req.query["customerId"]) }
				: { id: positiveResourceId(idParam) };
			const customer = direct.customerId === undefined ? undefined : await requireProfileCustomer(req, direct.customerId, true);
			const directory = new ContactSearchService(req.headers.authorization || "");
			const pagination = { page: positiveResourceId(req.query["page"] ?? 1), perPage: positiveResourceId(req.query["perPage"] ?? 20) };
			result = await directory.search(req.session.instance, direct, pagination, { session: req.session, ...(customer ? { customer } : {}) });
		} else if (sales || crm || activity || schedule) {
			// Both the directory and local sync must apply all CRM criteria before pagination.
			const search = new ContactSearchService(req.headers["authorization"] || "");
			result = await search.searchForSales(req.session, filters, { page, perPage }, sales, crm, {
				activity, schedule,
				wallets: async () => (await walletsService.getUserWallets(req.session)).map(wallet => wallet.id)
			});
		} else if (useLocalSync) {
			// Use local sync method
			result = await contactsService.getContactsWithCustomerLocally(req.session.instance, filters);
		} else {
			const token = req.headers["authorization"] || "";
			const contactSearchService = new ContactSearchService(token);

			result = await contactSearchService.search(req.session.instance, filters, { page, perPage });
		}

		const canTransfer = isTransferAllowedByTenant(req.session) &&
			(req.session.role === "ADMIN" || parameters[TRANSFER_FROM_CONTACT_SEARCH] === "true");
		const avatars = await cachedDirectoryAvatars(req.session, result.data.map(contact => contact.id));
		const resBody = {
			message: "Contacts retrieved successfully!",
			...result,
			canTransfer,
			data: result.data.map(({ activeChatId, ...contact }) => {
				const hideActiveChat = "activeChatVisible" in contact && contact.activeChatVisible === false;
				if ("activeChatVisible" in contact) delete contact.activeChatVisible;
				return {
					...contact,
					...(avatars ? { avatarUrl: avatars.get(contact.id) ?? null } : {}),
					hasActiveChat: activeChatId != null,
					...(canTransfer && !hideActiveChat ? { activeChatId } : {})
				};
			})
		};
		return resBody;
	}

	private async getInternalContactsWithCustomer(req: Request, res: Response) {
		const body = (req.body ?? {}) as Record<string, unknown>;
		const instance = typeof body["instance"] === "string" ? body["instance"].trim() : "";

		if (!instance) {
			res.status(400).send({ message: "instance is required" });
			return;
		}

		const parseNumberArray = (value: unknown) => {
			if (!Array.isArray(value)) {
				return null;
			}

			const parsed = value.map((item) => Number(item)).filter((item) => Number.isInteger(item) && item > 0);

			return parsed.length ? Array.from(new Set(parsed)) : null;
		};

		const phones = Array.isArray(body["phones"])
			? body["phones"].map((item) => String(item).replace(/\D/g, "")).filter((item) => item.length > 0)
			: null;

		const page = Number(body["page"] ?? 1);
		const perPage = Number(body["perPage"] ?? 20);

		const result = await contactsService.getContactsWithCustomerLocally(instance, {
			ids: parseNumberArray(body["ids"]),
			id: typeof body["id"] === "number" ? body["id"] : null,
			name: typeof body["name"] === "string" ? body["name"] : null,
			phone: typeof body["phone"] === "string" ? body["phone"] : null,
			phones,
			customerIds: parseNumberArray(body["customerIds"]),
			customerId: typeof body["customerId"] === "number" ? body["customerId"] : null,
			customerErp: typeof body["customerErp"] === "string" ? body["customerErp"] : null,
			customerCnpj: typeof body["customerCnpj"] === "string" ? body["customerCnpj"] : null,
			customerName: typeof body["customerName"] === "string" ? body["customerName"] : null,
			hasCustomer: typeof body["hasCustomer"] === "boolean" ? body["hasCustomer"] : null,
			sectorIds: parseNumberArray(body["sectorIds"]),
			purchaseStatus:
				body["purchaseStatus"] === "with_purchases" || body["purchaseStatus"] === "without_purchases"
					? body["purchaseStatus"]
					: null,
			purchaseFrom: typeof body["purchaseFrom"] === "string" ? body["purchaseFrom"] : null,
			purchaseTo: typeof body["purchaseTo"] === "string" ? body["purchaseTo"] : null,
			campaignIds: parseNumberArray(body["campaignIds"]),
			segmentIds: parseNumberArray(body["segmentIds"]),
			registeredFrom: typeof body["registeredFrom"] === "string" ? body["registeredFrom"] : null,
			registeredTo: typeof body["registeredTo"] === "string" ? body["registeredTo"] : null,
			loyaltyOperatorIds: parseNumberArray(body["loyaltyOperatorIds"]),
			page: Number.isInteger(page) && page > 0 ? page : 1,
			perPage: Number.isInteger(perPage) && perPage > 0 ? perPage : 20
		});

		res.status(200).send({
			message: "Contacts retrieved successfully!",
			...result
		});
	}

	private async createContact(req: Request, res: Response) {
		const customerId = req.params["id"] ? Number(req.params["id"]) : undefined;
		const { name, phone, sectorIds, overwriteExisting } = req.body;

		// sectorIds is optional and should be an array of numbers when provided
		const parsedSectorIds = Array.isArray(sectorIds) ? sectorIds.map((s: any) => Number(s)) : undefined;

		let contact;
		try {
			contact = await contactsService.createContact(
				req.session.instance,
				name,
				phone,
				customerId,
				parsedSectorIds,
				overwriteExisting === true
			);
		} catch (error) {
			if (error instanceof ContactAlreadyExistsError || error instanceof DeletedContactConflictError) {
				const requiresSupervisorApproval =
					error.isDeleted === true && req.session.role !== "ADMIN"
						? await parametersService.getInstanceBooleanParam(
								req.session.instance,
								CONTACT_APPROVAL_PARAMETERS.reactivation,
								false
							)
						: false;
				const token = req.headers["authorization"] || "";
				const contactSearchService = new ContactSearchService(token);
				const existingContact = await contactSearchService.getContactSummary(
					req.session.instance,
					error.contactId
				);
				const linkedCustomerId = existingContact?.customerId;
				const customerName = existingContact?.customer?.RAZAO?.trim() ||
					existingContact?.customer?.FANTASIA?.trim();
				const message = existingContact
					? linkedCustomerId && linkedCustomerId > 0
						? `Este número já está cadastrado no cliente ${customerName ? `${customerName} (código ${linkedCustomerId})` : `de código ${linkedCustomerId}`}.`
						: "Este número já está cadastrado e não está vinculado a um cliente."
					: error.message;
				res.status(409).send({
					message,
					code: "CONTACT_ALREADY_EXISTS",
					existingContact,
					requiresSupervisorApproval
				});
				return;
			}
			throw error;
		}

		res.status(200).send({
			message: "Contact created successfully!",
			data: contact
		});
	}

	private async getDeletedContacts(req: Request) {
		const page = Number(req.query["page"] ?? 1);
		const perPage = Number(req.query["perPage"] ?? 20);
		const result = await contactsService.getDeletedContacts(req.session.instance, page, perPage);
		const token = req.headers["authorization"] || "";
		const contactSearchService = new ContactSearchService(token);
		const data = await contactSearchService.enrichContacts(req.session.instance, result.contacts);

		return {
			message: "Contatos desativados carregados com sucesso!",
			data,
			pagination: result.pagination
		};
	}

	private async reactivateContact(req: Request, res: Response) {
		const contactId = Number(req.params["contactId"]);
		const result = await contactActionRequestsService.process(
			req.session,
			contactId,
			"REACTIVATE",
			{
				name: req.body?.name,
				customerId: req.body?.customerId,
				sectorIds: req.body?.sectorIds
			},
			req.headers["authorization"] || ""
		);

		res.status(result.outcome === "REQUESTED" ? 202 : 200).send({
			message:
				result.outcome === "REQUESTED"
					? "Solicitação enviada ao supervisor!"
					: "Contato reativado com sucesso!",
			data: result
		});
	}

	private async updateContact(req: Request, res: Response) {
		const contactId = Number(req.params["contactId"]);
		if (!req.body || typeof req.body !== "object" || Array.isArray(req.body)) {
			res.status(400).send({ message: "Dados do contato inválidos." });
			return;
		}
		const { sectorIds, ...updateData } = req.body;

		const updatedContact = await contactsService.updateContactWrapper(
			req.session,
			contactId,
			updateData,
			sectorIds
		);

		res.status(200).send({
			message: "Contact updated successfully!",
			data: updatedContact
		});
	}

	private async deleteContact(req: Request, res: Response) {
		const contactId = Number(req.params["contactId"]);
		const result = await contactActionRequestsService.process(
			req.session,
			contactId,
			"DELETE",
			undefined,
			req.headers["authorization"] || ""
		);

		res.status(result.outcome === "REQUESTED" ? 202 : 200).send({
			message:
				result.outcome === "REQUESTED" ? "Solicitação enviada ao supervisor!" : "Contact deleted successfully!",
			data: result
		});
	}
}

export default new ContactsController(Router());
