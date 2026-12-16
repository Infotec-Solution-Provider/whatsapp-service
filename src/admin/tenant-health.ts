import { Prisma, type WppClientType } from "@prisma/client";
import { inboundSql } from "../services/monitor/monitor-query";
import prisma, { type DatabaseClient } from "../services/prisma.service";
import { ChannelMessageHealthReader } from "../services/channel-message-health.reader";
import { MESSAGE_STALLED_MS, type ChannelMessageHealth } from "../services/channel-message-health";
import { calculateTransportStability, type StabilitySnapshot } from "../services/remote-session-stability";
import healthProbe, { type WhatsappFunctionalHealth } from "../services/wwebjs-health-check.service";
import whatsapp from "../services/whatsapp.service";
import WwebjsClient from "../whatsapp-client/wwebjs-whatsapp-client";
import { isTenantSqlTargetPrepared } from "../tenant-sql/router";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { AdminProtocolError, type AdminCommand } from "./admin-protocol";

const TRAFFIC_WINDOW_MS = 45 * 60_000;
const LOCAL_STATE_TIMEOUT_MS = 2_000;

type CheckStatus = "ok" | "warning" | "failed" | "unknown" | "not_configured";
type CheckReason = "CHECKED" | "NO_CHANNELS" | "CHANNEL_DISABLED" | "CHANNEL_DATA_UNAVAILABLE" | "WHATSAPP_NOT_CONFIGURED" |
  "ONGOING_SESSION" | "SESSION_DISCONNECTED" | "SESSION_CONNECTING" | "SESSION_OBSERVATION_STALE" |
  "SESSION_OBSERVATION_UNAVAILABLE" | "CLIENT_NOT_LOADED" | "CLIENT_LOADED" | "NO_RECENT_EVIDENCE" |
  "RECENT_SEND_ACCEPTED" | "RECENT_RECEIPT" | "RECENT_RECEIPT_MESSAGE_TIME" | "RECENT_INBOUND" |
  "FUNCTIONAL_PROBE_PASSED" | "FUNCTIONAL_PROBE_FAILED" | "MESSAGE_FAILURES" | "MESSAGE_DELAY" | "MESSAGE_DATA_INCOMPLETE";
interface Check { status: CheckStatus; checkedAt: string | null; evidenceAt?: string; reason: CheckReason }
interface ChannelHealth {
  id: number;
  name: string;
  provider: WppClientType;
  phone: string | null;
  session: Check;
  receive: Check;
  send: Check;
}
interface WhatsappTenantHealth { status: Check; clients: ChannelHealth[] }
interface TrafficRow {
  clientId: number;
  receivedAt: Date | null;
  acceptedAt: Date | null;
  confirmedMessageAt: Date | null;
  confirmedEpoch: bigint | number | string | null;
}

function check(status: CheckStatus, now: Date, reason: CheckReason, evidenceAt?: Date | string | null): Check {
  const evidence = evidenceAt ? new Date(evidenceAt) : null;
  return { status, checkedAt: now.toISOString(), reason,
    ...(evidence && Number.isFinite(evidence.valueOf()) ? { evidenceAt: evidence.toISOString() } : {}) };
}

/** Only timestamps leave the database. SENT is provider acceptance, while an outbound receipt confirms delivery. */
export async function readChannelTraffic(db: Pick<DatabaseClient, "$queryRaw">, instance: string, ids: number[], now: Date) {
  if (!ids.length) return new Map<number, TrafficRow>();
  const since = new Date(now.valueOf() - TRAFFIC_WINDOW_MS);
  const outbound = Prisma.sql`(m.\`from\` LIKE 'me:%' OR m.\`from\` LIKE 'user:%' OR m.\`from\` LIKE 'bot:%')`;
  const delivered = Prisma.sql`${outbound} AND m.status IN ('RECEIVED', 'READ', 'DOWNLOADED')`;
  const rows = await db.$queryRaw<TrafficRow[]>(Prisma.sql`
    SELECT m.client_id AS clientId,
      MAX(CASE WHEN ${Prisma.raw(inboundSql("m"))} AND m.status IN ('RECEIVED', 'READ', 'DOWNLOADED') THEN m.sent_at END) AS receivedAt,
      MAX(CASE WHEN ${outbound} AND m.status = 'SENT' THEN m.sent_at END) AS acceptedAt,
      MAX(CASE WHEN ${delivered} THEN m.sent_at END) AS confirmedMessageAt,
      MAX(CASE WHEN ${delivered} AND m.status_timestamp REGEXP '^[0-9]{13}$'
        AND CAST(m.status_timestamp AS UNSIGNED) BETWEEN ${since.valueOf()} AND ${now.valueOf()}
        THEN CAST(m.status_timestamp AS UNSIGNED) END) AS confirmedEpoch
    FROM messages m
    WHERE m.instance = ${instance} AND m.client_id IN (${Prisma.join(ids)})
      AND m.sent_at BETWEEN ${since} AND ${now}
      AND m.status IN ('SENT', 'RECEIVED', 'READ', 'DOWNLOADED')
    GROUP BY m.client_id
  `);
  return new Map(rows.map(row => [Number(row.clientId), row]));
}

