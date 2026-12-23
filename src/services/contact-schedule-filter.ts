import { BadRequestError, UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import positiveResourceId from "../utils/positive-resource-id";
import { monitorPeopleSector } from "./monitor/monitor-people-scope";
import { scheduleCivilBoundary, schedulePeriod } from "./operator-schedules.contract";
import type { CardSources } from "./start-chat-cards/reader";

export interface ScheduleFilter {
	scheduleWindow?: "none" | "overdue" | "today" | "next7";
	scheduledFor?: number;
}

export function parseScheduleFilter(query: Record<string, unknown>, session: SessionData): ScheduleFilter | undefined {
	const { scheduleWindow, scheduledFor } = query;
	if (scheduleWindow === undefined && scheduledFor === undefined) return undefined;
	if (session.role === "EXTERNO") throw new UnauthorizedError("Sem acesso aos filtros de agendamento.");
	if (query["monitor"] === "true") throw new BadRequestError("A busca direta da Monitoria não aceita filtros de agendamento.");
	if (scheduleWindow !== undefined && scheduleWindow !== "none" && scheduleWindow !== "overdue" &&
		scheduleWindow !== "today" && scheduleWindow !== "next7") throw new BadRequestError("Prazo de agendamento inválido.");
	if (scheduledFor !== undefined && (typeof scheduledFor !== "string" || scheduleWindow === "none"))
		throw new BadRequestError("Destinatário de agendamento inválido.");
	return {
		...(scheduleWindow !== undefined ? { scheduleWindow } : {}),
		...(scheduledFor !== undefined ? { scheduledFor: positiveResourceId(scheduledFor === "mine" ? session.userId : scheduledFor) } : {})
	};
}

type Sources = Pick<CardSources, "whatsapp" | "crm">;
type Contact = { id: number; customerId: number | null };
type Row = { id: number; scheduled: number | bigint | boolean };
const marks = (ids: number[]) => ids.map(() => "?").join(",");
const utc = (date: Date) => date.toISOString().slice(0, 23).replace("T", " ");

function scheduleSources(instance: string): Sources {
	const database = (require("./prisma.service") as typeof import("./prisma.service")).default;
	const instances = (require("./instances.service") as typeof import("./instances.service")).default;
	return {
		whatsapp: async <T>(sql: string, params: unknown[]) => database.$queryRawUnsafe<T[]>(sql, ...params),
		crm: <T>(sql: string, params: unknown[]) => instances.executeQuery<T[]>(instance, sql, params, { timeoutMs: 6000 })
	};
}

// Both predicates apply to the very same pending record, including when it isn't the earliest.
function conditions(channel: "whatsapp" | "telephony", filter: ScheduleFilter, bounds: ReturnType<typeof schedulePeriod>) {
	const wa = channel === "whatsapp";
	const date = wa ? "s.schedule_date" : "s.DT_AGENDAMENTO";
	const operator = wa ? "s.scheduled_for" : "s.OPERADOR";
	const format = wa ? utc : scheduleCivilBoundary;
	const values: unknown[] = [];
	const clauses = [
		wa ? "s.chat_id IS NULL" : "s.CONCLUIDO='NAO'",
		`YEAR(${date})>=1000 AND MONTH(${date}) BETWEEN 1 AND 12 AND DAY(${date}) BETWEEN 1 AND DAY(LAST_DAY(${date}))`
	];
	if (bounds.from) {
		clauses.push(`${date}>=?`);
		values.push(format(bounds.from));
	}
	if (bounds.to) {
		clauses.push(`${date}<?`);
		values.push(format(bounds.to));
	}
	if (filter.scheduledFor !== undefined) {
		clauses.push(`${operator}=?`);
		values.push(filter.scheduledFor);
	}
	return { sql: clauses.join(" AND "), values };
}

// The caller has already checked CRM access. Recheck visibility and the exact link in the
// batch reads so a removed or inaccessible record cannot be treated as "no appointment".
export async function matchingScheduledContacts(session: SessionData, filter: ScheduleFilter, contacts: readonly Contact[],
	now: Date, sources?: Sources): Promise<Set<number>> {
	if (session.role === "EXTERNO") throw new UnauthorizedError("Sem acesso aos filtros de agendamento.");
	if (!contacts.length) return new Set();
	const sector = monitorPeopleSector(session);
	const db = sources ?? scheduleSources(session.instance);
	const sectorArgs = sector === null ? [] : [sector];
	const none = filter.scheduleWindow === "none";
	const bounds = schedulePeriod({ period: filter.scheduleWindow === "none" ? "all" : filter.scheduleWindow ?? "all" }, now);
	const wa = conditions("whatsapp", filter, bounds);
	const crm = conditions("telephony", filter, bounds);
	const links = new Map(contacts.map(c => [c.id, c.customerId]));
	const ids = [...links.keys()];
	const customers = [...new Set(contacts.map(c => c.customerId).filter((id): id is number => id !== null))];
	const [whatsapp, telephony] = await Promise.all([
		db.whatsapp<Row & Contact>(`SELECT c.id, c.customer_id AS customerId,
			EXISTS (SELECT 1 FROM schedules s WHERE s.instance=c.instance AND s.contact_id=c.id AND ${wa.sql}
				${sector === null ? "" : "AND s.sector_id=?"}) AS scheduled
			FROM contacts c WHERE c.instance=? AND c.id IN (${marks(ids)}) AND c.is_deleted=0 AND c.is_blocked=0
			AND (c.whatsapp_id IS NULL OR c.whatsapp_id NOT LIKE '%@g.us')
			${session.role === "ADMIN" ? "" : "AND c.is_only_admin=0"}
			${sector === null ? "" : `AND EXISTS (SELECT 1 FROM contacts_sectors cs JOIN sectors sec ON sec.id=cs.sectorId
				WHERE cs.contactId=c.id AND sec.instance=c.instance AND cs.sectorId=?)`}`,
			[...wa.values, ...sectorArgs, session.instance, ...ids, ...sectorArgs]),
		customers.length ? db.crm<Row>(`SELECT /*+ MAX_EXECUTION_TIME(5000) */ c.CODIGO AS id,
			EXISTS (SELECT 1 FROM campanhas_clientes s JOIN campanhas camp ON camp.CODIGO=s.CAMPANHA
				WHERE s.CLIENTE=c.CODIGO AND ${crm.sql}) AS scheduled
			FROM clientes c WHERE c.CODIGO IN (${marks(customers)}) ${sector === null ? "" : "AND c.SETOR=?"}`,
			[...crm.values, ...customers, ...sectorArgs]) : []
	]);
	const pending = (row: Row) => {
		if (![false, true, 0, 1, 0n, 1n, "0", "1"].includes(row.scheduled))
			throw new Error("Resposta inválida na consulta de agendamentos.");
		return Number(row.scheduled) === 1;
	};
	const byCustomer = new Map(telephony.map(row => [Number(row.id), pending(row)]));
	const matched = new Set<number>();
	for (const row of whatsapp) {
		const id = Number(row.id);
		const customerId = row.customerId === null ? null : Number(row.customerId);
		if (links.get(id) !== customerId || (customerId !== null && !byCustomer.has(customerId))) continue;
		const scheduled = pending(row) || (customerId !== null && byCustomer.get(customerId) === true);
		if (none ? !scheduled : scheduled) matched.add(id);
	}
	return matched;
}
