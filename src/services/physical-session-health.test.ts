import assert from "node:assert/strict";
import { test } from "node:test";
import { channelMembers, physicalScope, PhysicalSessionHistory, sessionHealth } from "./physical-session-health";
import type { RemoteSessionDirectoryItem, RemoteSessionInfo } from "../types/remote-client.types";
import type { WhatsappFunctionalHealth } from "./wwebjs-health-check.service";
import { currentDatabaseTenant } from "../utils/database-tenant-context";
import type { DatabaseClient } from "./prisma.service";

const now = Date.now(), iso = (ms: number) => new Date(ms).toISOString();
const primary: RemoteSessionDirectoryItem = { sessionId: "a", instance: "alpha", clientId: 8, library: "ZAPO",
	monitorGroupId: "g", monitorRole: "PRIMARY", authBatchId: null, authQueueStatus: null, available: true, enabled: true, connectionState: "CONNECTED" };
const shadow: RemoteSessionDirectoryItem = { ...primary, sessionId: "b", clientId: 1005, monitorRole: "SHADOW", library: "BAILEYS" };
const reading = { latest: { scope_hash: "scope", state: "CONNECTED", changed_ms: now - 120_000, observed_ms: now, connected_ms: now - 120_000, drops: 2 } };
const probe = { startedAt: iso(now - 60_000), completedAt: iso(now - 10_000), expiresAt: iso(now + 60_000),
	responseDispatchStatus: "PASSED", receiveStatus: "PASSED", latencyMs: 450 } as WhatsappFunctionalHealth;

test("physical scope isolates logical channel, host, tenant, and reused provider name", () => {
	const base = physicalScope("alpha", 8, "http://one/", "a");
	assert.equal(base, physicalScope("alpha", 8, "http://one", "a"));
	for (const changed of [physicalScope("beta", 8, "http://one", "a"), physicalScope("alpha", 9, "http://one", "a"),
		physicalScope("alpha", 8, "http://two", "a"), physicalScope("alpha", 8, "http://one", "b")]) assert.notEqual(base, changed);
	assert.deepEqual(channelMembers([shadow, primary, { ...shadow, instance: "beta" }, { ...shadow, monitorGroupId: "other" }], "alpha", 8), [primary, shadow]);
	assert.deepEqual(channelMembers([primary, shadow], "alpha", shadow.clientId), []);
	assert.deepEqual(channelMembers([primary, { ...primary, sessionId: "another", clientId: 91 }, shadow], "alpha", 8), []);
});

test("member receipt is classified only after the shared responder sent its reply and after connection change", () => {
	assert.equal(sessionHealth(primary, reading, probe, now).stability, "STABLE");
	assert.equal(sessionHealth(shadow, reading, { ...probe, receiveStatus: "FAILED" }, now).stability, "UNSTABLE");
	const responderFailure = sessionHealth(shadow, reading, { ...probe, responseDispatchStatus: "FAILED", receiveStatus: "FAILED" }, now);
	assert.equal(responderFailure.stability, "ATTENTION");
	assert.equal(responderFailure.receiveCheck?.status, "SKIPPED");
	assert.equal(sessionHealth(primary, reading, { ...probe, startedAt: iso(now - 150_000) }, now).stability, "ATTENTION");
	assert.equal(sessionHealth(primary, undefined, probe, now).stability, "NO_DATA");
	assert.equal(sessionHealth({ ...primary, enabled: false }, reading, probe, now).stability, "OFF");
	const changed = sessionHealth({ ...primary, connectionState: "DISCONNECTED" }, reading, probe, now);
	assert.equal(changed.connectedSince, null);
	assert.equal(changed.stability, "NO_DATA");
	assert.equal(changed.disconnections24h, 2);
});

test("scoped observations are whitelisted, retained, and read without sharing counts with another session", async () => {
	const scope = physicalScope("alpha", 8, "http://one", "a");
	const sql: string[] = [];
	const db = {
		$executeRawUnsafe: async (query: string, ...args: unknown[]) => {
			assert.equal(currentDatabaseTenant(), "alpha"); sql.push(query);
			assert.equal(args[0], scope);
			assert.equal(args.includes("message-content"), false); return 1;
		},
		$queryRawUnsafe: async (query: string, ...params: unknown[]) => {
			assert.equal(currentDatabaseTenant(), "alpha"); assert.ok(params.includes(scope));
			return query.includes("summary.drops") ? [{ ...reading.latest, scope_hash: scope }] : [{ state: "CONNECTED", changed_ms: now - 120_000 }];
		}
	} as unknown as DatabaseClient;
	const history = new PhysicalSessionHistory(db);
	const info = { sessionId: "a", state: "CONNECTED", observedAt: iso(now), stateChangedAt: iso(now - 120_000),
		connectedSince: null, lastDisconnectReason: "message-content" } as RemoteSessionInfo;
	await history.record("alpha", 8, "http://one", primary, { ...info, sessionId: "wrong" });
	await history.record("beta", 8, "http://one", primary, info);
	assert.equal(sql.length, 0);
	await history.record("alpha", 8, "http://one", primary, info);
	assert.equal(sql.length, 1);
	assert.ok(sql[0]?.includes("ON DUPLICATE KEY UPDATE"));
	const readings = await history.read("alpha", [scope, "another"], true);
	assert.deepEqual(readings.get(scope)?.events, [{ state: "CONNECTED", occurredAt: iso(now - 120_000), reason: null }]);
	assert.equal(readings.has("another"), false);
	assert.equal(currentDatabaseTenant(), null);
});