export function channelMessageCheck(
  direction: "send" | "receive", now: Date, probe: WhatsappFunctionalHealth | null,
  traffic: TrafficRow | undefined, issues: ChannelMessageHealth | undefined, trafficAvailable: boolean,
): Check {
  const sending = direction === "send";
  const count = sending ? issues?.sendTechnicalFailed : issues?.receiveFailed;
  const oldest = sending ? issues?.oldestSendPendingAt : issues?.oldestReceivePendingAt;
  if (oldest && now.valueOf() - Date.parse(oldest) > MESSAGE_STALLED_MS) return check("failed", now, "MESSAGE_DELAY", oldest);
  if (count && count >= 3) return check("failed", now, "MESSAGE_FAILURES", issues?.observedAt);

  let positive: Check | undefined;
  if (sending && traffic?.confirmedMessageAt) {
    const epoch = Number(traffic.confirmedEpoch);
    const receipt = epoch > 0 && Number.isFinite(epoch) ? new Date(epoch) : null;
    positive = check("ok", now, receipt ? "RECENT_RECEIPT" : "RECENT_RECEIPT_MESSAGE_TIME", receipt ?? traffic.confirmedMessageAt);
  } else if (!sending && traffic?.receivedAt) positive = check("ok", now, "RECENT_INBOUND", traffic.receivedAt);
  const probeCompletedAt = Date.parse(probe?.completedAt ?? "");
  if (probe && Date.parse(probe.expiresAt) > now.valueOf() && probeCompletedAt <= now.valueOf()) {
    const passed = sending
      ? probe.role === "PRIMARY" && probe.dispatchStatus === "PASSED" && probe.officialReceiveStatus === "PASSED"
      : probe.receiveStatus === "PASSED";
    const failed = sending
      ? probe.role === "PRIMARY" && probe.dispatchStatus === "FAILED"
      : probe.responseDispatchStatus === "PASSED" && probe.receiveStatus === "FAILED";
    const latestSuccess = Date.parse(positive?.evidenceAt ?? "");
    if (failed && !(latestSuccess > probeCompletedAt)) return check("failed", now, "FUNCTIONAL_PROBE_FAILED", probe.completedAt);
    if (passed) {
      const evidenceAt = (sending ? probe.officialReceivedAt : probe.receivedAt) ?? probe.completedAt;
      if (!positive || Date.parse(evidenceAt) > latestSuccess) positive = check("ok", now, "FUNCTIONAL_PROBE_PASSED", evidenceAt);
    }
  }
  if (!positive && sending && traffic?.acceptedAt) positive = check("warning", now, "RECENT_SEND_ACCEPTED", traffic.acceptedAt);

  if (oldest) return check("warning", now, "MESSAGE_DELAY", oldest);
  if (count || (sending && (issues?.sendUnclassifiedFailed || issues?.sendUnknown))) {
    return check("warning", now, "MESSAGE_FAILURES", issues?.observedAt);
  }
  if (!trafficAvailable || issues?.dataStatus !== "COMPLETE") {
    return check(positive ? "warning" : "unknown", now, "MESSAGE_DATA_INCOMPLETE", positive?.evidenceAt);
  }
  return positive ?? check("unknown", now, "NO_RECENT_EVIDENCE");
}

export function remoteSessionCheck(snapshot: StabilitySnapshot | null, now: Date): Check {
  const { level } = calculateTransportStability(snapshot, now.valueOf());
  if (level === "NO_DATA") return check("unknown", now, "SESSION_OBSERVATION_UNAVAILABLE");
  const age = now.valueOf() - (snapshot?.lastObservedAt.valueOf() ?? NaN);
  if (level === "LOGGED_OUT") return check("failed", now, "SESSION_DISCONNECTED", snapshot?.lastObservedAt);
  if (!Number.isFinite(age) || age > 90_000 || (snapshot?.consecutivePollFailures ?? 0) >= 3) {
    return check("failed", now, "SESSION_OBSERVATION_STALE", snapshot?.lastObservedAt);
  }
  if (level === "UNSTABLE") return check("failed", now, "SESSION_DISCONNECTED", snapshot?.lastObservedAt);
  if (snapshot?.state === "DISCONNECTED" || snapshot?.state === "ERROR") {
    return check("warning", now, "SESSION_DISCONNECTED", snapshot.lastObservedAt);
  }
  if (snapshot?.state !== "CONNECTED") return check("warning", now, "SESSION_CONNECTING", snapshot?.lastObservedAt);
  return level === "ATTENTION"
    ? check("warning", now, "SESSION_OBSERVATION_STALE", snapshot.lastObservedAt)
    : check("ok", now, "ONGOING_SESSION", snapshot.lastObservedAt);
}

