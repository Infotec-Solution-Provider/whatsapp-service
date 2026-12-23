import assert from "node:assert/strict";
import { test } from "node:test";
import { currentDatabaseTenant } from "../utils/database-tenant-context";
import { parseContactCrmFilters, parseContactSalesFilters } from "./contact-sales-filters";

test("accepts only the sales stages and a boolean switch, with one source for each criterion", () => {
	assert.deepEqual(parseContactSalesFilters({ mineOnly: "true", salesStage: "repurchase" }), { mineOnly: true, stage: "repurchase" });
	assert.equal(parseContactSalesFilters({ mineOnly: "false" }), undefined);
	assert.throws(() => parseContactSalesFilters({ salesStage: "soon" }));
	assert.throws(() => parseContactSalesFilters({ mineOnly: ["true", "false"] }));
	assert.throws(() => parseContactSalesFilters({ mineOnly: "true", loyaltyOperatorIds: "3" }));
	assert.throws(() => parseContactSalesFilters({ salesStage: "first_purchase", purchaseFrom: "2026-01-01" }));
});

test("forwards only supported CRM fields, leaving contact-level filters separate", () => {
	assert.equal(parseContactCrmFilters({ name: "Contato", phone: "333", customerId: "41" }), undefined);
	const catalog = {
		purchaseStatus: "with_purchases", purchaseFrom: "2026-12-01", purchaseTo: "2026-12-22",
		registeredFrom: "2024-01-01", registeredTo: "2026-12-22", campaignIds: "9", segmentIds: "7",
		loyaltyOperatorIds: "3",
		states: "RS,SC", cityPairs: "RS:Porto Alegre|SC:São José", groupIds: "0,-2,3",
		originIds: "4", mediaIds: "-7", unitIds: "2", brandIds: "1", positionIds: "9",
		ATIVO: "SIM", PESSOA: "JUR", ownerIds: "none", lastResultIds: "0,-1", neighborhood: "Centro",
		zipFrom: "94000000", zipTo: "95999999", noPurchaseDays: "25", spendMin: "10.50", spendMax: "200",
		ticketMin: "5", ticketMax: "55", ordersMin: "1", ordersMax: "7"
	};
	assert.deepEqual(parseContactCrmFilters({
		...catalog, phone: "333", customerPhone: " 444 ", customerEmail: "@exemplo", instance: "other"
	}), { ...catalog, phone: "444", email: "@exemplo" });
	for (const query of [
		{ states: "" }, { cityPairs: " " }, { cityPairs: "x".repeat(1501) }, { groupIds: ["1", "2"] },
		{ customerPhone: 123 }, { customerEmail: {} }, { states: "RS", monitor: "true" }
	]) assert.throws(() => parseContactCrmFilters(query));
});

