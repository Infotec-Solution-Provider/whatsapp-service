import { UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import prisma from "./prisma.service";
import parameters from "./parameters.service";
import instances from "./instances.service";
import { parseMonitorRequest, parseSlaMinutes, type MonitorSearchInput } from "./odim-modern-monitor/monitor-contract";
import { monitorLike, type MonitorQueryContext } from "./odim-modern-monitor/monitor-query";
import { monitorChannelQuery } from "./odim-modern-monitor/monitor-channels";
import { readOdimMonitorHistory, type MonitorHistoryInput, type MonitorHistoryRow } from "./odim-modern-monitor/monitor-history";
import messagePresentation from "./message-presentation.service";
import { readOdimModernSummary } from "./odim-modern-monitor/monitor-summary";
import { hasModernMonitorScope, isModernMonitorEnabled } from "./odim-modern-monitor/monitor-access";
import { observeMonitorRead } from "./odim-modern-monitor/monitor-query-observation";

async function admission(session: SessionData) {
  if (!hasModernMonitorScope(session)) throw new UnauthorizedError("Monitor scope unavailable");
  const flags = await parameters.getSessionParams(session);
  if (!isModernMonitorEnabled(session.instance, flags))
    throw new UnauthorizedError("Modern monitor unavailable");
  return flags;
}

/** Explicit modern additions retain the existing shared/search/operational-copy handlers. */
export async function getOdimModernMonitorChannels(session: SessionData, input: { page?: unknown; search?: unknown }) {
  await admission(session);
  const { page, ...query } = monitorChannelQuery(session, input);
  const [items, totalCount] = await Promise.all([
    prisma.wppClient.findMany(query), prisma.wppClient.count({ where: query.where })
  ]);
  return { items, totalCount, page, pageSize: 20 };
}

export async function getOdimModernMonitorHistory(session: SessionData, input: MonitorHistoryInput) {
  await admission(session);
  return loadMonitorHistory(session, input);
}

export function getLegacyInternalMonitorHistory(session: SessionData, input: Omit<MonitorHistoryInput, "type">) {
  if (session.role !== "ADMIN") throw new UnauthorizedError("Acesso restrito a administradores.");
  return loadMonitorHistory(session, { ...input, type: "internal" });
}

async function loadMonitorHistory(session: SessionData, input: MonitorHistoryInput) {
  const history = await readOdimMonitorHistory((sql, ...params) => prisma.$queryRawUnsafe<MonitorHistoryRow[]>(sql, ...params), session, input);
  const all = [...new Map([...history.messages, ...history.quotedMessages].map(row => [Number(row["id"]), row])).values()];
  const presentable = all.map(row => ({ ...row, id: Number(row["id"]), instance: session.instance,
    status: String(row["status"] ?? ""), clientId: row["clientId"] == null ? null : Number(row["clientId"]),
    ...(input.type === "internal" ? { internalChatId: Number(input.id) } : {}) }));
  const hydrated = await messagePresentation.hydrate(session.instance, presentable, input.type === "internal" ? "internal" : "wpp");
  const byId = new Map(hydrated.map(row => [row.id, row]));
  return { messages: history.messages.map(row => byId.get(Number(row["id"]))!), quotedMessages: history.quotedMessages.map(row => byId.get(Number(row["id"]))!), nextCursor: history.nextCursor };
}

export async function getOdimModernMonitorSummary(session: SessionData, input: MonitorSearchInput) {
  const flags = await admission(session);
  const { filters } = parseMonitorRequest(input);
  // The status tabs are summaries of the current non-status filters, as in the candidate UI contract.
  filters.operationalStatus = "all";
  const slaMinutes = parseSlaMinutes(flags["monitor:sla_minutes"]);
  const customers = filters.searchText && ["all", "customer"].includes(filters.searchColumn) &&
    (filters.categories.showCustomerChats || filters.categories.showSchedules)
    ? await instances.executeQuery<Array<{ CODIGO: number }>>(session.instance,
      "SELECT CODIGO FROM clientes WHERE RAZAO LIKE ? ESCAPE '=' OR CPF_CNPJ LIKE ? ESCAPE '=' LIMIT 100",
      [monitorLike(filters.searchText), monitorLike(filters.searchText)]) : [];
  const context: MonitorQueryContext = { session, filters, local: false, slaMinutes, now: new Date(), customerIds: customers.map(row => Number(row.CODIGO)) };
  return observeMonitorRead(session.instance, "summary", filters, measure =>
    readOdimModernSummary(context, (sql, ...params) => measure("summary", () => prisma.$queryRawUnsafe<Array<Record<string, bigint | number | null>>>(sql, ...params))));
}
