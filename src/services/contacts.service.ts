import { tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { SessionData } from "../sdk-local";
import { Prisma, WppContact } from "@prisma/client";
import { BadRequestError, ConflictError, InternalServerError, NotFoundError, UnauthorizedError } from "@rgranatodutra/http-errors";
import { parseContactEdit, parseContactSectorIds } from "./contact-edit.contract";
import positiveResourceId from "../utils/positive-resource-id";
import { ContactMapper } from "../mappers/contact.mapper";
import { CustomerSchedule } from "../message-flow/base/base.step";
import { ContactQueryBuilder } from "../utils/contact-query-builder";
import { PaginationHelper } from "../utils/pagination-helper";
import { safeEncode } from "../utils/safe-encode";
import instancesService from "./instances.service";
import parametersService from "./parameters.service";
import prismaService from "./prisma.service";
import { placeholderContactName } from "../utils/incoming-contact-name";
import resolveContactIdentity, { contactPhoneAlternatives, normalizeContactPhone, registeredContactPhoneAlternatives } from "../utils/resolve-contact-identity";
import { findContactMergeTargetId, lockContactIdentities } from "./contact-identity-lock";
import { assertMonitorPeopleAdmin, monitorPeopleContactWhere, monitorPeopleCustomerAllowed, monitorPeopleSector } from "./monitor/monitor-people-scope";

interface ProfileRegistration {
	session: SessionData;
	requiredSectorId: number | null;
}

export interface ContactsFilters {
	ids?: number[] | null;
	id?: number | null;
	name: string | null;
	phone: string | null;
	phones?: string[] | null;
	customerIds?: number[] | null;
	customerId: number | null;
	customerErp: string | null;
	customerCnpj: string | null;
	customerName: string | null;
	hasCustomer: boolean | null;
	sectorIds: number[] | null;
	purchaseStatus?: "with_purchases" | "without_purchases" | null;
	purchaseFrom?: string | null;
	purchaseTo?: string | null;
	campaignIds?: number[] | null;
	segmentIds?: number[] | null;
	registeredFrom?: string | null;
	registeredTo?: string | null;
	loyaltyOperatorIds?: number[] | null;
	page: number;
	perPage: number;
}

export class ContactAlreadyExistsError extends Error {
	constructor(
		public readonly contactId: number,
		public readonly isDeleted: boolean
	) {
		super("Este número já está cadastrado.");
		this.name = "ContactAlreadyExistsError";
	}
}

export class DeletedContactConflictError extends Error {
	public readonly isDeleted = true;

	constructor(public readonly contactId: number) {
		super("Este contato está desativado e precisa de aprovação para ser reativado.");
		this.name = "DeletedContactConflictError";
	}
}

class ContactsService {
	private async enrichIncomingName(contact: WppContact, name: string): Promise<WppContact> {
		const replacement = placeholderContactName(contact, name);
		if (!replacement || contact.isDeleted) return contact;
		const { count } = await prismaService.wppContact.updateMany({
			where: { id: contact.id, instance: contact.instance, isDeleted: false,
				name: contact.name, phone: contact.phone, whatsappId: contact.whatsappId },
			data: { name: replacement }
		});
		const current = await prismaService.wppContact.findFirst({ where: { id: contact.id, instance: contact.instance } });
		if (!current) return contact;
		if (count === 1) await this.syncContactToLocal(current, false, 3000);
		return current;
	}

	private normalizeWhatsappId(whatsappId?: string | null): string | null {
		const identifier = whatsappId?.trim().replace(/^me:/, "");
		return identifier?.replace(/@(?:c\.us|s\.whatsapp\.net)$/i, "").toLowerCase() || null;
	}

	public resolveContactAddress(contact: Pick<WppContact, "phone" | "whatsappId">): string | null {
		return this.normalizeWhatsappId(contact.whatsappId)?.split("@")[0] || normalizeContactPhone(contact.phone);
	}

	private async contactIdentityTransaction<T>(
		instance: string, phones: string[], whatsappIds: string[], operation: (tx: Prisma.TransactionClient) => Promise<T>,
	): Promise<T> {
		return withDatabaseTenant(instance, () => prismaService.$transaction(async tx => {
			await lockContactIdentities(tx, instance, phones, whatsappIds, true);
			return operation(tx);
		}, { isolationLevel: "ReadCommitted" }));
	}

	private async redirectedContact(
		db: Prisma.TransactionClient, instance: string, source: Parameters<typeof findContactMergeTargetId>[2],
	): Promise<WppContact | null> {
		const targetId = await findContactMergeTargetId(db, instance, source);
		if (targetId === null) return null;
		const contact = await db.wppContact.findFirst({ where: { id: targetId, instance, isDeleted: false } });
		if (!contact) throw new ConflictError("O cadastro que recebeu a mescla está indisponível.");
		return contact;
	}

	public async resolveContactForMessage(instance: string, contactId: number): Promise<WppContact | null> {
		const contact = await prismaService.wppContact.findFirst({ where: { id: contactId, instance } });
		if (contact && !contact.isDeleted) return contact;
		return withDatabaseTenant(instance, () => this.redirectedContact(prismaService, instance, { contactId }));
	}

	private async resolveIdentity(
		db: Prisma.TransactionClient, instance: string, phone: string | null, whatsappId: string | null,
		allowPhoneVariants = true,
	): Promise<WppContact | null> {
		if (whatsappId) {
			const exact = await db.wppContact.findFirst({ where: { instance, whatsappId } });
			if (exact) return exact;
		}
		const redirected = await this.redirectedContact(db, instance, { phone, whatsappId });
		if (redirected) return redirected;
		if (phone) {
			const exact = await db.wppContact.findFirst({ where: { instance, phone } });
			if (exact) return exact;
		}
		if (whatsappId?.endsWith("@lid") && !phone) {
			// Older imports stored the numeric LID without its suffix. A contact
			// whose phone is known must match by that phone or by an explicit LID.
			return db.wppContact.findFirst({ where: { instance, phone: null, whatsappId: whatsappId.slice(0, -4) } });
		}
		if (!allowPhoneVariants || !phone || contactPhoneAlternatives(phone).length === 1) return null;
		const variants = contactPhoneAlternatives(phone).slice(1);
		const candidates = await db.wppContact.findMany({
			where: { instance, OR: [{ phone: { in: variants } }, { whatsappId: { in: variants } }] },
			take: 2,
		});
		if (candidates.length > 1) throw new ConflictError("Há dois cadastros possíveis para esta identidade.");
		const alternate = candidates[0];
		if (alternate?.whatsappId && whatsappId &&
			this.normalizeWhatsappId(alternate.whatsappId) !== whatsappId) {
			throw new ConflictError("O telefone tem uma variante cadastrada com outra identidade de WhatsApp. Revise os cadastros.");
		}
		return alternate ?? null;
	}

	public async findContactByAddress(instance: string, identifier: string, exactProviderAddress = false) {
		const identity = resolveContactIdentity(identifier);
		const phone = exactProviderAddress ? identity.phone : normalizeContactPhone(identity.phone);
		const whatsappId = this.normalizeWhatsappId(identity.whatsappId);
		if (!phone && !whatsappId) return null;
		const contact = await withDatabaseTenant(instance, () =>
			this.resolveIdentity(prismaService, instance, phone, whatsappId, !exactProviderAddress)
		);
		if (exactProviderAddress) return contact;
		return contact && !contact.isDeleted ? contact : null;
	}

	public async getOrCreateContact(
		instance: string, name: string, phone?: string | null, whatsappId?: string | null, strictIdentity = false,
	) {
		// Providers already send an international address without the leading +.
		const normalizedPhone = whatsappId && phone ? phone.replace(/\D/g, "") || null : normalizeContactPhone(phone);
		const normalizedWhatsappId = this.normalizeWhatsappId(whatsappId ?? phone) ?? normalizedPhone;
		if (!normalizedPhone && !normalizedWhatsappId) {
			throw new BadRequestError("Não foi possível identificar o contato sem telefone ou whatsappId.");
		}

		const result = await this.contactIdentityTransaction(instance, normalizedPhone ? [normalizedPhone] : [],
			normalizedWhatsappId ? [normalizedWhatsappId] : [], async tx => {
				// The integration that requests strict identity binds by the
				// provider's exact address, never by the Brazilian alternate.
				if (strictIdentity && normalizedPhone && normalizedWhatsappId) {
					const redirected = await this.redirectedContact(tx, instance, {
						phone: normalizedPhone, whatsappId: normalizedWhatsappId
					});
					const contact = redirected ?? await tx.wppContact.upsert({
						where: { instance_phone: { instance, phone: normalizedPhone } },
						create: { instance, name, phone: normalizedPhone, whatsappId: normalizedWhatsappId },
						update: {}
					});
					if (contact.isDeleted) throw new DeletedContactConflictError(contact.id);
					return { contact, sync: false, enrich: false };
				}
				const contact = await this.resolveIdentity(tx, instance, normalizedPhone, normalizedWhatsappId);
				if (contact?.isDeleted) throw new DeletedContactConflictError(contact.id);

				const data: Prisma.WppContactUpdateInput = {};
				if (contact && !contact.whatsappId && normalizedWhatsappId) data.whatsappId = normalizedWhatsappId;
				if (contact && !contact.phone && normalizedPhone) {
					const registered = await tx.wppContact.findFirst({
						where: { instance, phone: { in: contactPhoneAlternatives(normalizedPhone) }, NOT: { id: contact.id } },
					});
					if (!registered) data.phone = normalizedPhone;
				}
				if (contact && Object.keys(data).length === 0) return { contact, sync: false, enrich: true };

				try {
					const persisted = contact
						? await tx.wppContact.update({ where: { instance, id: contact.id, isDeleted: false }, data })
						: await tx.wppContact.create({
							data: { instance, name, phone: normalizedPhone, whatsappId: normalizedWhatsappId },
						});
					return { contact: persisted, sync: true, enrich: Boolean(contact) };
				} catch (error) {
					if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
					const owner = await this.resolveIdentity(tx, instance, normalizedPhone, normalizedWhatsappId);
					if (owner?.isDeleted) throw new DeletedContactConflictError(owner.id);
					if (!owner) throw error;
					return { contact: owner, sync: false, enrich: true };
				}
			});
		if (result.sync) await this.syncContactToLocal(result.contact, false, 3000);
		return result.enrich ? this.enrichIncomingName(result.contact, name) : result.contact;
	}

	public async getContactsWithCustomerLocally(instance: string, filters: ContactsFilters) {
		const execute = <T>(sql: string, params: any[]): Promise<T> => tenantSqlEnabled()
			? withDatabaseTenant(instance, () => prismaService.$queryRawUnsafe<T>(sql
				.replace(/\bwpp_contacts\b/g, "contacts").replace(/\bwpp_chats\b/g, "chats")
				.replace(/\bwpp_contact_sectors\b/g, "(SELECT contactId AS contact_id, sectorId AS sector_id FROM contacts_sectors)"), ...params))
			: instancesService.executeQuery<T>(instance, sql, params);
		// Validate and normalize pagination parameters
		const { page, perPage } = PaginationHelper.validatePagination(filters.page, filters.perPage);

		// Build WHERE conditions and parameters
		const { conditions, params } = ContactQueryBuilder.buildWhereConditions(filters);
		const whereClause = conditions.join(" AND ");

		// Execute count query
		const countQuery = ContactQueryBuilder.buildCountQuery(whereClause);
		const countResult = await execute<Array<{ total: number }>>(countQuery, params);

		const total = countResult[0]?.total || 0;

		// Early return if no results
		if (total === 0) {
			return {
				data: [],
				pagination: PaginationHelper.buildEmptyResponse(page, perPage)
			};
		}

		// Execute data query with pagination
		const dataQuery = ContactQueryBuilder.buildDataQuery(whereClause, tenantSqlEnabled());
		const offset = PaginationHelper.calculateOffset(page, perPage);
		const dataQueryParams = [...params, perPage, offset];

		const contacts = await execute<any[]>(dataQuery, dataQueryParams);

		// Early return if query returned no results (shouldn't happen but safety check)
		if (contacts.length === 0) {
			return {
				data: [],
				pagination: PaginationHelper.buildEmptyResponse(page, perPage)
			};
		}

		// Map database rows to contact objects
		const mappedContacts = contacts.map((row) => ContactMapper.mapDatabaseRow(row, !tenantSqlEnabled()));

		return {
			data: mappedContacts,
			pagination: PaginationHelper.buildPaginationResponse(page, perPage, total)
		};
	}

	public async getCustomerContacts(instance: string, customerId: number) {
		const contacts = await prismaService.wppContact.findMany({
			where: {
				instance,
				customerId,
				isDeleted: false
			},
			include: {
				sectors: true
			} as any
		});

		return contacts;
	}

	public async getCustomerProfileContacts(session: SessionData, customerId: number, monitor = false) {
		if (monitor) assertMonitorPeopleAdmin(session);
		const parameters = await this.customerProfileContactParameters(session);
		const canManage = await this.canManageCustomerContacts(session, customerId, parameters);
		const contacts = await prismaService.wppContact.findMany({
			where: {
				instance: session.instance, customerId, isDeleted: false,
				...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false }),
				...(monitor ? monitorPeopleContactWhere(session) : {})
			},
			include: { sectors: true },
			orderBy: [{ name: "asc" }, { id: "asc" }]
		});
		return { data: contacts.filter(contact => !contact.whatsappId?.endsWith("@g.us")), canManage };
	}

	private async customerProfileContactParameters(session: SessionData) {
		const forbidden = () => new UnauthorizedError("Perfil sem acesso aos contatos de WhatsApp.");
		if (String(session.role) === "EXTERNO") throw forbidden();
		const parameters = await parametersService.getSessionParams(session);
		if (parameters["disable_contacts_crud"] === "true") throw forbidden();
		return parameters;
	}

	private async canManageCustomerContacts(session: SessionData, customerId: number, parameters: Record<string, string>) {
		if (session.role === "ADMIN" || parameters["update_only_own_contacts"] !== "true") return true;
		return (await this.fetchCustomerSchedule(session.instance, customerId))?.OPERADOR === session.userId;
	}

	private async assertCanManageCustomerContacts(session: SessionData, customerId: number) {
		const parameters = await this.customerProfileContactParameters(session);
		if (!await this.canManageCustomerContacts(session, customerId, parameters)) {
			throw new UnauthorizedError("Você não tem permissão para gerenciar os contatos de WhatsApp deste cliente.");
		}
	}

	public async createCustomerProfileContact(session: SessionData, customerId: number, name: string, phone: string, monitor?: { crmSectorId: number | null }) {
		if (monitor) {
			assertMonitorPeopleAdmin(session);
			if (!monitorPeopleCustomerAllowed(session, monitor.crmSectorId)) throw new NotFoundError("Cliente não encontrado ou sem acesso.");
		}
		await this.assertCanManageCustomerContacts(session, customerId);
		const requiredSectorId = monitor ? monitorPeopleSector(session) : null;
		let newSectorId = requiredSectorId;
		const crmSectorId = Number(monitor?.crmSectorId);
		if (monitor && session.instance === "nunes" && newSectorId === null && Number.isSafeInteger(crmSectorId) && crmSectorId > 0) {
			const sectors = await prismaService.wppSector.findMany({ where: { instance: session.instance, id: { in: [crmSectorId] } }, select: { id: true } });
			newSectorId = sectors[0]?.id ?? null;
		}
		return this.createContact(session.instance, name, phone, customerId, newSectorId === null ? undefined : [newSectorId], false, {
			session, requiredSectorId
		});
	}

	public async updateCustomerProfileContact(session: SessionData, customerId: number, contactId: number, name: string) {
		return this.changeCustomerProfileContact(session, customerId, contactId, { name });
	}

	public async unlinkCustomerProfileContact(session: SessionData, customerId: number, contactId: number) {
		return this.changeCustomerProfileContact(session, customerId, contactId, { customerId: null });
	}

	private async changeCustomerProfileContact(
		session: SessionData, customerId: number, contactId: number, data: { name: string } | { customerId: null }
	) {
		await this.assertCanManageCustomerContacts(session, customerId);
		const where = {
			id: contactId, instance: session.instance, customerId, isDeleted: false,
			...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false })
		};
		const existing = await prismaService.wppContact.findFirst({ where });
		if (!existing || existing.whatsappId?.endsWith("@g.us")) {
			throw new NotFoundError("Contato de WhatsApp não encontrado neste cliente.");
		}
		let contact;
		try {
			contact = await prismaService.wppContact.update({
				where: { ...where, whatsappId: existing.whatsappId, ...("name" in data ? { updatedAt: existing.updatedAt } : {}) },
				data,
				include: { sectors: true }
			});
		} catch (error) {
			if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
				throw new ConflictError("O contato mudou durante a operação. Atualize a lista para continuar.");
			}
			throw error;
		}
		await this.syncContactToLocal(contact);
		return contact;
	}

	public async getContacts(instance: string) {
		const contacts = await prismaService.wppContact.findMany({
			where: {
				instance,
				isDeleted: false
			},
			include: {
				sectors: true
			} as any
		});
		return contacts;
	}

	public async createContact(
		instance: string,
		name: string,
		phone: string,
		customerId?: number,
		sectorIds?: number[],
		overwriteExisting = false,
		profile?: ProfileRegistration
	) {
		sectorIds = parseContactSectorIds(sectorIds);
		const validPhone = profile ? phone : normalizeContactPhone(phone);
		if (!validPhone) {
			throw new BadRequestError("Informe o telefone do contato.");
		}
		const phones = profile ? registeredContactPhoneAlternatives(validPhone) : contactPhoneAlternatives(validPhone);
		const result = await this.contactIdentityTransaction(instance, phones, phones, async tx => {
			if (sectorIds !== undefined) await this.validateContactSectors(tx, instance, sectorIds);
			const include = { sectors: true } as const;
			const findExistingContact = async () => {
				const exact = await tx.wppContact.findFirst({ where: { instance, phone: validPhone }, include });
				if (exact) return exact;
				const redirectedId = await findContactMergeTargetId(tx, instance, { phone: validPhone, whatsappId: validPhone });
				if (redirectedId !== null) {
					const active = await tx.wppContact.findFirst({ where: { instance, id: redirectedId, isDeleted: false }, include });
					if (!active) throw new ConflictError("O cadastro que recebeu a mescla está indisponível.");
					return active;
				}
				const candidates = await tx.wppContact.findMany({
					where: { instance, OR: [{ phone: { in: phones } }, { whatsappId: { in: phones } }] },
					include, take: 2
				});
				if (candidates.length > 1) throw new ConflictError("Há dois cadastros possíveis para este telefone.");
				return candidates[0] ?? null;
			};

			const existing = await findExistingContact();
			if (existing) return this.reuseContactForRegistration(tx, existing, name, customerId, sectorIds, overwriteExisting, profile);
			try {
				const contact = await tx.wppContact.create({
					data: {
						instance, name, phone: validPhone, whatsappId: validPhone, customerId: customerId || null,
						...(sectorIds?.length ? { sectors: { create: sectorIds.map(sectorId => ({ sectorId })) } } : {}),
					},
					include
				});
				return { contact, sectorsToSync: sectorIds?.length ? sectorIds : undefined };
			} catch (error) {
				if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
				const concurrent = await findExistingContact();
				if (!concurrent) throw error;
				return this.reuseContactForRegistration(tx, concurrent, name, customerId, sectorIds, false, profile);
			}
		});
		await this.syncContactToLocal(result.contact);
		if (result.sectorsToSync) await this.syncContactSectorsToLocal(result.contact.id, instance, result.sectorsToSync);
		return result.contact;
	}

	private async reuseContactForRegistration(
		tx: Prisma.TransactionClient,
		contact: WppContact & { sectors: Array<{ sectorId: number }> },
		name: string,
		customerId: number | undefined,
		sectorIds: number[] | undefined,
		overwriteExisting: boolean,
		profile?: ProfileRegistration
	) {
		const permittedProfileContact = (entry: typeof contact) => !entry.isDeleted && !entry.whatsappId?.endsWith("@g.us") &&
			(profile?.session.role === "ADMIN" || !entry.isOnlyAdmin) &&
			(profile?.requiredSectorId == null || entry.sectors.some(sector => sector.sectorId === profile.requiredSectorId));
		if (profile) {
			if (!permittedProfileContact(contact)) {
				throw new ContactAlreadyExistsError(contact.id, contact.isDeleted);
			}
			if (contact.customerId === customerId) {
				return { contact, sectorsToSync: undefined };
			}
		}
		const requestedSectors = [...new Set(sectorIds ?? [])];
		const preservesSectors = profile !== undefined || sectorIds === undefined || (
			requestedSectors.length === contact.sectors.length &&
			contact.sectors.every(({ sectorId }) => requestedSectors.includes(sectorId))
		);
		const hasNoCustomer = contact.customerId === null || contact.customerId === 0 || contact.customerId === -1;
		const canLinkCustomer = !contact.isDeleted && hasNoCustomer &&
			customerId !== undefined && Number.isInteger(customerId) && customerId > 0 && preservesSectors;

		if (!overwriteExisting && !canLinkCustomer) {
			throw new ContactAlreadyExistsError(contact.id, contact.isDeleted);
		}
		if (contact.isDeleted) {
			throw new DeletedContactConflictError(contact.id);
		}

		let updated;
		try {
			updated = await tx.wppContact.update({
				where: {
					...(profile && profile.requiredSectorId !== null ? monitorPeopleContactWhere(profile.session) : {}),
					id: contact.id,
					instance: contact.instance,
					isDeleted: false,
					...(profile ? { whatsappId: contact.whatsappId, phone: contact.phone } : {}),
					...(profile && profile.session.role !== "ADMIN" ? { isOnlyAdmin: false } : {}),
					...(!overwriteExisting ? { customerId: contact.customerId } : {})
				},
				data: {
					...(!profile ? { name } : {}),
					customerId: customerId ?? null,
					...(overwriteExisting ? {
						sectors: {
							deleteMany: {},
							create: requestedSectors.map((sectorId) => ({ sectorId }))
						}
					} : {})
				},
				include: { sectors: true }
			});
		} catch (error) {
			if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2025") {
				const current = await tx.wppContact.findFirst({
					where: { id: contact.id, instance: contact.instance },
					include: { sectors: true }
				});
				if (current) {
					if (profile && permittedProfileContact(current) &&
						current.customerId === customerId && current.phone === contact.phone && current.whatsappId === contact.whatsappId) {
						return { contact: current, sectorsToSync: undefined };
					}
					throw new ContactAlreadyExistsError(current.id, current.isDeleted);
				}
			}
			throw error;
		}

		return { contact: updated, sectorsToSync: overwriteExisting ? requestedSectors : undefined };
	}

	public async updateContactWrapper(
		session: SessionData,
		contactId: number,
		input: unknown,
		rawSectorIds?: unknown
	) {
		positiveResourceId(contactId);
		const data = parseContactEdit(input);
		const sectorIds = parseContactSectorIds(rawSectorIds);
		const existing = await this.editableContact(session, contactId);
		const customerId = existing.customerId && existing.customerId > 0 ? existing.customerId : null;
		if (data.customerId !== undefined && data.customerId !== customerId) {
			throw new ConflictError("O vínculo do cliente deve ser alterado pela operação específica. Atualize o contato.");
		}
		const contact = await prismaService.$transaction(async tx => {
			if (sectorIds !== undefined) await this.validateContactSectors(tx, session.instance, sectorIds);
			return tx.wppContact.update({
				where: { id: contactId, instance: session.instance, isDeleted: false, customerId: existing.customerId,
					...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false }) },
				data: {
					...(data.name === undefined ? {} : { name: data.name }),
					...(sectorIds === undefined ? {} : { sectors: { deleteMany: {}, create: sectorIds.map(sectorId => ({ sectorId })) } })
				},
				include: { sectors: true }
			});
		});
		await this.syncContactToLocal(contact);
		if (sectorIds !== undefined) await this.syncContactSectorsToLocal(contactId, session.instance, sectorIds);
		return contact;
	}

	public async getContactDetail(session: SessionData, rawId: unknown) {
		if (typeof rawId !== "string" || !/^[1-9]\d*$/.test(rawId) || Number(rawId) > 2147483647)
			throw new BadRequestError("Código de contato inválido.");
		const parameters = await parametersService.getSessionParams(session);
		if (String(session.role) === "EXTERNO" || parameters["disable_contacts_crud"] === "true")
			throw new UnauthorizedError("Perfil sem acesso ao cadastro de contatos.");
		const contact = await prismaService.wppContact.findFirst({
			where: {
				id: Number(rawId), instance: session.instance, isDeleted: false,
				...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false }),
			},
			select: { id: true, instance: true, name: true, phone: true, whatsappId: true, customerId: true,
				isDeleted: true, isBlocked: true, isOnlyAdmin: true, sectors: { select: { contactId: true, sectorId: true } } },
		});
		if (!contact || contact.whatsappId?.endsWith("@g.us")) throw new NotFoundError("Contato indisponível.");
		return contact;
	}

	private async editableContact(session: SessionData, contactId: number) {
		const contact = await prismaService.wppContact.findFirst({
			where: { id: contactId, instance: session.instance, isDeleted: false }, include: { sectors: true }
		});
		if (!contact) throw new NotFoundError("Contato ativo não encontrado.");
		if (session.role !== "ADMIN") {
			if (contact.isOnlyAdmin) throw new UnauthorizedError("Contato restrito a administradores.");
			const parameters = await parametersService.getSessionParams(session);
			if (parameters["update_only_own_contacts"] === "true" && contact.customerId) {
				const loyalty = await this.getContactLoalty(contact);
				if (!loyalty || loyalty.userId !== session.userId) throw new UnauthorizedError("Você só pode atualizar contatos fidelizados com você.");
			}
		}
		return contact;
	}

	private async validateContactSectors(tx: Prisma.TransactionClient, instance: string, sectorIds: number[]) {
		if (!sectorIds.length) return;
		const sectors = await tx.wppSector.findMany({ where: { instance, id: { in: sectorIds } }, select: { id: true } });
		if (sectors.length !== sectorIds.length) throw new BadRequestError("Um dos setores não está disponível nesta empresa.");
	}

	public async getContactLoalty(contact: WppContact) {
		if (!contact.customerId) {
			return null;
		}
		const schedule = await this.fetchCustomerSchedule(contact.instance, contact.customerId);
		if (!schedule) {
			return null;
		}

		return { userId: schedule.OPERADOR };
	}

	private async fetchCustomerSchedule(instance: string, customerId: number): Promise<CustomerSchedule | null> {
		const CHECK_LOALTY_QUERY = `SELECT * FROM campanhas_clientes cc
            WHERE cc.CLIENTE = ?
            ORDER BY CODIGO DESC LIMIT 1;`;
		const result = await instancesService.executeQuery<Array<CustomerSchedule>>(instance, CHECK_LOALTY_QUERY, [
			customerId
		]);
		return result[0] || null;
	}

	public async addSectorToContact(session: SessionData, contactId: number, rawSectorId: unknown) {
		positiveResourceId(contactId);
		const sectorId = positiveResourceId(rawSectorId);
		const contact = await this.editableContact(session, contactId);
		if (!contact.sectors.length) throw new ConflictError("Este número já está cadastrado globalmente");
		const updated = await prismaService.$transaction(async tx => {
			await this.validateContactSectors(tx, session.instance, [sectorId]);
			return tx.wppContact.update({
				where: { id: contactId, instance: session.instance, isDeleted: false, customerId: contact.customerId,
					...(session.role === "ADMIN" ? {} : { isOnlyAdmin: false }) },
				data: { sectors: { connectOrCreate: { where: { contactId_sectorId: { contactId, sectorId } }, create: { sectorId } } } },
				include: { sectors: true }
			});
		});
		await this.syncContactToLocal(updated);
		await this.syncContactSectorsToLocal(contactId, session.instance, updated.sectors.map(sector => sector.sectorId));
		return updated;
	}

	public async deleteContact(contactId: number) {
		const contact = await prismaService.wppContact.update({
			where: {
				id: contactId
			},
			data: {
				isDeleted: true
			}
		});

		await this.syncContactToLocal(contact);

		return contact;
	}

	public async getDeletedContacts(instance: string, page: number, perPage: number) {
		const safePage = Number.isInteger(page) && page > 0 ? page : 1;
		const safePerPage = Number.isInteger(perPage) && perPage > 0 ? Math.min(100, perPage) : 20;
		const where = { instance, isDeleted: true };
		const [contacts, total] = await prismaService.$transaction([
			prismaService.wppContact.findMany({
				where,
				include: { sectors: true } as any,
				orderBy: { updatedAt: "desc" },
				skip: (safePage - 1) * safePerPage,
				take: safePerPage
			}),
			prismaService.wppContact.count({ where })
		]);

		return {
			contacts,
			pagination: {
				page: safePage,
				perPage: safePerPage,
				total,
				totalPages: Math.ceil(total / safePerPage)
			}
		};
	}

	public async reactivateContact(instance: string, contactId: number) {
		const existing = await prismaService.wppContact.findFirst({
			where: { id: contactId, instance },
			include: { sectors: true } as any
		});
		if (!existing) {
			throw new BadRequestError("Contato não encontrado.");
		}
		if (await withDatabaseTenant(instance, () => findContactMergeTargetId(prismaService, instance, { contactId })) !== null) {
			throw new ConflictError("Este cadastro foi mesclado e seu histórico pertence ao contato de destino.");
		}

		const contact = existing.isDeleted
			? await prismaService.wppContact.update({
					where: { id: contactId, instance, phone: existing.phone, whatsappId: existing.whatsappId, isDeleted: true },
					data: { isDeleted: false },
					include: { sectors: true } as any
				})
			: existing;

		await this.syncContactToLocal(contact);
		return contact;
	}

	public async syncContactStateToLocal(contact: WppContact, sectorIds?: number[], requireSync = false, timeoutMs?: number) {
		await this.syncContactToLocal(contact, requireSync, timeoutMs);
		if (sectorIds) {
			await this.syncContactSectorsToLocal(contact.id, contact.instance, sectorIds);
		}
	}

	private async syncContactToLocal(contact: WppContact, requireSync = false, timeoutMs?: number) {
        if (tenantSqlEnabled()) return;
		try {
			const query = `
				INSERT INTO wpp_contacts (id, instance, name, phone, customer_id, is_deleted)
				VALUES (?, ?, ?, ?, ?, ?)
				ON DUPLICATE KEY UPDATE
					name = VALUES(name),
					phone = VALUES(phone),
					customer_id = VALUES(customer_id),
					is_deleted = VALUES(is_deleted)
			`;

			await instancesService.executeQuery(contact.instance, query, [
				contact.id,
				contact.instance,
				safeEncode(contact.name) || "",
				contact.phone,
				contact.customerId,
				contact.isDeleted
			], timeoutMs === undefined ? undefined : { timeoutMs });
		} catch (error) {
			console.error("[syncContactToLocal] Erro ao sincronizar contato:", error);
			if (requireSync) throw new InternalServerError("CONTACT_CUSTOMER_SYNC_PENDING");
		}
	}

	private async syncContactSectorsToLocal(contactId: number, instance: string, sectorIds: number[]) {
        if (tenantSqlEnabled()) return;
		try {
			// Delete existing sectors
			const deleteQuery = "DELETE FROM wpp_contact_sectors WHERE contact_id = ?";
			await instancesService.executeQuery(instance, deleteQuery, [contactId]);

			// Insert new sectors
			if (sectorIds.length > 0) {
				const values = sectorIds.map((sectorId) => `(${contactId}, ${sectorId})`).join(", ");
				const insertQuery = `INSERT INTO wpp_contact_sectors (contact_id, sector_id) VALUES ${values}`;
				await instancesService.executeQuery(instance, insertQuery, []);
			}
		} catch (error) {
			console.error("[syncContactSectorsToLocal] Erro ao sincronizar setores:", error);
		}
	}
}

export default new ContactsService();