test("paginates exact CRM matches over multiple contact batches and keeps active chats on the page", async () => {
	const previous = new Map<string, NodeModule | undefined>();
	const stub = (module: string, exports: unknown) => {
		const path = require.resolve(module);
		previous.set(path, require.cache[path]);
		require.cache[path] = { id: path, filename: path, loaded: true, exports } as NodeModule;
	};
	const contacts = Array.from({ length: 105 }, (_, index) => {
		const id = 105 - index;
		return { id, instance: "tenant-fixture", customerId: id, phone: "555100000000", name: `Contato ${id}` };
	});
	const scopes: string[] = [];
	const batchLengths: number[] = [];
	const requests: Array<{ filters: object; sales?: object }> = [];
	const where: string[] = [];
	let tenant = "tenant-fixture";
	let failure = 0;
	let token = "";
	try {
		stub("./customers.service", { __esModule: true, default: () => ({
			setAuth(value: string) { token = value; },
			ax: { async post(route: string, body: { customerIds: number[]; sales?: object; filters: object }) {
				assert.equal(route, "/api/customers/search/matches");
				if (failure) throw { isAxiosError: true, response: { status: failure } };
				const { customerIds, ...criteria } = body;
				requests.push(criteria);
				batchLengths.push(body.customerIds.length);
				return { data: { data: customerIds.filter(id => id % 3 === 0).map(CODIGO => ({
					CODIGO, RAZAO: "Cliente de teste", SETOR: CODIGO === 102 ? 2 : 4
				})) } };
			} },
		}) });
		stub("./users.service", { __esModule: true, default: () => ({ setAuth() {}, getUserById: async () => ({ NOME: "Operador" }) }) });
		stub("./prisma.service", { __esModule: true, default: {
			wppContact: { async findMany(params: { where: { AND: Array<Record<string, unknown>> }; take: number; include?: unknown }) {
				scopes.push(currentDatabaseTenant() ?? "");
				assert.equal(params.include, undefined);
				const criteria = JSON.stringify(params.where);
				where.push(criteria);
				assert.equal(currentDatabaseTenant(), tenant);
				assert.ok(criteria.includes(tenant));
				assert.match(criteria, /isBlocked/);
				assert.match(criteria, /isOnlyAdmin/);
				assert.match(criteria, /@g\.us/);
				const before = (params.where.AND.at(-1)?.["id"] as { lt?: number } | undefined)?.lt ?? Infinity;
				return contacts.filter(contact => contact.id < before).slice(0, params.take)
					.map(contact => ({ ...contact, instance: tenant }));
			} },
			wppContactSector: { async findMany(params: { where: { contactId: { in: number[] }; sectorId?: number } }) {
				assert.equal(currentDatabaseTenant(), tenant);
				assert.deepEqual(params.where.contactId.in, [102]);
				assert.equal(params.where.sectorId, tenant === "nunes" ? 2 : undefined);
				return [{ contactId: 102, sectorId: 2 }];
			} },
			wppChat: { async findMany() {
				assert.equal(currentDatabaseTenant(), tenant);
				return [{ id: 70, contactId: 102, userId: 5, sectorId: 4 }];
			} },
		} });
		const path = require.resolve("./contact-search.service");
		previous.set(path, require.cache[path]);
		delete require.cache[path];
		const Service = (require("./contact-search.service") as typeof import("./contact-search.service")).default;
		const service = new Service("Bearer sintético");
		const session = { instance: "tenant-fixture", role: "ATIVO", userId: 5, sectorId: 2, name: "Operador" } as const;
		const result = await service.searchForSales(
			session,
			{ segmentIds: [9] }, { page: 2, perPage: 1 }, { mineOnly: true, stage: "repurchase" },
		);
		assert.equal(token, "sintético");
		assert.deepEqual(batchLengths, [0, 100, 5]);
		for (const criteria of requests) assert.deepEqual(criteria,
			{ sales: { mineOnly: true, stage: "repurchase", customerName: undefined }, filters: { segmentIds: "9" } });
		assert.deepEqual(scopes, ["tenant-fixture", "tenant-fixture"]);
		assert.equal(result.pagination.total, 35);
		assert.deepEqual(result.data[0]?.sectors, [{ contactId: 102, sectorId: 2 }]);
		assert.deepEqual(result.data.map(({ id, activeChatId, chatingWith }) => ({ id, activeChatId, chatingWith })),
			[{ id: 102, activeChatId: 70, chatingWith: "Operador" }]);

		const crm = { states: "RS", cityPairs: "RS:Porto Alegre", phone: "444", groupIds: "0,-2" };
		const contact = { name: "Contato", phone: "555", customerName: "Loja", campaignIds: [4], sectorIds: [2] };
		for (const sales of [undefined, { mineOnly: true }]) {
			requests.length = where.length = batchLengths.length = 0;
			const page = await service.searchForSales(session, contact, { page: 2, perPage: 1 }, sales, crm);
			assert.equal(page.pagination.total, 35);
			assert.equal(page.data[0]?.id, 102);
			assert.deepEqual(batchLengths, [0, 100, 5]);
			for (const criteria of requests) assert.deepEqual(criteria, sales ? {
				sales: { ...sales, customerName: "Loja" }, filters: { ...crm, campaignIds: "4" }
			} : { filters: { ...crm, campaignIds: "4", RAZAO: "Loja" } });
			for (const condition of where) {
				assert.match(condition, /"phone":\{"contains":"555"\}/);
				assert.match(condition, /"name":\{"contains":"Contato"\}/);
				assert.match(condition, /"sectorId":\{"in":\[2\]\}/);
			}
		}

		const first = { page: 1, perPage: 10 };
		tenant = "nunes";
		const scoped = await service.searchForSales({ ...session, instance: tenant }, {}, first, undefined, crm);
		assert.equal(scoped.pagination.total, 1);
		assert.equal(scoped.data[0]?.id, 102);
		assert.equal(scoped.data[0]?.activeChatVisible, false);
		assert.equal(scoped.data[0]?.chatingWith, null);
		assert.match(where.at(-1)!, /"sectorId":2,"sector":\{"instance":"nunes"\}/);
		await assert.rejects(service.searchForSales({ ...session, instance: tenant }, { sectorIds: [2, 4] }, first, undefined, crm), /Setor indisponível/);
		tenant = session.instance;
		where.length = 0;
		await assert.rejects(service.searchForSales({ ...session, role: "EXTERNO" }, {}, first, undefined, crm));
		await assert.rejects(service.searchForSales(session, { hasCustomer: false }, first, undefined, crm));
		failure = 400;
		await assert.rejects(service.searchForSales(session, {}, first, undefined, { cityPairs: "inválido" }), /Filtros de clientes inválidos/);
		failure = 403;
		await assert.rejects(service.searchForSales(session, {}, first, undefined, crm), /Sem acesso aos filtros/);
		assert.equal(where.length, 0, "must enforce validation and access before reading any contact");
	} finally {
		for (const [path, original] of previous) {
			if (original) require.cache[path] = original;
			else delete require.cache[path];
		}
	}
});

