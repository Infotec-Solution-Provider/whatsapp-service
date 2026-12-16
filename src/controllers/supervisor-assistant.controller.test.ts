import "express-async-errors";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";
import express, { type RequestHandler } from "express";
import { ConflictError, NotFoundError } from "@rgranatodutra/http-errors";
import { createSupervisorAssistantRouter } from "./supervisor-assistant.controller";
import type { assistantReceipts, AssistantReceipt } from "../services/supervisor-assistant-receipts";
import { assistantRevision } from "../services/supervisor-assistant-contract";

type Row = Exclude<Awaited<ReturnType<typeof assistantReceipts.find>>, undefined> & { revision: string; fence: string };

function fixture() {
	let enabled = true, resource = 7, effects = 0, loseResponse = false;
	let liveRole = "SUPERVISOR", liveSector = 1, liveActivity = "SIM";
	let outboundEnabled = false, outboundLookups = 0;
	const rows = new Map<string, Row>();
	const app = express();
	const auth: RequestHandler = (req, res, next) => {
		if (!req.get("authorization")) {
			res.sendStatus(401);
			return;
		}
		req.session = {
			userId: Number(req.get("x-test-user") ?? 5),
			instance: req.get("x-test-company") ?? "empresa-a",
			role: req.get("x-test-role") ?? "SUPERVISOR",
			sectorId: 1, name: "Pessoa supervisora"
		};
		next();
	};
	const receipts: typeof assistantReceipts = {
		async find(actor, operationId) {
			const row = rows.get(`${actor.instance}:${operationId}`);
			if (row && row.actor_id !== actor.userId) throw new NotFoundError("Recibo indisponível.");
			return row;
		},
		present(row) {
			return row.result_json ? { status: row.status, result: JSON.parse(row.result_json) } : { status: row.status };
		},
		async claim(actor, operationId, requestHash, revision, fence) {
			const key = `${actor.instance}:${operationId}`;
			const existing = rows.get(key);
			if (existing && existing.actor_id !== actor.userId) throw new NotFoundError("Recibo indisponível.");
			if (existing) {
				if (existing.request_hash !== requestHash) throw new ConflictError("Operação divergente.");
				return { receipt: this.present(existing) };
			}
			for (const [id, row] of rows) {
				if (!id.startsWith(`${actor.instance}:`) || row.actor_id !== actor.userId) continue;
				if (row.revision === revision || (row.fence === fence && row.status !== "EXECUTED")) {
					throw new ConflictError("Operação equivalente já usada.");
				}
			}
			const claimId = randomUUID();
			rows.set(key, { actor_id: actor.userId, claim_id: claimId, request_hash: requestHash, status: "EXECUTING",
				result_json: null, started_at: new Date(), revision, fence });
			return { claimId };
		},
		async complete(actor, operationId, claimId, receipt) {
			const row = rows.get(`${actor.instance}:${operationId}`)!;
			assert.equal(row.claim_id, claimId);
			row.status = receipt.status;
			row.result_json = receipt.result ? JSON.stringify(receipt.result) : null;
		}
	};
	app.use(createSupervisorAssistantRouter(auth, {
		getParameters: async () => ({
			feature_ai_enabled: "true", feature_ai_supervisor_enabled: "true", feature_ai_supervisor_actions_enabled: String(enabled),
			feature_ai_supervisor_outbound_enabled: String(outboundEnabled)
		}),
		getOperator: async (userId, token) => {
			assert.equal(token, "local-fixture");
			return { CODIGO: userId, ATIVO: liveActivity, NIVEL: liveRole, SETOR: liveSector };
		},
		prepare: async (_session, _token, action) => ({
			preview: { title: "Ação", details: [], target: { kind: "chat", id: 1 } },
			scope: { action, resource },
			run: async (operationId) => {
				effects++;
				await new Promise(resolve => setTimeout(resolve, 20));
				if (loseResponse) throw new Error("O efeito foi aplicado e a resposta não foi recebida.");
				return action.type === "SEND_WHATSAPP_TEXT"
					? { chatId: 12, clientId: 9, attemptKey: operationId, messageId: 13, sendStatus: "QUEUED" }
					: { chatId: 12 };
			}
		}),
		receipts,
		refreshReceipt: async (_session, operationId, receipt) => {
			if (receipt.result?.["attemptKey"] !== operationId) return receipt;
			outboundLookups++;
			return { ...receipt, result: { ...receipt.result, sendStatus: "DELIVERED" } };
		}
	}));
	return {
		app,
		disable: () => { enabled = false; },
		change: () => { resource++; },
		changeActor: (role: string, sector: number, active = "SIM") => {
			liveRole = role;
			liveSector = sector;
			liveActivity = active;
		},
		failAfterEffect: () => { loseResponse = true; },
		effects: () => effects,
		setOutbound: (value: boolean) => { outboundEnabled = value; },
		outboundLookups: () => outboundLookups
	};
}

