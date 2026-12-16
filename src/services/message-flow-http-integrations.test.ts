import assert from "node:assert/strict";
import type { MessageFlowHttpIntegration } from "@prisma/client";
import type { DatabaseClient } from "./prisma.service";
import type { FlowHttpRequest } from "./message-flow-http-transport";

require.cache[require.resolve("./prisma.service")] = { exports: { __esModule: true, default: {} } } as NodeModule;
const { FlowHttpIntegrationError, MessageFlowHttpIntegrations } = require("./message-flow-http-integrations") as typeof import("./message-flow-http-integrations");

function fixture() {
	const rows = new Map<number, MessageFlowHttpIntegration>();
	let fail = false, reads = 0, id = 0;
	const check = () => { if (fail) throw new Error("erro com token-de-teste"); };
	const db = {
		messageFlowHttpIntegration: {
			async create({ data }: { data: Omit<MessageFlowHttpIntegration, "id" | "enabled" | "createdAt" | "updatedAt"> }) {
				check();
				const row = { ...data, id: ++id, enabled: true, createdAt: new Date(), updatedAt: new Date() };
				rows.set(row.id, row);
				return row;
			},
			async findMany({ where }: { where: { instance: string } }) {
				check();
				reads++;
				return [...rows.values()].filter(row => row.instance === where.instance);
			},
			async findFirst({ where }: { where: { instance: string; id: number } }) {
				check();
				reads++;
				const row = rows.get(where.id);
				return row?.instance === where.instance ? row : null;
			},
			async update({ where, data }: { where: { instance: string; id: number }; data: Partial<MessageFlowHttpIntegration> }) {
				check();
				const row = rows.get(where.id);
				assert.equal(row?.instance, where.instance);
				const updated = { ...row!, ...data };
				rows.set(updated.id, updated);
				return updated;
			}
		}
	} as unknown as Pick<DatabaseClient, "messageFlowHttpIntegration">;

	return { db, rows, fail: () => { fail = true; }, reads: () => reads };
}

const endpoint = "https://integracao.example/consulta";
const input = {
	name: "Verificar cadastro", url: endpoint, method: "GET", authMode: "bearer",
	parameters: [{ name: "externalId", required: true }, { name: "includeExtra", required: false }], credential: "token-de-teste"
};
const env = {
	WHATSAPP_FLOW_HTTP_ALLOWED_ENDPOINTS: JSON.stringify({
		alpha: [{ url: endpoint, method: "GET" }], beta: [{ url: endpoint, method: "GET" }]
	}),
	WHATSAPP_FLOW_HTTP_CREDENTIAL_KEYS: JSON.stringify({ active: "v1", keys: { v1: "01".repeat(32) } })
};
const code = (code: string) => (error: unknown) =>
	error instanceof FlowHttpIntegrationError && error.code === code && !JSON.stringify(error).includes("token-de-teste");