async function wwebjsSessionCheck(client: WwebjsClient, now: Date): Promise<Check> {
  if (!client.wwebjs.pupPage) return check("unknown", now, "SESSION_OBSERVATION_UNAVAILABLE");
  if (client.wwebjs.pupPage.isClosed()) return check("failed", now, "SESSION_DISCONNECTED");
  let timeout: NodeJS.Timeout | undefined;
  try {
    const state = await Promise.race([
      client.wwebjs.getState(),
      new Promise<null>(resolve => { timeout = setTimeout(() => resolve(null), LOCAL_STATE_TIMEOUT_MS); }),
    ]);
    if (!state) return check("unknown", now, "SESSION_OBSERVATION_UNAVAILABLE");
    if (state === "CONNECTED" && client.isReady) return check("ok", now, "ONGOING_SESSION", now);
    if (["CONNECTED", "OPENING", "PAIRING"].includes(state)) return check("warning", now, "SESSION_CONNECTING", now);
    return check("failed", now, "SESSION_DISCONNECTED", now);
  } catch {
    return check("unknown", now, "SESSION_OBSERVATION_UNAVAILABLE");
  } finally {
    clearTimeout(timeout);
  }
}

const channelIssues = new ChannelMessageHealthReader(prisma);

export async function getWhatsappTenantHealth(command: AdminCommand): Promise<WhatsappTenantHealth> {
  const instance = command.tenant;
  if (command.action !== "getTenantHealth" || command.source !== "channels" || !instance) {
    throw new AdminProtocolError(400, "Consulta de saúde WhatsApp inválida.");
  }
  const now = new Date();
  if (tenantSqlEnabled() && !isTenantSqlTargetPrepared(prisma, instance)) {
    return { status: check("not_configured", now, "WHATSAPP_NOT_CONFIGURED"), clients: [] };
  }
  return withDatabaseTenant(instance, async () => {
    const clients = await prisma.wppClient.findMany({
      where: { instance },
      select: { id: true, name: true, type: true, phone: true, isActive: true, remoteClientUrl: true,
        sessionSnapshot: { select: { state: true, stateChangedAt: true, lastObservedAt: true, consecutivePollFailures: true } } },
      orderBy: [{ name: "asc" }, { id: "asc" }],
    }).catch(() => null);
    if (!clients) return { status: check("unknown", now, "CHANNEL_DATA_UNAVAILABLE"), clients: [] };
    if (!clients.length) return { status: check("not_configured", now, "NO_CHANNELS"), clients: [] };

    const activeIds = clients.filter(client => client.isActive).map(client => client.id);
    const [traffic, issues] = await Promise.all([
      readChannelTraffic(prisma, instance, activeIds, now).catch(() => null),
      channelIssues.read(instance, activeIds),
    ]);
    const results = await Promise.all(clients.map(async client => {
      const identity = { id: client.id, name: client.name, provider: client.type, phone: client.phone };
      if (!client.isActive) {
        const disabled = check("not_configured", now, "CHANNEL_DISABLED");
        return { ...identity, session: disabled, receive: disabled, send: disabled };
      }
      const loaded = whatsapp.getClient(client.id);
      let session: Check;
      if (loaded?.instance !== instance) session = check("failed", now, "CLIENT_NOT_LOADED");
      else if (client.type === "REMOTE") session = remoteSessionCheck(client.sessionSnapshot, now);
      else if (client.type === "WWEBJS") session = loaded instanceof WwebjsClient
        ? await wwebjsSessionCheck(loaded, now) : check("unknown", now, "SESSION_OBSERVATION_UNAVAILABLE");
      else session = check("ok", now, "CLIENT_LOADED", now);

      const probe = client.type === "REMOTE" && client.remoteClientUrl
        ? healthProbe.getLatest(instance, client.id, client.remoteClientUrl) : null;
      const observations = traffic?.get(client.id);
      const faults = issues.get(client.id);
      return { ...identity, session,
        receive: channelMessageCheck("receive", now, probe, observations, faults, traffic !== null),
        send: channelMessageCheck("send", now, probe, observations, faults, traffic !== null) };
    }));
    return { status: check("ok", now, "CHECKED"), clients: results };
  });
}
