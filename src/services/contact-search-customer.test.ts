import assert from "node:assert/strict";
import { test } from "node:test";
import { AxiosError } from "axios";
import CustomersClient from "../sdk-local/customers.client";
import type { Customer } from "../sdk-local";

test("searches and enriches linked customers using the authenticated CRM contract", async () => {
	const previous = new Map<string, NodeModule | undefined>();
	const stub = (module: string, value: unknown) => {
		const path = require.resolve(module);
		previous.set(path, require.cache[path]);
		require.cache[path] = { id: path, filename: path, loaded: true, exports: { __esModule: true, default: value } } as NodeModule;
	};
	const customer = { CODIGO: 123, RAZAO: "Cliente de teste", CPF_CNPJ: "12345678909", COD_ERP: "ERP-123" };
	const contact = { id: 42, instance: "tenant-teste", customerId: customer.CODIGO };
	const unlinked = { id: 41, instance: contact.instance, customerId: null };
	const sectorLinks = [{ contactId: contact.id, sectorId: 5 }, { contactId: contact.id, sectorId: 7 }];
	const client = new CustomersClient("http://customers.invalid");
	const requests: Array<{ method: string | undefined; query: object; body: unknown }> = [];
	const databaseReads: string[] = [];
	let page = [contact, unlinked];
	let contactsWhere: unknown;
	let matchStatus = 200;
	let legacyCustomer = customer;
	let activeChats: { id: number; contactId: number; userId: number; sectorId: number }[] = [];
	client.ax.defaults.adapter = async config => {
		assert.equal(config.headers.get("Authorization"), "Bearer token-teste");
		const url = new URL(config.url!, config.baseURL);
		const query = Object.fromEntries(url.searchParams);
		const body: unknown = config.data && JSON.parse(config.data);
		requests.push({ method: config.method, query, body });
		if (config.method === "post") {
			assert.equal(url.pathname, "/api/customers/search/matches");
			const ids = (body as { customerIds: number[] }).customerIds;
			assert.ok(ids.length > 0 && ids.length <= 100);
			const data = matchStatus === 200 ? { data: ids.includes(customer.CODIGO) ? [customer] : [] } : { message: "Consulta indisponível" };
			const response = { status: matchStatus, statusText: "", config, headers: {}, data };
			if (matchStatus !== 200) throw new AxiosError("fetch failed", undefined, config, undefined, response);
			return response;
		}
		assert.equal(url.pathname, "/api/customers");
		assert.ok(!url.searchParams.has("instance"));
		return { status: 200, statusText: "OK", config, headers: {}, data: { data: [legacyCustomer], page: { totalRows: 1 } } };
	};
	try {
		stub("./customers.service", () => client);
		stub("./users.service", () => ({ setAuth() {}, getUserById: async () => ({ NOME: "Atendente do setor" }) }));
		stub("./prisma.service", {
			wppContact: {
				async count() { databaseReads.push("count"); return 21; },
				async findMany(query: { where: unknown; include?: unknown; skip: number; take: number }) {
					databaseReads.push("contacts");
					assert.equal(query.include, undefined);
					assert.equal(query.skip, 10);
					assert.equal(query.take, 10);
					contactsWhere = query.where;
					return page;
				},
			},
			wppContactSector: {
				async findMany(query: { where: unknown }) {
					databaseReads.push("sectors");
					assert.deepEqual(query.where, { contactId: { in: [contact.id, unlinked.id] } });
					return sectorLinks;
				},
			},
			wppChat: { async findMany() { databaseReads.push("chats"); return activeChats; } },
		});
		const Service = (require("./contact-search.service") as typeof import("./contact-search.service")).default;
		const service = new Service("Bearer token-teste");
		const expectedMatch = { method: "post", query: {}, body: { customerIds: [123], filters: {} } };
		const pagination = { page: 2, perPage: 10 };
		const load = async (filters = {}) => (await service.search(contact.instance, filters, pagination)).data[0]?.customer;

		const first = await service.search(contact.instance, {}, pagination);
		assert.equal(first.pagination.total, 21);
		assert.deepEqual(first.data[0]?.customer, customer);
		assert.deepEqual(first.data.map(row => row.sectors), [sectorLinks, []]);
		assert.deepEqual(databaseReads.splice(0), ["count", "contacts", "sectors", "chats"]);
		assert.deepEqual(requests.splice(0), [expectedMatch]);

		assert.deepEqual(await load({ customerName: "Cliente de teste" }), customer);
		assert.deepEqual(requests.splice(0), [
			{ method: "get", query: { RAZAO: "Cliente de teste", page: "1", perPage: "100" }, body: undefined },
			expectedMatch,
		]);
		const actor = { instance: "nunes", sectorId: 5, userId: 2, role: "ADMIN", name: "Administrador" };
		page = [{ ...contact, instance: "nunes" }, { ...unlinked, instance: "nunes" }];
		activeChats = [{ id: 17, contactId: contact.id, userId: 3, sectorId: 7 }];
		const unavailable = (await service.search("nunes", { id: contact.id }, pagination, { session: actor })).data[0]!;
		assert.equal(unavailable.activeChatId, 17);
		assert.equal(unavailable.activeChatVisible, false);
		assert.equal(unavailable.chatingWith, null);
		assert.equal(unavailable.customerId, null, "linked CRM data outside the operator's sector remains hidden");
		assert.equal(unavailable.customer, null);
		assert.deepEqual(requests.splice(0), [expectedMatch]);
		const scopedCustomer = { ...customer, SETOR: 5 } as Customer;
		activeChats[0]!.sectorId = 5;
		const accessible = (await service.search("nunes", { customerId: customer.CODIGO }, pagination, { session: actor, customer: scopedCustomer })).data[0]!;
		assert.equal(accessible.activeChatVisible, undefined);
		assert.equal(accessible.chatingWith, "Atendente do setor");
		assert.equal(accessible.customer, scopedCustomer);
		assert.deepEqual(requests, []);
		page = [contact, unlinked];
		activeChats = [];

		assert.deepEqual(await load({ customerErp: customer.COD_ERP, customerId: customer.CODIGO }), customer);
		assert.deepEqual(contactsWhere, { AND: [
			{ instance: contact.instance, isDeleted: false },
			{ customerId: { in: [customer.CODIGO] } },
			{ customerId: customer.CODIGO },
		] });
		assert.deepEqual(requests.splice(0), [
			{ method: "get", query: { COD_ERP: customer.COD_ERP, page: "1", perPage: "100" }, body: undefined },
			expectedMatch,
		]);

		matchStatus = 404;
		const expectedLegacy = { method: "get", query: { CODIGO: "123", perPage: "1" }, body: undefined };
		assert.deepEqual(await load(), customer);
		assert.deepEqual(requests.splice(0), [expectedMatch, expectedLegacy]);

		legacyCustomer = { ...customer, CODIGO: 1234 };
		assert.equal(await load(), null);
		assert.deepEqual(requests.splice(0), [expectedMatch, expectedLegacy]);

		matchStatus = 403;
		assert.equal(await load(), null);
		assert.deepEqual(requests.splice(0), [expectedMatch]);

		matchStatus = 200;
		const customerIds = Array.from({ length: 101 }, (_, index) => customer.CODIGO - 100 + index);
		const enriched = await service.enrichContacts(contact.instance, customerIds.map((customerId, index) => ({ id: index + 1, customerId })));
		assert.deepEqual(enriched.filter(row => row.customer).map(row => row.customer), [customer]);
		assert.deepEqual(requests.splice(0), [
			{ method: "post", query: {}, body: { customerIds: customerIds.slice(0, 100), filters: {} } },
			expectedMatch,
		]);

		page = [];
		databaseReads.length = 0;
		const empty = await service.search(contact.instance, {}, pagination);
		assert.deepEqual(empty.data, []);
		assert.deepEqual(databaseReads, ["count", "contacts"]);
		assert.deepEqual(requests, []);
	} finally {
		for (const [path, original] of previous) {
			if (original) require.cache[path] = original;
			else delete require.cache[path];
		}
	}
});
