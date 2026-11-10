import { UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import prisma from "./prisma.service";
import parameters from "./parameters.service";
import instances from "./instances.service";
import { parseMonitorRequest, parseSlaMinutes, type MonitorSearchInput, type MonitorCategory } from "./odim-modern-monitor/monitor-contract";
import { buildMonitorQuery, monitorLike, type MonitorQueryContext } from "./odim-modern-monitor/monitor-query";
import { monitorChannelQuery } from "./odim-modern-monitor/monitor-channels";

async function admission(session: SessionData) {
  if (session.instance !== "odim" || session.role !== "ADMIN") throw new UnauthorizedError("Monitor scope unavailable");
  const flags = await parameters.getSessionParams(session);
  if (flags["feature_new_frontend_enabled"] !== "true" || flags["feature_odim_usable_copy_enabled"] !== "true")
    throw new UnauthorizedError("Modern monitor unavailable");
  return flags;
}

/** Odim-only additions: retain the existing shared/search/operational-copy handlers. */
export async function getOdimModernMonitorChannels(session: SessionData, input: { page?: unknown; search?: unknown }) {
  await admission(session);
  const { page, ...query } = monitorChannelQuery(session, input);
  const [items, totalCount] = await Promise.all([
    prisma.wppClient.findMany(query), prisma.wppClient.count({ where: query.where })
  ]);
  return { items, totalCount, page, pageSize: 20 };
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
  const categories: MonitorCategory[] = [];
  if (filters.categories.showCustomerChats) categories.push("wpp");
  if (filters.categories.showInternalChats || filters.categories.showInternalGroups) categories.push("internal");
  if (filters.categories.showSchedules) categories.push("schedule");
  const summary = { inProgress: 0, waitingAgent: 0, waitingCustomer: 0, unread: 0, overdue: 0, scheduled: 0, slaMinutes };
  // Read categories sequentially; each query is tenant-bound and has a five-second MySQL deadline.
  for (const category of categories) {
    const query = buildMonitorQuery(category, context);
    const [row] = await prisma.$queryRawUnsafe<Array<Record<string, bigint | number | null>>>(
      "SELECT /*+ MAX_EXECUTION_TIME(5000) */ SUM(operational_status IN ('in_progress','waiting_agent','waiting_customer')) AS inProgress, " +
      "SUM(operational_status='waiting_agent') AS waitingAgent, SUM(operational_status='waiting_customer') AS waitingCustomer, " +
      "SUM(unread_count>0) AS unread, SUM(sla_breached=1) AS overdue, SUM(upcoming=1) AS scheduled FROM (" + query.sql + ") monitor_summary",
      ...query.params);
    for (const key of ["inProgress", "waitingAgent", "waitingCustomer", "unread", "overdue", "scheduled"] as const)
      summary[key] += Number(row?.[key] ?? 0);
  }
  return summary;
}
