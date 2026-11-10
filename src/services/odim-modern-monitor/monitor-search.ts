import { UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../../sdk-local";
import { safeDecode } from "../../utils/safe-encode";
import prisma from "../prisma.service";
import parameters from "../parameters.service";
import instances from "../instances.service";
import { parseMonitorRequest, parseSlaMinutes, type MonitorCategory, type MonitorFilters, type MonitorOperational, type MonitorRequest, type MonitorSearchInput } from "./monitor-contract";
import { buildMonitorQuery, inboundSql, monitorLike, monitorOrder, type MonitorQuery, type MonitorQueryContext } from "./monitor-query";

export type MonitorRow = Record<string, unknown>;
export type SearchExecute = (sql: string, ...params: unknown[]) => Promise<MonitorRow[]>;
const number = (value: unknown) => (value === null || value === undefined ? null : Number(value));
const iso = (value: unknown) => {
	const timestamp = number(value);
	return timestamp !== null && Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
};
export function mapMonitorRow(row: MonitorRow) {
	const category = row["category"] as MonitorCategory;
	const decoded = (value: unknown, message = false) => {
		if (value === null || value === undefined) return null;
		const text = String(value);
		return Number(row["text_encoded"]) === 1 || (message && row["instance"] === "vollo") ? safeDecode(text) : text;
	};
	const contactId = number(row["contact_id"]),
		customerId = number(row["customer_id"]);
	const contact =
		contactId === null
			? null
			: {
					id: contactId,
					name: decoded(row["contact_name"]) ?? "",
					phone: row["contact_phone"],
					phoneNumber: row["contact_phone"],
					customerId,
					WppMessage: []
				};
	const customer =
		customerId === null
			? null
			: {
					CODIGO: customerId,
					RAZAO: row["customer_name"] == null ? null : String(row["customer_name"]),
					FANTASIA: row["customer_fantasy"] == null ? null : String(row["customer_fantasy"]),
					CPF_CNPJ: row["customer_document"] ?? null,
					COD_ERP: row["customer_erp"] ?? null
				};
	const operational: MonitorOperational = {
		status: row["operational_status"] as MonitorOperational["status"],
		lastMessageAt: iso(row["lm_at"]),
		lastMessagePreview: decoded(row["lm_body"], true),
		waitingSince:
			row["operational_status"] === "waiting_agent" || row["operational_status"] === "waiting_customer"
				? iso(row["waiting_since"])
				: null,
		unreadCount: number(row["unread_count"]),
		channel: category === "internal" ? "INTERNAL" : null,
		lastMessageChannel: null,
		deliveryStatus:
			row["outgoing_status"] === null || row["outgoing_status"] === undefined
				? null
				: String(row["outgoing_status"]),
		slaBreached:
			row["sla_breached"] === null || row["sla_breached"] === undefined
				? null
				: Boolean(Number(row["sla_breached"]))
	};
	const lastMessage =
		row["lm_id"] === null || row["lm_id"] === undefined
			? null
			: {
					id: number(row["lm_id"]),
					instance: row["instance"],
					from: row["lm_from"],
					to: row["lm_to"],
					type: row["lm_type"],
					body: decoded(row["lm_body"], true),
					timestamp: String(row["lm_at"]),
					sentAt: iso(row["lm_at"]),
					status: row["lm_status"],
					clientId: number(row["lm_client_id"]),
					chatId: category === "wpp" ? number(row["id"]) : null,
					internalChatId: category === "internal" ? number(row["id"]) : null,
					contactId
				};
	const schedule =
		row["schedule_id"] === null
			? null
			: {
					id: number(row["schedule_id"]),
					instance: row["instance"],
					contactId,
					chatId: category === "wpp" ? number(row["id"]) : null,
					description: decoded(row["description"]),
					scheduledAt: iso(row["scheduled_at"]),
					scheduleDate: iso(row["schedule_date"]),
					scheduledBy: number(row["scheduled_by"]),
					scheduledFor: number(row["scheduled_for"]),
					sectorId: number(row["sector_id"])
				};
	return {
		id: Number(row["id"]),
		instance: String(row["instance"]),
		chatType: category === "schedule" ? undefined : category,
		type: row["type"],
		sectorId: number(row["sector_id"]),
		userId: number(row["user_id"]),
		creatorId: category === "internal" ? number(row["user_id"]) : null,
		botId: number(row["bot_id"]),
		resultId: number(row["result_id"]),
		contactId,
		contact,
		customer,
		avatarUrl: decoded(row["avatar_url"]),
		startedAt: iso(row["started_at"]),
		finishedAt: iso(row["finished_at"]),
		finishedBy: number(row["finished_by"]),
		isFinished: Boolean(Number(row["is_finished"])),
		isSchedule: Boolean(Number(row["is_schedule"])),
		isGroup: Boolean(Number(row["is_group"])),
		groupName: decoded(row["group_name"]),
		groupDescription: decoded(row["group_description"]),
		groupImageFileId: number(row["group_image_file_id"]),
		wppGroupId: row["wpp_group_id"],
		participants: [] as Array<{ userId: number; internalChatId: number; joinedAt: unknown; lastReadAt: unknown }>,
		messages: [],
		lastMessage,
		isUnread: (operational.unreadCount ?? 0) > 0,
		operational,
		...(category === "schedule" ? schedule : { schedule })
	};
}
export type MonitorItem = ReturnType<typeof mapMonitorRow>;

const fields = "id,category,started_at,finished_at,schedule_date,contact_name,group_name,operational_status,unread_count,lm_at,waiting_since,sla_breached,upcoming";
const epoch = (column: string) => `TIMESTAMPDIFF(MICROSECOND,'1970-01-01 00:00:00',${column})/1000`;
const deadline = "SELECT /*+ MAX_EXECUTION_TIME(5000) */ ";
const hasScheduleFilters = (f: MonitorFilters) => f.scheduledBy !== "all" || f.scheduledFor !== "all" || !!(f.scheduledAt.from || f.scheduledAt.to || f.scheduledTo.from || f.scheduledTo.to);
const scheduleJoin = "LEFT JOIN schedules sch ON sch.chat_id = c.id AND sch.instance = c.instance";

// Production lacks the schema's intended UNIQUE(chat_id). A matching chat is still one item;
// its displayed schedule is the latest matching link, rather than an arbitrary duplicate.
function deduplicateSchedules(query: MonitorQuery): MonitorQuery {
  return { sql: "SELECT * FROM (SELECT matched.*,ROW_NUMBER() OVER(PARTITION BY id ORDER BY scheduled_at DESC,schedule_id DESC) AS schedule_rank FROM (" + query.sql + ") matched) unique_schedule WHERE schedule_rank=1", params: query.params };
}

function openCandidates(context: MonitorQueryContext): MonitorQuery {
  let query = restrict(buildMonitorQuery("wpp", context), "c.is_finished=0");
  if (!hasScheduleFilters(context.filters) && context.filters.sortBy !== "scheduledAt") {
    if (!query.sql.includes(scheduleJoin)) throw new Error("MONITOR_SCHEDULE_JOIN_CHANGED");
    query = { sql: query.sql.replace(scheduleJoin, "").replace(/\bsch\.(?:id|description|scheduled_at|schedule_date|scheduled_by|scheduled_for)\b/g, "NULL"), params: query.params };
    return query;
  }
  return deduplicateSchedules(query);
}

/** Restrict the builder's owning table before any latest-message/SLA lookups, never after paging. */
function restrict(query: MonitorQuery, predicate: string, values: unknown[] = []): MonitorQuery {
  const anchor = "WHERE c.instance = ?";
  if (query.sql.split(anchor).length !== 2) throw new Error("MONITOR_SCOPE_ANCHOR_CHANGED");
  return { sql: query.sql.replace(anchor, anchor + " AND " + predicate), params: [query.params[0], ...values, ...query.params.slice(1)] };
}

/** Minimal owning-table filters. Latest refers to the final message, before any channel/text predicate. */
function whatsappBase(context: MonitorQueryContext, finished: boolean, latest: boolean, forCount = false): MonitorQuery & { hasSchedule: boolean } {
  const { filters: f, customerIds } = context;
  const clauses = ["c.instance=?", "c.is_finished=?"], params: unknown[] = [context.session.instance, finished ? 1 : 0];
  const add = (sql: string, ...values: unknown[]) => { clauses.push(sql); params.push(...values); };
  const range = (column: string, input: { from: string | null; to: string | null }) => {
    if (input.from) add(column + ">=?", new Date(input.from));
    if (input.to) add(column + "<=?", new Date(input.to));
  };
  if (!f.showBots) add("(c.bot_id IS NULL OR c.bot_id=0)");
  if (f.user !== "all") add("c.user_id=?", f.user);
  if (f.showOnlyScheduled) add("c.is_schedule=1");
  range("c.started_at", f.startedAt); range("c.finished_at", f.finishedAt);
  if (f.scheduledBy !== "all") add("sch.scheduled_by=?", f.scheduledBy);
  if (f.scheduledFor !== "all") add("sch.scheduled_for=?", f.scheduledFor);
  range("sch.scheduled_at", f.scheduledAt); range("sch.schedule_date", f.scheduledTo);
  if (f.lastMessageChannelId !== "all") add("lm.client_id=?", f.lastMessageChannelId);
  if (f.searchText) {
    const matches: string[] = [], values: unknown[] = [];
    const like = (column: string, value = f.searchText) => { matches.push(column + " LIKE ? ESCAPE '='"); values.push(monitorLike(value)); };
    if (["all", "name"].includes(f.searchColumn)) like("ct.name");
    if (["all", "phone"].includes(f.searchColumn)) {
      like("ct.phone"); const digits = f.searchText.replace(/\D/g, "");
      if (digits.length >= 3 && digits !== f.searchText) like("ct.phone", digits);
    }
    if (["all", "customer"].includes(f.searchColumn) && customerIds.length) {
      matches.push("ct.customer_id IN (" + customerIds.map(() => "?").join(",") + ")"); values.push(...customerIds);
    }
    if (["all", "message"].includes(f.searchColumn)) like("lm.body");
    add(matches.length ? "(" + matches.join(" OR ") + ")" : "1=0", ...values);
  }
  const hasSchedule = hasScheduleFilters(f) || !forCount && f.sortBy === "scheduledAt";
  const joins = " FROM chats c LEFT JOIN contacts ct ON ct.id=c.contact_id AND ct.instance=c.instance " +
    (hasSchedule ? "LEFT JOIN schedules sch ON sch.chat_id=c.id AND sch.instance=c.instance " : "") +
    (latest ? "LEFT JOIN messages lm ON lm.id=(SELECT final_message.id FROM messages final_message WHERE final_message.instance=c.instance AND final_message.chat_id=c.id ORDER BY final_message.sent_at DESC,final_message.id DESC LIMIT 1) AND lm.instance=c.instance " : "");
  return { sql: joins + "WHERE " + clauses.join(" AND "), params, hasSchedule };
}

function needsLatestFilter(f: MonitorFilters) { return f.lastMessageChannelId !== "all" || !!f.searchText && ["all", "message"].includes(f.searchColumn); }
function closedAllowed(f: MonitorFilters) { return f.showFinished && !f.showPendingResponseOnly && ["all", "unread"].includes(f.operationalStatus); }

/** Closed chats are always finished: skip interaction, pending and outgoing scans over the full archive. */
export function buildOdimClosedSearch(context: MonitorQueryContext, forCount = false, readOnly = false, unreadIds?: number[]): MonitorQuery {
  const f = context.filters;
  if (!forCount && !readOnly && f.sortBy === "urgency" && !f.showUnreadOnly && f.operationalStatus !== "unread") {
    const unread = buildOdimClosedSearch({ ...context, filters: { ...f, showUnreadOnly: true } }, false, false, unreadIds);
    const read = buildOdimClosedSearch(context, false, true, unreadIds);
    return { sql: unread.sql + " UNION ALL " + read.sql, params: [...unread.params, ...read.params] };
  }
  const latest = needsLatestFilter(f) || !forCount && ["urgency", "lastMessage"].includes(f.sortBy);
  const unreadNeeded = f.showUnreadOnly || f.operationalStatus === "unread" || !forCount && f.sortBy === "urgency";
  const unreadFilter = f.showUnreadOnly || f.operationalStatus === "unread";
  const base = whatsappBase(context, true, latest, forCount);
  const existsUnread = unreadIds === undefined ? "EXISTS(SELECT 1 FROM messages unread_message WHERE unread_message.instance=c.instance AND unread_message.chat_id=c.id AND unread_message.status<>'READ' AND (" + inboundSql("unread_message") + "))" : unreadIds.length ? "c.id IN (SELECT known_unread.id FROM JSON_TABLE(?, '$[*]' COLUMNS(id INT PATH '$')) known_unread)" : "0";
  // Keep the unread predicate directly on the owning table so MySQL can use a FirstMatch
  // semi-join. Alias filtering would repeat its correlated scan during sort/projection.
  const unread = readOnly ? "0" : unreadFilter ? "1" : unreadNeeded ? existsUnread : "0";
  const projection = `c.id,'wpp' AS category,${epoch("c.started_at")} AS started_at,${epoch("c.finished_at")} AS finished_at,${base.hasSchedule ? epoch("sch.schedule_date") : "NULL"} AS schedule_date,${base.hasSchedule ? epoch("sch.scheduled_at") : "NULL"} AS scheduled_at,${base.hasSchedule ? "sch.id" : "NULL"} AS schedule_id,ct.name AS contact_name,NULL AS group_name,'finished' AS operational_status,${unread} AS unread_count,${latest ? "CAST(lm.timestamp AS UNSIGNED)" : "NULL"} AS lm_at,NULL AS waiting_since,0 AS sla_breached,0 AS upcoming`;
  const selected = "SELECT " + projection + base.sql + (readOnly ? " AND NOT " + existsUnread : unreadFilter ? " AND " + existsUnread : "");
  const filtered = { sql: "SELECT * FROM (" + selected + ") closed_candidates", params: [...base.params, ...(unreadIds?.length && (readOnly || unreadFilter) ? [JSON.stringify(unreadIds)] : [])] };
  return base.hasSchedule && !forCount ? deduplicateSchedules(filtered) : filtered;
}

interface SearchSource { category: MonitorCategory; closed: boolean; page: MonitorQuery; count: MonitorQuery }
function sourceQueries(context: MonitorQueryContext): SearchSource[] {
  const f = context.filters, sources: SearchSource[] = [];
  if (f.categories.showCustomerChats) {
    for (const closed of [false, true]) {
      if (closed ? !closedAllowed(f) : !f.showOngoing) continue;
      const full = closed ? buildOdimClosedSearch(context) : openCandidates(context);
      const needsFacts = f.showUnreadOnly || f.showPendingResponseOnly || f.operationalStatus !== "all";
      const count = needsFacts ? (closed ? buildOdimClosedSearch(context, true) : full) : (() => {
        const base = whatsappBase(context, closed, needsLatestFilter(f), true);
        return { sql: "SELECT DISTINCT c.id" + base.sql, params: base.params };
      })();
      sources.push({ category: "wpp", closed, page: { sql: "SELECT " + fields + " FROM (" + full.sql + ") candidates", params: full.params }, count });
    }
  }
  for (const category of ["internal", "schedule"] as const) {
    if (category === "internal" ? !f.categories.showInternalChats && !f.categories.showInternalGroups : !f.categories.showSchedules) continue;
    const query = buildMonitorQuery(category, context);
    sources.push({ category, closed: false, page: { sql: "SELECT " + fields + " FROM (" + query.sql + ") candidates", params: query.params }, count: query });
  }
  return sources;
}

function union(sources: SearchSource[]) { return { sql: sources.map(source => source.page.sql).join(" UNION ALL "), params: sources.flatMap(source => source.page.params) }; }
async function candidatePage(context: MonitorQueryContext, request: MonitorRequest, sources: SearchSource[], execute: SearchExecute) {
  if (!sources.length) return [];
  const query = union(sources), order = monitorOrder(context.filters);
  const pageDeadline = sources.some(source => source.closed) ? "SELECT /*+ MAX_EXECUTION_TIME(10000) */ /* archive_monitor_page */ " : deadline;
  return execute(pageDeadline + "monitor_rows.*, " + order.projection + " FROM (" + query.sql + ") monitor_rows ORDER BY " + order.order + " LIMIT ? OFFSET ?", ...query.params, request.pageSize, (request.page - 1) * request.pageSize);
}

/** Counts include every selected category; only a proven high-priority prefix may bypass closed-page scans. */
export async function readOdimModernMonitorSearch(context: MonitorQueryContext, request: MonitorRequest, execute: SearchExecute) {
  if (context.session.instance !== "odim" || context.session.role !== "ADMIN" || context.local) throw new UnauthorizedError("Modern monitor scope unavailable");
  const sources = sourceQueries(context), nonempty: SearchSource[] = [];
  let unreadIds: number[] | undefined;
  const loadClosedUnreadIds = async () => {
    if (unreadIds) return unreadIds;
    const query = whatsappBase(context, true, needsLatestFilter(context.filters), true);
    const noContactFilter = !context.filters.searchText || context.filters.searchColumn === "message";
    const base = noContactFilter ? query.sql.replace("LEFT JOIN contacts ct ON ct.id=c.contact_id AND ct.instance=c.instance ", "") : query.sql;
    // This exact historical metadata read gets10s after measured I/O exceeded5s.
    // Other live/count/hydration reads stay at5s; archive pages also get10s when needed.
    const ids = await execute("SELECT /*+ MAX_EXECUTION_TIME(10000) */ " + (query.hasSchedule ? "DISTINCT " : "") + "c.id" + base + " AND EXISTS(SELECT 1 FROM messages unread_message WHERE unread_message.instance=c.instance AND unread_message.chat_id=c.id AND unread_message.status<>'READ' AND (" + inboundSql("unread_message") + ")) /* unread_chat_ids */", ...query.params);
    unreadIds = [...new Set(ids.map(row => Number(row["id"])))];
    if (unreadIds.some(id => !Number.isSafeInteger(id) || id < 1)) throw new Error("INVALID_UNREAD_CHAT_ID");
    return unreadIds;
  };
  let totalCount = 0;
  for (const source of sources) {
    let count: number;
    if (source.closed && (context.filters.showUnreadOnly || context.filters.operationalStatus === "unread")) count = (await loadClosedUnreadIds()).length;
    else {
      const [row] = await execute(deadline + "COUNT(DISTINCT id) AS total FROM (" + source.count.sql + ") monitor_count", ...source.count.params);
      count = Number(row?.["total"] ?? 0);
    }
    totalCount += count;
    if (count) nonempty.push(source);
  }
  const pagination = { totalCount, page: request.page, pageSize: request.pageSize };
  if ((request.page - 1) * request.pageSize >= totalCount) return { ...pagination, rows: [] as MonitorRow[] };
  let candidates: MonitorRow[] | undefined;
  if (context.filters.sortBy === "urgency" && context.filters.sortOrder === "desc" && nonempty.some(source => source.closed)) {
    const prefix = await candidatePage(context, request, nonempty.filter(source => !source.closed), execute);
    // Closed rows have priority at most2. Include them whenever the page crosses that boundary.
    if (prefix.length === request.pageSize && Number(prefix.at(-1)?.["sort_priority"]) >= 3) candidates = prefix;
  }
  if (!candidates) {
    const needUnreadSet = context.filters.sortBy === "urgency" || context.filters.showUnreadOnly || context.filters.operationalStatus === "unread";
    const ids = needUnreadSet && nonempty.some(source => source.closed) ? await loadClosedUnreadIds() : undefined;
    const ready = nonempty.map(source => {
      if (!source.closed || ids === undefined) return source;
      const query = buildOdimClosedSearch(context, false, false, ids);
      return { ...source, page: { sql: "SELECT " + fields + " FROM (" + query.sql + ") candidates", params: query.params } };
    });
    candidates = await candidatePage(context, request, ready, execute);
  }
  const hydrated = new Map<string, MonitorRow>();
  for (const category of ["wpp", "internal", "schedule"] as const) {
    const ids = candidates.filter(row => row["category"] === category).map(row => Number(row["id"]));
    if (!ids.length) continue;
    const scoped = restrict(buildMonitorQuery(category, context), "c.id IN (" + ids.map(() => "?").join(",") + ")", ids);
    const query = category === "wpp" ? deduplicateSchedules(scoped) : scoped;
    for (const row of await execute(deadline + "* FROM (" + query.sql + ") page_details", ...query.params)) hydrated.set(String(row["category"]) + ":" + row["id"], row);
  }
  return { ...pagination, rows: candidates.flatMap(row => { const detail = hydrated.get(String(row["category"]) + ":" + row["id"]); return detail ? [detail] : []; }) };
}

/** Odim ADMIN and both live flags are checked before CRM/database reads. Other callers keep the existing route. */
export async function searchOdimModernMonitor(session: SessionData, input: MonitorSearchInput) {
  if (session.instance !== "odim" || session.role !== "ADMIN") throw new UnauthorizedError("Modern monitor scope unavailable");
  const flags = await parameters.getSessionParams(session);
  if (flags["feature_new_frontend_enabled"] !== "true" || flags["feature_odim_usable_copy_enabled"] !== "true") throw new UnauthorizedError("Modern monitor unavailable");
  const request = parseMonitorRequest(input), f = request.filters;
  const customers = f.searchText && ["all", "customer"].includes(f.searchColumn) && (f.categories.showCustomerChats || f.categories.showSchedules)
    ? await instances.executeQuery<Array<{ CODIGO: number }>>(session.instance, "SELECT /*+ MAX_EXECUTION_TIME(5000) */ CODIGO FROM clientes WHERE RAZAO LIKE ? ESCAPE '=' OR CPF_CNPJ LIKE ? ESCAPE '='", [monitorLike(f.searchText), monitorLike(f.searchText)]) : [];
  const context: MonitorQueryContext = { session, filters: f, local: false, slaMinutes: parseSlaMinutes(flags["monitor:sla_minutes"]), now: new Date(), customerIds: customers.map(row => Number(row.CODIGO)) };
  const execute: SearchExecute = (sql, ...values) => prisma.$queryRawUnsafe<MonitorRow[]>(sql, ...values);
  const { rows, ...pagination } = await readOdimModernMonitorSearch(context, request, execute);
  const items = rows.map(mapMonitorRow);
  const clientIds = [...new Set(rows.flatMap(row => row["lm_client_id"] == null ? [] : [Number(row["lm_client_id"])]))];
  const outgoingIds = rows.flatMap(row => row["outgoing_id"] == null ? [] : [Number(row["outgoing_id"])]);
  const internalIds = rows.filter(row => row["category"] === "internal").map(row => Number(row["id"]));
  const customerIds = [...new Set(items.flatMap(item => item.customer?.CODIGO ? [item.customer.CODIGO] : []))];
  const clients = clientIds.length ? await execute(deadline + "id,type,name,phone FROM clients WHERE instance=? AND id IN (" + clientIds.map(() => "?").join(",") + ")", session.instance, ...clientIds) : [];
  const attempts = outgoingIds.length ? await execute(deadline + "message_id AS messageId,status FROM operator_outbound_send WHERE instance=? AND message_id IN (" + outgoingIds.map(() => "?").join(",") + ")", session.instance, ...outgoingIds) : [];
  const members = internalIds.length ? await execute(deadline + "member.internalchatId AS internalChatId,member.internalcontactId AS userId,member.joined_at AS joinedAt,member.last_read_at AS lastReadAt FROM internal_chat_members member JOIN internalchats own ON own.id=member.internalchatId AND own.instance=? WHERE member.internalchatId IN (" + internalIds.map(() => "?").join(",") + ")", session.instance, ...internalIds) : [];
  const details = customerIds.length ? await instances.executeQuery<Array<{ CODIGO: number; RAZAO: string; FANTASIA: string; CPF_CNPJ: string; COD_ERP: string }>>(session.instance, "SELECT /*+ MAX_EXECUTION_TIME(5000) */ CODIGO,RAZAO,FANTASIA,CPF_CNPJ,COD_ERP FROM clientes WHERE CODIGO IN (" + customerIds.map(() => "?").join(",") + ")", customerIds) : [];
  items.forEach((item, index) => {
    const row = rows[index]!;
    item.participants = members.filter(member => item.chatType === "internal" && Number(member["internalChatId"]) === item.id).map(member => ({ internalChatId: Number(member["internalChatId"]), userId: Number(member["userId"]), joinedAt: member["joinedAt"], lastReadAt: member["lastReadAt"] }));
    const client = clients.find(value => Number(value["id"]) === Number(row["lm_client_id"]));
    if (item.chatType === "wpp" && client) { item.operational.lastMessageChannel = { id: Number(client["id"]), name: String(client["name"]), phone: client["phone"] == null ? null : String(client["phone"]) }; item.operational.channel = String(client["type"]); }
    const attempt = attempts.find(value => Number(value["messageId"]) === Number(row["outgoing_id"]));
    if (attempt && attempt["status"] !== "SENT") item.operational.deliveryStatus = String(attempt["status"]);
    if (item.customer) item.customer = details.find(value => Number(value.CODIGO) === item.customer!.CODIGO) ?? item.customer;
  });
  return { ...pagination, items };
}