test("confirmações paralelas, recibo privado, desligamento, alvo alterado e falha ambígua", async () => {
	const oldKey = process.env["SUPERVISOR_ASSISTANT_REVISION_KEY"];
	process.env["SUPERVISOR_ASSISTANT_REVISION_KEY"] = "fixture-key-exclusively-for-supervisor-tests";
	const subject = fixture();
	const server = subject.app.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address && typeof address !== "string");
	const root = `http://127.0.0.1:${address.port}`;
	const path = "/actions/START_WHATSAPP_CHAT";
	const headers = { authorization: "Bearer local-fixture", "content-type": "application/json" };
	const post = (suffix: string, body: unknown, extra = {}) =>
		fetch(root + path + suffix, { method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body) });
	const input = { contactId: 1 };
	const preview = async () => {
		const response = await post("/preview", { input });
		assert.equal(response.status, 200);
		return ((await response.json()) as { data: { revision: string } }).data.revision;
	};
	const receipt = async (response: Response) => ((await response.json()) as { data: AssistantReceipt }).data;
	try {
		const reviewedAt = Date.now();
		const actor = { userId: 5, instance: "empresa-a", role: "SUPERVISOR", sectorId: 1, name: "Pessoa supervisora" };
		const action = { type: "START_WHATSAPP_CHAT", input } as const;
		const scope = { contactId: 1 };
		const expiring = assistantRevision(actor, action, scope, undefined, reviewedAt);
		assert.equal(assistantRevision(actor, action, scope, expiring, reviewedAt + 15 * 60_000 - 1), expiring);
		assert.throws(() => assistantRevision(actor, action, scope, expiring, reviewedAt + 15 * 60_000), ConflictError);
		assert.equal((await post("/preview", { input }, { "x-test-role": "ATIVO" })).status, 403);
		assert.equal((await post("/preview", { input: { ...input, instance: "foreign" } })).status, 422);

		const stale = await preview();
		subject.change();
		assert.equal((await post("/execute", { input, revision: stale, operationId: randomUUID() })).status, 409);
		assert.equal(subject.effects(), 0);

		const reviewed = await preview();
		subject.changeActor("ATIVO", 1);
		assert.equal((await post("/execute", { input, revision: reviewed, operationId: randomUUID() })).status, 403);
		subject.changeActor("SUPERVISOR", 2);
		assert.equal((await post("/execute", { input, revision: reviewed, operationId: randomUUID() })).status, 403);
		subject.changeActor("SUPERVISOR", 1, "NAO");
		assert.equal((await post("/preview", { input })).status, 403);
		assert.equal(subject.effects(), 0);
		subject.changeActor("SUPERVISOR", 1);

		const revision = await preview();
		const operationId = randomUUID();
		const confirmation = { input, revision, operationId };
		const parallel = await Promise.all([post("/execute", confirmation), post("/execute", confirmation)]);
		assert(parallel.every(response => [200, 202].includes(response.status)));
		assert(parallel.some(response => response.status === 200));
		assert.equal(subject.effects(), 1);
		assert.deepEqual(await receipt(await post("/execute", confirmation)), { status: "EXECUTED", result: { chatId: 12 } });
		assert.equal((await post("/execute", { ...confirmation, operationId: randomUUID() })).status, 409);
		assert.equal((await post("/execute", { ...confirmation, input: { contactId: 2 } })).status, 409);
		for (const foreign of [{ "x-test-user": "15" }, { "x-test-company": "empresa-b" }]) {
			assert.equal((await fetch(root + "/receipts/" + operationId, { headers: { ...headers, ...foreign } })).status, 404);
		}

		subject.failAfterEffect();
		const uncertain = { input, revision: await preview(), operationId: randomUUID() };
		assert.deepEqual(await receipt(await post("/execute", uncertain)), { status: "UNKNOWN" });
		assert.deepEqual(await receipt(await post("/execute", uncertain)), { status: "UNKNOWN" });
		assert.equal((await post("/execute", { input, revision: await preview(), operationId: randomUUID() })).status, 409);
		assert.equal(subject.effects(), 2);

		subject.disable();
		assert.equal((await post("/preview", { input })).status, 403);
		assert.equal((await post("/execute", confirmation)).status, 403);
		assert.equal((await fetch(root + "/receipts/" + operationId, { headers })).status, 200);
	} finally {
		server.close();
		if (oldKey === undefined) delete process.env["SUPERVISOR_ASSISTANT_REVISION_KEY"];
		else process.env["SUPERVISOR_ASSISTANT_REVISION_KEY"] = oldKey;
	}
});