async function main() {
	const store = fixture();
	const requests: FlowHttpRequest[] = [];
	const transport = async (request: FlowHttpRequest) => {
		requests.push(request);
		return { enabled: true };
	};
	const service = new MessageFlowHttpIntegrations(store.db, env, transport);
	assert.equal(service.availability("alpha"), true);
	assert.deepEqual(await service.list("none"), { available: false, integrations: [] });
	assert.equal(store.reads(), 0);

	const row = await service.create("alpha", input);
	assert.deepEqual(row, {
		id: row.id, name: input.name, url: endpoint, method: "GET", authMode: "bearer", parameters: input.parameters,
		enabled: true, hasCredential: true
	});
	const ciphertext = store.rows.get(row.id)?.credential;
	assert(typeof ciphertext === "string" && ciphertext.startsWith("v1."));
	assert(!ciphertext.includes(input.credential));
	assert.deepEqual(await service.list("alpha"), { available: true, integrations: [row] });
	assert.deepEqual(await service.list("beta"), { available: true, integrations: [] });

	await assert.rejects(service.create("alpha", { ...input, method: "POST" }), code("HTTP_INTEGRATION_NOT_ALLOWED"));
	await assert.rejects(service.create("alpha", { ...input, url: endpoint + "?x=1" }), code("HTTP_INTEGRATION_INVALID"));
	await assert.rejects(service.create("alpha", { ...input, parameters: [input.parameters[0], input.parameters[0]] }), code("HTTP_INTEGRATION_INVALID"));
	await assert.rejects(service.create("alpha", { ...input, credential: "token\r\nheader" }), code("HTTP_INTEGRATION_CREDENTIAL_INVALID"));
	await assert.rejects(service.create("alpha", { ...input, authMode: "none" }), code("HTTP_INTEGRATION_INVALID"));
	await assert.rejects(service.update("beta", row.id, { enabled: false }), code("HTTP_INTEGRATION_NOT_FOUND"));
	await assert.rejects(service.update("alpha", row.id, { url: endpoint, method: "GET" }), code("HTTP_INTEGRATION_INVALID"));

	await service.assertUsable("alpha", row.id, {
		externalId: { kind: "field", path: "contact.customerId" }, includeExtra: { kind: "literal", value: false }
	});
	await assert.rejects(service.assertUsable("alpha", row.id, { unknown: { kind: "literal", value: "yes" } }), code("HTTP_INTEGRATION_INVALID"));
	await assert.rejects(service.lookup("alpha", row.id, { includeExtra: false }), code("HTTP_INTEGRATION_INVALID"));
	assert.equal(requests.length, 0);
	const signal = new AbortController().signal;
	assert.deepEqual(await service.lookup("alpha", row.id, { externalId: 0, includeExtra: false }, signal), { enabled: true });
	assert.deepEqual(requests[0], {
		url: new URL(endpoint), method: "GET", parameters: { externalId: 0, includeExtra: false },
		authorization: { header: "Authorization", value: "Bearer token-de-teste" }, signal
	});
	const readCount = store.reads();
	await assert.rejects(service.lookup("alpha", row.id, { externalId: 33 }, AbortSignal.abort()), code("HTTP_INTEGRATION_REQUEST_FAILED"));
	assert.equal(store.reads(), readCount);
	const pending = new AbortController();
	const abortedDuringRead = service.lookup("alpha", row.id, { externalId: 44 }, pending.signal);
	pending.abort();
	await assert.rejects(abortedDuringRead, code("HTTP_INTEGRATION_REQUEST_FAILED"));

	const beta = await service.create("beta", { ...input, authMode: "apiKey" });
	await service.lookup("beta", beta.id, { externalId: 12 });
	assert.deepEqual(requests[1]?.authorization, { header: "X-API-Key", value: "token-de-teste" });
	store.rows.get(beta.id)!.credential = ciphertext;
	await assert.rejects(service.lookup("beta", beta.id, { externalId: 12 }), code("HTTP_INTEGRATION_CREDENTIAL_INVALID"));
	assert.equal(requests.length, 2);

	await service.update("alpha", row.id, { enabled: false });
	await assert.rejects(service.lookup("alpha", row.id, { externalId: 12 }), code("HTTP_INTEGRATION_DISABLED"));
	const serviceWithRotatedKey = new MessageFlowHttpIntegrations(store.db, {
		...env, WHATSAPP_FLOW_HTTP_CREDENTIAL_KEYS: JSON.stringify({ active: "v2", keys: { v1: "01".repeat(32), v2: "02".repeat(32) } })
	}, transport);
	await serviceWithRotatedKey.update("alpha", row.id, { enabled: true });
	await serviceWithRotatedKey.lookup("alpha", row.id, { externalId: 12 });
	await serviceWithRotatedKey.update("alpha", row.id, { credential: "token-novo" });
	assert(store.rows.get(row.id)?.credential?.startsWith("v2."));
	await serviceWithRotatedKey.lookup("alpha", row.id, { externalId: 12 });
	assert.equal(requests.at(-1)?.authorization?.value, "Bearer token-novo");

	const revoked = new MessageFlowHttpIntegrations(store.db, {
		...env, WHATSAPP_FLOW_HTTP_ALLOWED_ENDPOINTS: JSON.stringify({ alpha: [{ url: endpoint + "/new", method: "GET" }] })
	}, transport);
	await assert.rejects(revoked.lookup("alpha", row.id, { externalId: 12 }), code("HTTP_INTEGRATION_NOT_ALLOWED"));

	const requestFailure = new MessageFlowHttpIntegrations(store.db, env, async () => { throw new Error("erro com token-de-teste"); });
	const publicRow = await requestFailure.create("alpha", {
		name: input.name, url: endpoint, method: "GET", authMode: "none", parameters: []
	});
	assert.equal(publicRow.hasCredential, false);
	await assert.rejects(requestFailure.lookup("alpha", publicRow.id, {}), code("HTTP_INTEGRATION_REQUEST_FAILED"));
	store.fail();
	await assert.rejects(service.list("alpha"), code("HTTP_INTEGRATIONS_UNAVAILABLE"));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
