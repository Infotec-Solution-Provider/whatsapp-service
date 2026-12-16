import "express-async-errors";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import express, { type RequestHandler } from "express";
import type { Prisma } from "@prisma/client";
import { businessChannelUrl, remoteControlBase } from "../utils/remote-control-host";

test("management and call endpoints resolve a tenant channel, peer and operator on the server", async t => {
	const forwarded: Array<{ url: string; owner?: string; body: unknown }> = [];
	const startedAt = "2026-12-08T19:00:00.000Z";
	const recordingCall = {
		id: "abc", direction: "OUTGOING", video: false, startedAt,
		connectedAt: "2026-12-08T19:00:20.000Z", endedAt: "2026-12-08T19:01:05.000Z", isOwner: true,
	};
	const incomingCall = { id: "incoming-fixture", direction: "INCOMING", video: false, startedAt, state: "incoming_ringing", isOwner: false };
	let hostOwner: string | undefined;
	const host = express().use(express.json()).use((req, res) => {
		if (req.path.startsWith("/api/internal/whatsapp-calls/")) {
			assert.equal(req.get("x-whatsapp-calls-instance"), "acme");
			const clientId = req.get("x-whatsapp-calls-client-id");
			assert.ok(clientId === "7" || clientId === "8");
			assert.equal(req.get("x-whatsapp-calls-key"), "k".repeat(32));
			if (req.path.endsWith("/incoming")) {
				assert.equal(clientId, "8");
				res.json({ offers: [{ ...incomingCall, peers: ["5551999999999@s.whatsapp.net"] }] });
				return;
			}
			assert.equal(req.query["peerJid"], "5551999999999@s.whatsapp.net");
			if (clientId === "8" && req.method === "GET") {
				res.json({ available: true, calls: [recordingCall, incomingCall], media: [{ callId: recordingCall.id }] });
				return;
			}
		} else {
			assert.equal(req.query["instance"], "acme");
			assert.equal(req.get("authorization"), "Bearer " + "m".repeat(32));
			assert.equal(req.get("x-whatsapp-actor-id"), "11");
		}
		const owner = req.get("x-whatsapp-calls-owner");
		forwarded.push({ url: req.path, ...(owner ? { owner } : {}), body: req.body });
		if (req.path.endsWith("/start")) {
			hostOwner = owner;
			res.json({ call: { ...recordingCall, connectedAt: null, endedAt: null, state: "ringing" } });
		} else if (req.path.endsWith("/%40primary")) {
			res.json({ available: true, calls: [{ ...recordingCall, isOwner: owner === hostOwner, state: "ended" }] });
		} else res.json({ ok: true, contactImportSupported: req.path === "/api/session-management/channels/7" });
	}).listen(0, "127.0.0.1");
	await once(host, "listening");
	t.after(() => host.close());
	const hostBase = `http://127.0.0.1:${(host.address() as { port: number }).port}`;
	const env = {
		WWEBJS_CONTROL_HOSTS: hostBase, WHATSAPP_CALLS_INTERNAL_KEY: "k".repeat(32), WWEBJS_SESSION_MANAGEMENT_TOKEN: "m".repeat(32),
		WHATSAPP_STORAGE: "central", WHATSAPP_CALL_RECORDING_DIRECTORY: "",
	};
	for (const [key, value] of Object.entries(env)) {
		const old = process.env[key];
		process.env[key] = value;
		t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
	}
	assert.equal(remoteControlBase(hostBase + "/sessions/physical"), hostBase);
	assert.equal(remoteControlBase(hostBase + "/another-service"), null);
	assert.equal(businessChannelUrl(hostBase + "/sessions/old", "acme", 7), hostBase + "/channels/acme/7");
	assert.equal(businessChannelUrl("https://legacy.invalid", "acme", 7), "https://legacy.invalid");

	const stub = (name: string, value: unknown) => {
		const filename = require.resolve(name);
		const previous = require.cache[filename];
		require.cache[filename] = { exports: { __esModule: true, default: value }, loaded: true } as NodeModule;
		t.after(() => { if (previous) require.cache[filename] = previous; else delete require.cache[filename]; });
	};
	const authenticate: RequestHandler = (req, res, next) => {
		const role = req.get("authorization");
		if (!role) { res.sendStatus(401); return; }
		req.session = {
			userId: Number(req.get("x-fixture-user") ?? 11),
			sectorId: Number(req.get("x-fixture-sector") ?? 2),
			instance: req.get("x-fixture-instance") ?? "acme",
			name: "Operador",
			role
		};
		next();
	};
	stub("../middlewares/is-authenticated.middleware", authenticate);
	stub("../middlewares/require-session-monitoring.middleware", ((_req, _res, next) => next()) as RequestHandler);
	stub("../services/remote-client.service", { hasRunningChannel: (instance: string, clientId: number) => instance === "acme" && clientId === 7 });
	const routedCalls: unknown[] = [];
	stub("../services/messages-distribution.service", { processIncomingCall: async (instance: string, offer: unknown) => {
		routedCalls.push({ instance, offer });
	} });
	stub("../services/chats.service", {
		getChatById: async (id: number, scope: { instance: string; actor: { userId: number } }) => {
			assert.equal(scope.instance, "acme");
			assert.equal(scope.actor.userId, 11);
			return id === 5 ? { contact: { instance: "acme", isOnlyAdmin: false } } : null;
		}
	});
	stub("../services/parameters.service", { canPlayConversationRecordings: async () => false });
	let assigned = true;
	let ownerId: number | null = 11;
	let walletId: number | null = null;
	let whatsappId: string | null = null;
	const walletMembers = new Set<number>();
	stub("../services/wallets.service", { getUserWallets: async ({ userId }: { userId: number }) =>
		walletMembers.has(userId) ? [{ id: 32 }] : [],
		hasMember: async (instance: string, id: number, userId: number) => {
		assert.equal(instance, "acme"); assert.equal(id, 32);
		return walletMembers.has(userId);
	} });
	let callRow: {
		instance: string; chatId: number; id: string; clientId: number; userId: number; ownerHash: string;
		direction: string; video: boolean; startedAt: Date; connectedAt: Date | null; endedAt: Date | null; hasRecording: boolean;
	} | null = null;
	stub("../services/prisma.service", {
		wppClient: { findMany: async ({ where }: { where: { instance: string } }) =>
			where.instance === "acme" ? [{ id: 8, remoteClientUrl: hostBase }] : [],
			findFirst: async ({ where }: { where: { id: number; instance: string; type: string; isActive: boolean } }) => {
			assert.equal(where.instance, "acme"); assert.equal(where.type, "REMOTE"); assert.equal(where.isActive, true);
			return where.id === 7 || where.id === 8 ? { remoteClientUrl: hostBase + "/sessions/old", phone: "5551888888888", sectors: [{ id: 2 }] } : null;
		} },
		wppChat: { findMany: async ({ where }: { where: Prisma.WppChatWhereInput }) => {
			assert.equal(where.isFinished, false);
			if (!assigned || where.instance !== "acme") return [];
			const allowed = where.OR?.some(rule => rule.userId === ownerId || (walletId !== null &&
				typeof rule.walletId === "object" && rule.walletId?.in?.includes(walletId)));
			return allowed ? [{ id: 5, contact: { name: "QA", instance: "acme", phone: "5551999999999", whatsappId } }] : [];
		}, findFirst: async ({ where }: { where: Prisma.WppChatWhereInput }) => {
			assert.equal(where.isFinished, false);
			if (!assigned || where.id !== 5 || where.instance !== "acme") return null;
			const matches = (scope: Prisma.WppChatWhereInput): boolean =>
				(scope.OR === undefined || scope.OR.some(matches)) &&
				(scope.userId === undefined || scope.userId === ownerId) &&
				(scope.sectorId === undefined || scope.sectorId === 2) &&
				(scope.walletId === undefined || (scope.walletId === null ? walletId === null : walletId !== null)) &&
				(scope.isFinished === undefined || scope.isFinished === false);
			return matches(where) ? { userId: ownerId, walletId,
				contact: { instance: "acme", phone: "5551999999999", whatsappId }, sector: { defaultClientId: 8 } } : null;
		} },
		wppMessage: { findFirst: async () => ({ clientId: 7 }) },
		$queryRawUnsafe: async (sql: string, instance: string, chatId: number, callId?: string) => {
			if (sql.includes("FROM chat_call_recordings") && callRow && callRow.instance === instance && callRow.chatId === chatId &&
				(callId === undefined || callRow.id === callId)) return [callRow];
			return [];
		},
		$executeRawUnsafe: async (sql: string, ...args: unknown[]) => {
			if (sql.startsWith("INSERT INTO chat_call_recordings")) {
				const [instance, chatId, id, clientId, userId, ownerHash, direction, video, startedAt, connectedAt, endedAt] =
					args as [string, number, string, number, number, string, string, boolean, Date, Date | null, Date | null];
				callRow ??= { instance, chatId, id, clientId, userId, ownerHash, direction, video, startedAt, connectedAt, endedAt, hasRecording: false };
			} else if (callRow && sql.includes("SET connected_at") && args[7] === callRow.ownerHash) {
				callRow.connectedAt ??= args[0] as Date;
				callRow.endedAt ??= args[1] as Date;
			} else if (callRow && sql.includes("SET has_recording = true")) {
				callRow.hasRecording = true;
			}
			return 1;
		},
		$transaction: async (task: (tx: unknown) => Promise<unknown>) => task({
			$executeRawUnsafe: async () => 1,
			$queryRawUnsafe: async () => [{ run_id: "fixture", status: "PENDING", scanned: 0, created: 0, existing: 0, skipped: 0,
				created_at: new Date(0), updated_at: new Date(0), error_code: null }]
		})
	});
	const router = (require("./whatsapp-control.controller") as typeof import("./whatsapp-control.controller")).default;
	const remoteEvents = (require("./remote-client.controller") as typeof import("./remote-client.controller")).default;
	const server = express().use(express.json(), router, remoteEvents.router).use(((err, _req, res, _next) =>
		res.status(err.statusCode ?? 403).json({ message: "Denied" })) as express.ErrorRequestHandler).listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/whatsapp`;
	const admin = { authorization: "ADMIN", "Content-Type": "application/json" };
	const topology = base + "/session-monitor/clients/7/topology";
	const capability = base + "/remote/7/event/ingress-capability";
	assert.deepEqual(await (await fetch(capability + "?instance=acme")).json(), { deduplication: "client-stanza-v1" });
	assert.equal((await fetch(capability + "?instance=another")).status, 404);
	assert.equal((await fetch(topology)).status, 401);
	assert.equal((await fetch(topology, { headers: { authorization: "USER" } })).ok, false);
	assert.equal(forwarded.length, 0);
	assert.equal((await fetch(topology + "/group", { method: "PUT", headers: admin, body: JSON.stringify({ expectedPhone: "123" }) })).status, 409);
	assert.equal((await fetch(topology + "/shadows", { method: "POST", headers: admin, body: JSON.stringify({ library: "WHATSMEOW", instance: "other" }) })).status, 201);
	assert.deepEqual(forwarded.at(-1)?.body, { library: "WHATSMEOW" });
	assert.equal((await fetch(topology + "/sessions/apoio-existente/enable", { method: "POST", headers: { authorization: "USER" } })).ok, false);
	assert.equal((await fetch(topology + "/sessions/apoio-existente/enable", { method: "POST", headers: admin })).status, 200);
	assert.equal(forwarded.at(-1)?.url, "/api/session-management/channels/7/sessions/apoio-existente/enable");
	assert.equal((await fetch(topology + "/delivery", { method: "PUT", headers: admin, body: JSON.stringify({ enabled: "true", expectedPrimarySessionId: "s1" }) })).status, 400);
	assert.equal((await fetch(topology + "/delivery", { method: "PUT", headers: admin, body: JSON.stringify({ enabled: true, expectedPrimarySessionId: "s1" }) })).status, 200);
	assert.deepEqual(forwarded.at(-1)?.body, { enabled: true, expectedPrimarySessionId: "s1" });
	const contactImport = topology + "/contact-import";
	assert.equal((await fetch(contactImport)).status, 401);
	assert.equal((await fetch(contactImport, { headers: { authorization: "USER" } })).ok, false);
	assert.equal((await fetch(base + "/session-monitor/clients/99/topology/contact-import", { headers: admin })).status, 404);
	assert.deepEqual(await (await fetch(contactImport, { headers: admin })).json(), { available: true, run: null });
	assert.equal((await fetch(contactImport, { method: "POST", headers: admin, body: JSON.stringify({ clientId: 99 }) })).status, 400);
	const accepted = await fetch(contactImport, { method: "POST", headers: admin, body: "{}" });
	assert.equal(accepted.status, 202);
	assert.deepEqual(await accepted.json(), { run: { id: "fixture", state: "PENDING", totals: { scanned: 0, created: 0, existing: 0, skipped: 0 },
		createdAt: "1970-01-01T00:00:00.000Z", updatedAt: "1970-01-01T00:00:00.000Z", error: null } });
	assert.equal(forwarded.some((row) => row.url.endsWith("/contacts")), false, "only the worker reads the directory");
	const headers = { ...admin, authorization: "USER", "x-whatsapp-call-tab": randomUUID() };
	const calls = base + "/chats/5/calls";
	const incoming = base + "/calls/incoming";
	const event = { type: "incoming-call-offered", instance: "acme", clientId: 8, callId: incomingCall.id };
	const sign = (callId: string) => createHmac("sha256", env.WHATSAPP_CALLS_INTERNAL_KEY)
		.update(JSON.stringify([event.type, event.instance, event.clientId, callId])).digest("hex");
	const callback = (signature: string, callId = event.callId) => fetch(base + "/remote/8/event", {
		method: "POST", headers: { "content-type": "application/json", "x-whatsapp-call-signature": signature },
		body: JSON.stringify({ ...event, callId }),
	});
	assert.equal((await callback("0".repeat(64))).status, 401);
	assert.equal((await callback(sign(event.callId), "already-ended")).status, 401);
	assert.equal((await callback(sign("already-ended"), "already-ended")).status, 204);
	assert.deepEqual(routedCalls, []);
	assert.equal((await callback(sign(event.callId))).status, 204);
	assert.deepEqual(routedCalls, [{ instance: "acme", offer: { clientId: 8, id: event.callId, startedAt,
		video: false, peers: ["5551999999999@s.whatsapp.net"] } }]);
	const receive = (actorHeaders: HeadersInit = headers) => fetch(incoming, { headers: actorHeaders }).then(res => res.json());
	const expectedOffer = { id: incomingCall.id, clientId: 8, video: false, startedAt, chatId: 5, name: "QA" };
	assert.equal((await fetch(incoming)).status, 401);
	assert.deepEqual(await receive(), { offers: [expectedOffer] });
	assert.deepEqual(await receive({ ...headers, "x-fixture-user": "12" }), { offers: [] });
	ownerId = null;
	walletId = 32;
	walletMembers.add(12);
	assert.deepEqual(await receive({ ...headers, "x-fixture-user": "12" }), { offers: [expectedOffer] });
	walletMembers.delete(12);
	assert.deepEqual(await receive({ ...headers, "x-fixture-user": "12" }), { offers: [] });
	ownerId = 11;
	walletId = null;
	const incomingQuery = "?incomingClientId=8&incomingCallId=" + incomingCall.id;
	const scopedCall = await (await fetch(calls + incomingQuery, { headers })).json();
	assert.deepEqual(scopedCall.calls, [incomingCall]);
	assert.deepEqual(scopedCall.media, []);
	assert.equal((await fetch(calls + "/start" + incomingQuery, { method: "POST", headers, body: JSON.stringify({ video: false }) })).status, 400);
	const start = () => fetch(calls + "/start", { method: "POST", headers, body: JSON.stringify({ video: false, peerJid: "other", clientId: 9 }) });
	const history = calls + "/history";
	const playback = calls + "/abc/recording";
	assert.deepEqual(await (await fetch(history, { headers })).json(), { calls: [], canPlay: false, nextCursor: null });
	assert.equal((await (await start()).json()).recordingEnabled, false);
	assert.deepEqual(forwarded.at(-1)?.body, { video: false, peerJid: "5551999999999@s.whatsapp.net" });
	const firstOwner = forwarded.at(-1)?.owner;
	assert.ok(firstOwner);
	await fetch(calls, { headers: { ...headers, "x-whatsapp-call-tab": randomUUID() } });
	assert.notEqual(forwarded.at(-1)?.owner, firstOwner);
	const previousCount = forwarded.length;
	assigned = false;
	assert.equal((await fetch(calls + "/abc/end", { method: "POST", headers })).status, 404);
	assert.equal(forwarded.length, previousCount);

	const directory = await mkdtemp(join(tmpdir(), "whatsapp-call-recording-"));
	process.env["WHATSAPP_CALL_RECORDING_DIRECTORY"] = directory;
	t.after(() => rm(directory, { recursive: true, force: true }));
	assigned = true;
	assert.equal((await (await start()).json()).recordingEnabled, true);
	const audioHeaders = { ...headers, "Content-Type": "audio/ogg; codecs=opus" };
	const audio = Buffer.from("OggSfixture audio");
	const upload = (body: Buffer, requestHeaders = audioHeaders) => fetch(playback, {
		method: "POST", body: new Uint8Array(body), headers: requestHeaders,
	});
	assert.equal((await upload(audio)).status, 409, "ringing calls cannot store audio");
	await fetch(calls, { headers: { ...headers, "x-whatsapp-call-tab": randomUUID() } });
	assert.equal((await upload(audio)).status, 409, "an unowned snapshot cannot authorize the recording");
	await fetch(calls, { headers });
	assigned = false;
	assert.equal((await upload(audio, { ...audioHeaders, "x-whatsapp-call-tab": randomUUID() })).status, 404);
	assert.equal((await upload(Buffer.from("not audio data"))).status, 415);
	const tooLarge = Buffer.alloc(24 * 1024 * 1024 + 1);
	assert.equal((await upload(tooLarge)).status, 413);
	const saved = await upload(audio);
	assert.deepEqual(await saved.json(), { id: "abc" }, "the same owner can finish saving after the chat closes");
	assert.equal((await upload(Buffer.from("OggSdifferent recording"))).status, 200);
	assert.equal((await readdir(directory)).length, 1, "retries retain a single recording");
	const list = await (await fetch(history, { headers })).json();
	assert.deepEqual(list, { calls: [{
		id: "abc", direction: "OUTGOING", video: false, startedAt, connectedAt: recordingCall.connectedAt,
		endedAt: recordingCall.endedAt, hasRecording: true, durationSeconds: 45,
	}], canPlay: false, nextCursor: null });
	assert.equal((await fetch(playback, { headers })).status, 403);
	const recording = await fetch(playback, { headers: { authorization: "ADMIN" } });
	assert.equal(recording.headers.get("content-type"), "audio/ogg");
	assert.equal(recording.headers.get("cache-control"), "private, no-store");
	assert.deepEqual(Buffer.from(await recording.arrayBuffer()), audio);
	assert.equal((await fetch(base + "/chats/6/calls/abc/recording", { headers: { authorization: "ADMIN" } })).status, 404);

	process.env["WHATSAPP_CALL_RECORDING_DIRECTORY"] = "";
	assigned = true;
	ownerId = -1;
	const supervisor = { ...headers, authorization: "ADMIN" };
	const startAs = (actor: Record<string, string>) =>
		fetch(calls + "/start", { method: "POST", headers: actor, body: JSON.stringify({ video: false }) });
	assert.equal((await (await fetch(calls, { headers: supervisor })).json()).available, true);
	assert.equal((await startAs(supervisor)).status, 200, "same-sector admin can call from the supervision queue");
	const owner = forwarded.at(-1)?.owner;
	const anotherAdmin = { ...supervisor, "x-fixture-user": "12" };
	const otherSnapshot = await (await fetch(calls, { headers: anotherAdmin })).json();
	assert.equal(otherSnapshot.calls[0].isOwner, false);
	assert.notEqual(forwarded.at(-1)?.owner, owner);
	const beforeForbidden = forwarded.length;
	for (const actor of [
		headers,
		{ ...supervisor, "x-fixture-sector": "3" },
		{ ...supervisor, "x-fixture-instance": "other" },
		{ ...supervisor, "x-fixture-user": "-1" }
	]) {
		assert.equal((await fetch(calls, { headers: actor })).status, 404);
		assert.equal((await startAs(actor)).status, 404);
	}
	ownerId = 22;
	assert.equal((await startAs(supervisor)).status, 404, "administrators cannot call in another operator's conversation");
	assert.equal(forwarded.length, beforeForbidden, "denied calls never reach the host");

	ownerId = null;
	walletId = 32;
	assert.equal((await startAs(headers)).status, 404);
	walletMembers.add(11);
	assert.equal((await startAs(headers)).status, 200, "a wallet member can place a call");
	whatsappId = "123456@g.us";
	assert.equal((await (await fetch(calls, { headers })).json()).available, false, "groups cannot place a call");
	assert.equal((await startAs(headers)).status, 409);
	whatsappId = null;
	walletMembers.clear();
	assert.equal((await fetch(calls + "/abc/end", { method: "POST", headers })).status, 404, "membership is checked again after revocation");
});
