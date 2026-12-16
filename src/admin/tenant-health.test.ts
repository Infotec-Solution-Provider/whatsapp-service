import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { type Prisma } from "@prisma/client";
import { emptyMessageHealth } from "../services/channel-message-health";
import type { WhatsappFunctionalHealth } from "../services/wwebjs-health-check.service";
import { currentDatabaseTenant } from "../utils/database-tenant-context";

const now = new Date("2026-12-02T15:00:00.000Z");
const at = (seconds: number) => new Date(now.valueOf() - seconds * 1000);
const observedAt = at(3);
const snapshot = { state: "CONNECTED", stateChangedAt: at(600), lastObservedAt: observedAt, consecutivePollFailures: 0 };
const probe: WhatsappFunctionalHealth = {
  clientId: 4, sessionId: "remote-4", groupId: "remote", role: "PRIMARY", library: "ZAPO", correlationId: "probe",
  startedAt: at(100).toISOString(), completedAt: at(95).toISOString(), expiresAt: at(-100).toISOString(),
  dispatchStatus: "PASSED", officialReceiveStatus: "PASSED", responseDispatchStatus: "PASSED", receiveStatus: "PASSED",
  officialReceivedAt: at(98).toISOString(), responseDispatchedAt: at(97).toISOString(), receivedAt: at(96).toISOString(),
  latencyMs: 4000, reason: "secret provider context",
};