test("envio externo exige chave própria e o recibo pode consultar a fila somente para o autor", async () => {
	const oldKey = process.env["SUPERVISOR_ASSISTANT_REVISION_KEY"];
	process.env["SUPERVISOR_ASSISTANT_REVISION_KEY"] = "fixture-key-exclusively-for-supervisor-tests";
	const subject = fixture();
	const server = subject.app.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address && typeof address !== "string");
	const root = `http://127.0.0.1:${address.port}`;
	const headers = { authorization: "Bearer local-fixture", "content-type": "application/json" };
	const post = (path: string, body: unknown) => fetch(root + "/actions/SEND_WHATSAPP_TEXT/" + path, {
		method: "POST", headers, body: JSON.stringify(body)
	});
	const input = { chatId: 12, text: "Vou verificar seu pedido." };
	try {
		assert.equal((await post("preview", { input })).status, 403);
		subject.setOutbound(true);
		const preview = await post("preview", { input });
		assert.equal(preview.status, 200);
		const { data: { revision } } = await preview.json() as { data: { revision: string } };
		const operationId = randomUUID();
		const confirmation = { input, revision, operationId };
		subject.setOutbound(false);
		assert.equal((await post("execute", confirmation)).status, 403);
		assert.equal(subject.effects(), 0);
		subject.setOutbound(true);
		const queued = await post("execute", confirmation);
		assert.equal(queued.status, 200);
		assert.deepEqual(await queued.json(), { data: { status: "EXECUTED",
			result: { chatId: 12, clientId: 9, attemptKey: operationId, messageId: 13, sendStatus: "QUEUED" } } });

		const path = root + "/receipts/" + operationId;
		assert.equal((await fetch(path, { headers: { ...headers, "x-test-user": "8" } })).status, 404);
		assert.equal(subject.outboundLookups(), 0);
		subject.setOutbound(false);
		const current = await fetch(path, { headers });
		assert.equal(current.status, 200);
		assert.deepEqual(await current.json(), { data: { status: "EXECUTED",
			result: { chatId: 12, clientId: 9, attemptKey: operationId, messageId: 13, sendStatus: "DELIVERED" } } });
		assert.equal(subject.outboundLookups(), 1);
		assert.equal(subject.effects(), 1);
	} finally {
		server.close();
		if (oldKey === undefined) delete process.env["SUPERVISOR_ASSISTANT_REVISION_KEY"];
		else process.env["SUPERVISOR_ASSISTANT_REVISION_KEY"] = oldKey;
	}
});