test("contact-only filters keep unlinked contacts, hide private chats and scope CRM checks before agenda and pagination", async () => {
	const previous = new Map<string, NodeModule | undefined>();
	const stub = (module: string, exports: unknown) => {
		const path = require.resolve(module);
		previous.set(path, require.cache[path]);
		require.cache[path] = { id: path, filename: path, loaded: true, exports } as NodeModule;
	};
	const session = { instance: "sample", name: "Operador", sectorId: 2, role: "ATIVO", userId: 7 } as const;
	const contacts = Array.from({ length: 405 }, (_, i) => ({
		id: 405 - i, instance: "sample", customerId: i === 0 || i === 400 ? null : 405 - i, phone: "5551999992222"
	}));
	const crmCalls: number[][] = [];
	const scheduled: number[][] = [];
	const projections: unknown[] = [];
	try {
		stub("./prisma.service", { __esModule: true, default: {
			wppContact: { async findMany({ where, take, select }: { where: { AND: { id?: { lt: number } }[] }; take: number; select?: unknown }) {
				projections.push(select);
				const before = where.AND.at(-1)?.id?.lt ?? Infinity;
				const unlinked = JSON.stringify(where).includes('"customerId":null');
				return contacts.filter(c => c.id < before && (!unlinked || c.customerId === null)).slice(0, take);
			} },
			wppContactSector: { async findMany() { return []; } },
			wppChat: { async findMany() { return [{ id: 9, contactId: 405, walletId: 99, userId: 3 }]; } }
		} });
		stub("./users.service", { __esModule: true, default: () => ({ setAuth() {}, getUserById: () => assert.fail("hidden operator") }) });
		stub("./customers.service", { __esModule: true, default: () => ({
			setAuth() {},
			ax: { async post(_url: string, { customerIds }: { customerIds: number[] }) {
				crmCalls.push(customerIds);
				return { data: { data: customerIds.filter(id => id !== 404).map(CODIGO => ({ CODIGO })) } };
			} }
		}) });
		stub("./contact-schedule-filter", { async matchingScheduledContacts(_session: unknown, _filter: unknown, rows: typeof contacts) {
			scheduled.push(rows.map(row => row.id));
			return new Set(rows.filter(row => row.customerId === null).map(row => row.id));
		} });
		const path = require.resolve("./contact-search.service");
		previous.set(path, require.cache[path]);
		delete require.cache[path];
		const Service = (require("./contact-search.service") as typeof import("./contact-search.service")).default;
		const service = new Service("Bearer sintético");
		const options = { activity: { ddd: "51" }, schedule: undefined, wallets: async () => [80] };
		const first = { page: 1, perPage: 1 };
		const free = await service.searchForSales(session, { hasCustomer: false }, first, undefined, undefined, options);
		assert.equal(free.pagination.total, 2);
		assert.equal(free.data[0]?.id, 405);
		assert.equal(free.data[0]?.activeChatId, 9);
		assert.equal(free.data[0]?.activeChatVisible, false);
		assert.equal(free.data[0]?.chatingWith, null);
		assert.equal(crmCalls.length, 0);
		projections.length = 0;
		const mixed = await service.searchForSales(session, {}, first, undefined, undefined, options);
		assert.equal(mixed.pagination.total, 405);
		assert.equal(crmCalls.length, 0);
		const projected = { id: true, customerId: true, phone: true };
		assert.deepEqual(projections, [undefined, projected]);
		projections.length = 0;
		const deep = await service.searchForSales(session, {}, { page: 401, perPage: 1 }, undefined, undefined, options);
		assert.equal(deep.data[0]?.id, 5);
		assert.equal(deep.pagination.total, 405);
		assert.deepEqual(projections, [projected, undefined]);
		const second = await service.searchForSales(session, {}, { page: 2, perPage: 1 }, undefined, undefined,
			{ ...options, schedule: { scheduleWindow: "today" } });
		assert.equal(second.pagination.total, 2);
		assert.equal(second.data[0]?.id, 5);
		assert.equal(scheduled.flat().includes(404), false, "an inaccessible customer never reaches the agenda query");
		assert.equal(scheduled.flat().length, 404);
		assert.equal(crmCalls.flat().length, 403);
		assert.ok(crmCalls.every(ids => ids.length <= 100));
	} finally {
		for (const [path, original] of previous) {
			if (original) require.cache[path] = original;
			else delete require.cache[path];
		}
	}
});