async function run() {
  let unableToList = false;
  const db = {
    wppClient: { async findMany(args: { where: { instance: string } }) {
      assert.equal(currentDatabaseTenant(), "tenant-a");
      assert.equal(args.where.instance, "tenant-a");
      if (unableToList) throw new Error("private connection details");
      return [
        { id: 4, name: "Remote", type: "REMOTE", isActive: true, sessionSnapshot: snapshot,
          phone: null, remoteClientUrl: "https://secret-internal-host" },
        { id: 5, name: "WABA", type: "WABA", isActive: true, sessionSnapshot: null, phone: null, remoteClientUrl: null },
        { id: 6, name: "Gupshup", type: "GUPSHUP", isActive: true, sessionSnapshot: null, phone: null, remoteClientUrl: null },
        { id: 7, name: "Legacy", type: "WWEBJS", isActive: true, sessionSnapshot: null, phone: null, remoteClientUrl: null },
        { id: 8, name: "Inativo", type: "REMOTE", isActive: false, sessionSnapshot: null, phone: null, remoteClientUrl: null },
      ];
    } },
    wppMessage: { findMany: async () => [] }, remoteInboundEventInbox: { findMany: async () => [] },
    wppMessageProcessingQueue: { findMany: async () => [] },
    $queryRaw: async (query: Prisma.Sql) => {
      assert.equal(currentDatabaseTenant(), "tenant-a");
      assert.ok(query.values.includes("tenant-a"));
      assert.ok(!query.values.includes(8), "disabled channels are excluded from operational queries");
      return [];
    },
  };
  class MockWwebjs {
    constructor(readonly instance: string) {}
    readonly isReady = true;
    readonly wwebjs = { pupPage: { isClosed: () => false }, getState: async () => "UNPAIRED" };
  }
  for (const [path, value] of Object.entries({
    "../services/prisma.service": db,
    "../services/wwebjs-health-check.service": { getLatest: (instance: string, clientId: number, url: string) => {
      assert.deepEqual([instance, clientId, url], ["tenant-a", 4, "https://secret-internal-host"]);
      return { ...probe, completedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 1000).toISOString() };
    } },
    "../services/whatsapp.service": { getClient: (id: number) => id === 7 ? new MockWwebjs("tenant-a")
      : { instance: id === 6 ? "tenant-b" : "tenant-a" } },
    "../whatsapp-client/wwebjs-whatsapp-client": MockWwebjs,
  })) {
    const id = require.resolve(path);
    require.cache[id] = { id, filename: id, loaded: true, exports: { __esModule: true, default: value },
      children: [], paths: [], path: "", parent: module, require, isPreloading: false };
  }
  const { readChannelTraffic, channelMessageCheck, remoteSessionCheck, getWhatsappTenantHealth } =
    require("./tenant-health") as typeof import("./tenant-health");

  const sqlite = new DatabaseSync(":memory:");
  sqlite.function("regexp", (pattern, value) => value !== null && new RegExp(String(pattern)).test(String(value)) ? 1 : 0);
  sqlite.exec("CREATE TABLE messages (client_id INTEGER, instance TEXT, `from` TEXT, status TEXT, sent_at TEXT, status_timestamp TEXT, body TEXT)");
  const insert = sqlite.prepare("INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, 'private message')");
  insert.run(4, "tenant-a", "person", "RECEIVED", at(60).toISOString(), null);
  insert.run(4, "tenant-a", "thirdparty:alert", "RECEIVED", at(1).toISOString(), null);
  insert.run(4, "tenant-a", "me:5", "READ", at(80).toISOString(), String(at(50).valueOf()));
  insert.run(4, "tenant-a", "bot:1", "RECEIVED", at(70).toISOString(), "malformed");
  insert.run(4, "tenant-a", "me:5", "READ", at(69).toISOString(), String(at(-500).valueOf()));
  insert.run(5, "tenant-a", "user:42", "SENT", at(6).toISOString(), null);
  insert.run(6, "tenant-a", "me:6", "RECEIVED", at(50).toISOString(), null);
  insert.run(7, "tenant-b", "person", "RECEIVED", at(10).toISOString(), null);
  insert.run(7, "tenant-a", "person", "READ", at(2701).toISOString(), null);
  insert.run(8, "tenant-a", "person", "READ", at(1).toISOString(), null);
  const sqlDb = {
    async $queryRaw(query: Prisma.Sql) {
      assert.ok(!query.sql.includes("body"));
      const values = query.values.map(value => {
        if (value instanceof Date) return value.toISOString();
        if (typeof value === "number" || typeof value === "string") return value;
        return assert.fail("unexpected SQL bind value");
      });
      return sqlite.prepare(query.sql).all(...values);
    },
  } as unknown as Parameters<typeof readChannelTraffic>[0];
  const traffic = await readChannelTraffic(sqlDb, "tenant-a", [4, 5, 6, 7], now);
  sqlite.close();
  assert.deepEqual([...traffic.keys()], [4, 5, 6]);
  const noFailures = emptyMessageHealth(now.valueOf());
  const observedReceipt = channelMessageCheck("send", now, null, traffic.get(4), noFailures, true);
  assert.equal(observedReceipt.reason, "RECENT_RECEIPT");
  assert.equal(observedReceipt.evidenceAt, at(50).toISOString());
  assert.equal(channelMessageCheck("send", now, null, traffic.get(5), noFailures, true).reason, "RECENT_SEND_ACCEPTED");
  assert.equal(channelMessageCheck("send", now, null, traffic.get(6), noFailures, true).reason, "RECENT_RECEIPT_MESSAGE_TIME");
  assert.equal(channelMessageCheck("receive", now, null, traffic.get(4), noFailures, true).evidenceAt, at(60).toISOString());
  assert.equal(channelMessageCheck("receive", now, null, undefined, noFailures, true).reason, "NO_RECENT_EVIDENCE");

  const shadow = { ...probe, role: "SHADOW" as const };
  assert.equal(channelMessageCheck("send", now, shadow, undefined, noFailures, true).status, "unknown");
  assert.equal(channelMessageCheck("receive", now, shadow, undefined, noFailures, true).reason, "FUNCTIONAL_PROBE_PASSED");
  const failedResponder = { ...probe, responseDispatchStatus: "FAILED" as const, receiveStatus: "FAILED" as const };
  assert.equal(channelMessageCheck("receive", now, failedResponder, undefined, noFailures, true).status, "unknown");
  const failedSend = { ...probe, dispatchStatus: "FAILED" as const };
  assert.equal(channelMessageCheck("send", now, failedSend, undefined, noFailures, true).status, "failed");
  assert.equal(channelMessageCheck("send", now, failedSend, traffic.get(4), noFailures, true).reason, "RECENT_RECEIPT");
  assert.equal(channelMessageCheck("receive", now, probe, undefined, { ...noFailures, receiveFailed: 3 }, true).reason, "MESSAGE_FAILURES");
  assert.equal(channelMessageCheck("receive", now, probe, undefined, { ...noFailures, oldestReceivePendingAt: at(301).toISOString() }, true).reason, "MESSAGE_DELAY");
  assert.equal(channelMessageCheck("send", now, null, undefined, noFailures, false).reason, "MESSAGE_DATA_INCOMPLETE");
  assert.equal(remoteSessionCheck(snapshot, now).status, "ok");
  assert.equal(remoteSessionCheck({ ...snapshot, lastObservedAt: at(46) }, now).status, "warning");
  assert.equal(remoteSessionCheck({ ...snapshot, lastObservedAt: at(91) }, now).status, "failed");

  const command = { action: "getTenantHealth", environment: "homolog", source: "channels", tenant: "tenant-a" } as const;
  await assert.rejects(getWhatsappTenantHealth({ ...command, source: "storage" }));
  const result = await getWhatsappTenantHealth(command);
  assert.equal(result.status.status, "ok");
  assert.equal(result.clients[1]?.session.reason, "CLIENT_LOADED");
  assert.equal(result.clients[2]?.session.reason, "CLIENT_NOT_LOADED", "runtime belonging to another tenant cannot count");
  assert.equal(result.clients[3]?.session.reason, "SESSION_DISCONNECTED", "an old ready flag cannot override the current state");
  assert.equal(result.clients[4]?.session.reason, "CHANNEL_DISABLED");
  assert.doesNotMatch(JSON.stringify(result), /secret|private/);
  unableToList = true;
  const failure = await getWhatsappTenantHealth(command);
  assert.equal(failure.status.reason, "CHANNEL_DATA_UNAVAILABLE");
  assert.doesNotMatch(JSON.stringify(failure), /private/);
  console.log("Tenant WhatsApp health: scoped SQL, independent receipt and inbound evidence, probes, running clients, and safe failures passed");
}

void run().catch(error => { console.error(error); process.exitCode = 1; });
