import assert from "node:assert/strict";
import { test } from "node:test";
import type { WppContact } from "@prisma/client";
import { createFlowEntry } from "./incoming-event";
import { inboundFlowFingerprint } from "../services/inbound-flow-installation";

test("only the published distribution flow runs an HTTP lookup and its decision logs omit returned values", async () => {
	const flow = {
		id: 7, instance: "fixture", sectorId: 10, description: "Consulta",
		WppMessageFlowStep: [
			{ type: "QUERY", stepNumber: 1, nextStepId: 2, fallbackStepId: 4, enabled: true,
				config: { operation: "httpLookup", integrationId: 15, storeAs: "pedido", bindings: {
					ativo: { kind: "literal", value: true }, id: { kind: "field", path: "contact.id" }
				} } },
			{ type: "ROUTER", stepNumber: 2, enabled: true,
				config: { field: "pedido.itens.0.status" }, connections: { routes: { "fixture-response-value": 3 }, defaultRoute: 4 } },
			{ type: "ASSIGN", stepNumber: 3, enabled: true, config: { userId: 7 } },
			{ type: "SEND_TO_ADMIN", stepNumber: 4, enabled: true }
		]
	};
	let fingerprint: string | undefined;
	let requests = 0;
	const messages: unknown[][] = [];
	const stub = (path: string, exports: object) => { require.cache[require.resolve(path)] = { exports } as NodeModule; };
	stub("../services/prisma.service", { __esModule: true, default: {
		wppMessageFlow: { findUnique: async () => flow },
		messageFlowPublication: { findUnique: async () => fingerprint === undefined ? null : { fingerprint } }
	} });
	stub("../services/message-flow-http-integrations", { flowHttpIntegrations: {
		async lookup(instance: string, integration: number, params: Record<string, string>, signal: AbortSignal) {
			assert.equal(instance, flow.instance);
			assert.equal(integration, 15);
			assert.deepEqual({ ...params }, { ativo: true, id: 7 });
			assert.equal(signal.aborted, false);
			requests++;
			return { itens: [{ status: "fixture-response-value" }] };
		}
	} });
	const { registerAllSteps } = require("./register-steps") as typeof import("./register-steps");
	const { default: Factory } = require("./message-flow.factory") as typeof import("./message-flow.factory");
	registerAllSteps();
	const contact = { id: 7, instance: "fixture", name: "Contato" } as WppContact;
	const message = createFlowEntry(contact, "", new Date(), "call");
	const logger = { log: (...args: unknown[]) => { messages.push(args); }, failed: (error: unknown) => { throw error; } };

	const unpublished = await Factory.createMessageFlow(flow.instance, flow.sectorId);
	assert.equal((await unpublished.getChatPayload(logger, contact, message)).userId, -1);
	fingerprint = inboundFlowFingerprint(flow);
	const published = await Factory.createMessageFlow(flow.instance, flow.sectorId);
	assert.equal((await published.getChatPayload(logger, contact, message, undefined, { allowHttpLookup: false })).userId, -1);
	assert.equal((await published.getChatPayload(logger, contact, { ...message, instance: "outside" })).userId, -1);
	assert.equal(requests, 0);
	assert.equal((await published.getChatPayload(logger, contact, message)).userId, 7);
	assert.equal(requests, 1);
	assert.doesNotMatch(JSON.stringify(messages), /fixture-response-value/);
});
