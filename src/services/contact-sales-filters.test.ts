import assert from "node:assert/strict";
import { test } from "node:test";
import { currentDatabaseTenant } from "../utils/database-tenant-context";
import { parseContactSalesFilters } from "./contact-sales-filters";

test("accepts only the sales stages and a boolean switch, with one source for each criterion", () => {
	assert.deepEqual(parseContactSalesFilters({ mineOnly: "true", salesStage: "repurchase" }), { mineOnly: true, stage: "repurchase" });
	assert.equal(parseContactSalesFilters({ mineOnly: "false" }), undefined);
	assert.throws(() => parseContactSalesFilters({ salesStage: "soon" }));
	assert.throws(() => parseContactSalesFilters({ mineOnly: ["true", "false"] }));
	assert.throws(() => parseContactSalesFilters({ mineOnly: "true", loyaltyOperatorIds: "3" }));
	assert.throws(() => parseContactSalesFilters({ salesStage: "first_purchase", purchaseFrom: "2026-01-01" }));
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
	let token = "";
	try {
		stub("./customers.service", { __esModule: true, default: () => ({
			setAuth(value: string) { token = value; },
			ax: { async post(route: string, body: { customerIds: number[]; sales: object; filters: object }) {
				assert.equal(route, "/api/customers/search/matches");
				assert.deepEqual(body.sales, { mineOnly: true, stage: "repurchase", customerName: undefined });
				assert.deepEqual(body.filters, { segmentIds: "9" });
				batchLengths.push(body.customerIds.length);
				return { data: { data: body.customerIds.filter(id => id % 3 === 0).map(CODIGO => ({ CODIGO, RAZAO: "Cliente de teste" })) } };
			} },
		}) });
		stub("./users.service", { __esModule: true, default: () => ({ setAuth() {}, getUserById: async () => ({ NOME: "Operador" }) }) });
		stub("./prisma.service", { __esModule: true, default: {
			wppContact: { async findMany(params: { where: { AND: Array<Record<string, unknown>> }; take: number; include?: unknown }) {
				scopes.push(currentDatabaseTenant() ?? "");
				assert.equal(params.include, undefined);
				assert.match(JSON.stringify(params.where), /tenant-fixture/);
				assert.match(JSON.stringify(params.where), /isBlocked/);
				assert.match(JSON.stringify(params.where), /isOnlyAdmin/);
				assert.match(JSON.stringify(params.where), /@g\.us/);
				const before = (params.where.AND.at(-1)?.["id"] as { lt?: number } | undefined)?.lt ?? Infinity;
				return contacts.filter(contact => contact.id < before).slice(0, params.take);
			} },
			wppContactSector: { async findMany(params: { where: { contactId: { in: number[] } } }) {
				assert.equal(currentDatabaseTenant(), "tenant-fixture");
				assert.deepEqual(params.where.contactId.in, [102]);
				return [{ contactId: 102, sectorId: 2 }];
			} },
			wppChat: { async findMany() {
				assert.equal(currentDatabaseTenant(), "tenant-fixture");
				return [{ id: 70, contactId: 102, userId: 5 }];
			} },
		} });
		const path = require.resolve("./contact-search.service");
		previous.set(path, require.cache[path]);
		delete require.cache[path];
		const Service = (require("./contact-search.service") as typeof import("./contact-search.service")).default;
		const result = await new Service("Bearer sintético").searchForSales(
			{ instance: "tenant-fixture", role: "ATIVO", userId: 5, sectorId: 2, name: "Operador" },
			{ segmentIds: [9] }, { page: 2, perPage: 1 }, { mineOnly: true, stage: "repurchase" },
		);
		assert.equal(token, "sintético");
		assert.deepEqual(batchLengths, [0, 100, 5]);
		assert.deepEqual(scopes, ["tenant-fixture", "tenant-fixture"]);
		assert.equal(result.pagination.total, 35);
		assert.deepEqual(result.data[0]?.sectors, [{ contactId: 102, sectorId: 2 }]);
		assert.deepEqual(result.data.map(({ id, activeChatId, chatingWith }) => ({ id, activeChatId, chatingWith })),
			[{ id: 102, activeChatId: 70, chatingWith: "Operador" }]);
	} finally {
		for (const [path, original] of previous) {
			if (original) require.cache[path] = original;
			else delete require.cache[path];
		}
	}
});
