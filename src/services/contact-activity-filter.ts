import { BadRequestError, UnauthorizedError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import positiveResourceId from "../utils/positive-resource-id";
import { monitorPeopleSector } from "./monitor/monitor-people-scope";

export interface ContactActivityFilter {
	hasCustomer?: boolean;
	chatStatus?: "available" | "mine" | "others";
	walletId?: number | "none";
	agentId?: number;
	ddd?: string;
	idleDays?: number | "never";
}

export function parseContactActivityFilter(query: Record<string, unknown>, session: SessionData): ContactActivityFilter | undefined {
	const { hasCustomer, chatStatus, walletId, agentId, ddd, idleDays } = query;
	const filter: ContactActivityFilter = {};
	if (hasCustomer !== undefined) {
		if (hasCustomer !== "true" && hasCustomer !== "false") throw new BadRequestError("Vínculo de cliente inválido.");
		filter.hasCustomer = hasCustomer === "true";
	}
	if (chatStatus !== undefined) {
		if (chatStatus !== "available" && chatStatus !== "mine" && chatStatus !== "others")
			throw new BadRequestError("Situação de atendimento inválida.");
		filter.chatStatus = chatStatus;
	}
	if (walletId !== undefined) filter.walletId = walletId === "none" ? "none" : positiveResourceId(walletId);
	if (agentId !== undefined) filter.agentId = positiveResourceId(agentId);
	if (ddd !== undefined) {
		if (typeof ddd !== "string" || !/^[1-9]\d$/.test(ddd)) throw new BadRequestError("Informe os dois dígitos do DDD.");
		filter.ddd = ddd;
	}
	if (idleDays !== undefined) {
		if (idleDays === "never") filter.idleDays = "never";
		else {
			filter.idleDays = positiveResourceId(idleDays);
			if (filter.idleDays > 36500) throw new BadRequestError("Intervalo sem atendimento inválido.");
		}
	}
	if (!Object.keys(filter).length) return undefined;
	const active = chatStatus === "mine" || chatStatus === "others" || walletId !== undefined || agentId !== undefined;
	if (query["monitor"] === "true" || (active && (idleDays !== undefined || chatStatus === "available")) ||
		(chatStatus === "mine" && filter.agentId !== undefined && filter.agentId !== session.userId) ||
		(chatStatus === "others" && filter.agentId === session.userId))
		throw new BadRequestError("Os filtros de atendimento selecionados são incompatíveis.");
	return filter;
}

function areaCode(phone: string | null) {
	const digits = phone?.replace(/\D/g, "") ?? "";
	if (/^55\d{10,11}$/.test(digits)) return digits.slice(2, 4);
	return /^\d{10,11}$/.test(digits) ? digits.slice(0, 2) : null;
}

type Contact = { id: number; phone: string | null };
type Execute = (sql: string, values: unknown[]) => Promise<{ id: number }[]>;

// Availability and inactivity consider every active chat. Only expose assignment or
// history on the latest matching tenant chat when the operator may see that chat.
export async function filterContactActivity<T extends Contact>(session: SessionData, filter: ContactActivityFilter,
	contacts: T[], walletIds: readonly number[], now: Date, execute: Execute): Promise<T[]> {
	const { ddd, walletId, chatStatus, agentId, idleDays } = filter;
	if (typeof walletId === "number" && !walletIds.includes(walletId))
		throw new UnauthorizedError("Carteira indisponível para este usuário.");
	const candidates = ddd ? contacts.filter(contact => areaCode(contact.phone) === ddd) : contacts;
	if (!candidates.length || (!chatStatus && !walletId && !agentId && !idleDays)) return candidates;
	const marks = (ids: readonly number[]) => ids.map(() => "?").join(",");
	const ids = candidates.map(contact => contact.id);
	const values: unknown[] = [session.instance, ...ids];
	const conditions = ["c.instance=?", `c.id IN (${marks(ids)})`];
	const scope = "a.instance=c.instance AND a.contact_id=c.id";
	if (idleDays === "never") conditions.push(`NOT EXISTS (SELECT 1 FROM chats a WHERE ${scope})`);
	else if (idleDays || chatStatus === "available") {
		conditions.push(`NOT EXISTS (SELECT 1 FROM chats a WHERE ${scope} AND a.is_finished=0)`);
	}
	if (idleDays !== "never" && (idleDays || chatStatus !== "available")) {
		const latest = idleDays ? "a.is_finished=1 ORDER BY a.finished_at DESC, a.id DESC" : "a.is_finished=0 ORDER BY a.id DESC";
		const chat = [
			"ch.instance=c.instance AND ch.contact_id=c.id",
			`ch.id=(SELECT a.id FROM chats a WHERE ${scope} AND ${latest} LIMIT 1)`,
			`(ch.wallet_id IS NULL OR ch.user_id=?${walletIds.length ? ` OR ch.wallet_id IN (${marks(walletIds)})` : ""})`
		];
		values.push(session.userId, ...walletIds);
		const sector = monitorPeopleSector(session);
		if (sector !== null) { chat.push("ch.sector_id=?"); values.push(sector); }
		if (idleDays) {
			const cutoff = new Date(now.getTime() - idleDays * 86400000);
			chat.push("ch.finished_at<=?");
			values.push(cutoff.toISOString().slice(0, 23).replace("T", " "));
		}
		if (chatStatus === "mine") { chat.push("ch.user_id=?"); values.push(session.userId); }
		if (chatStatus === "others") { chat.push("ch.user_id>0 AND ch.user_id<>?"); values.push(session.userId); }
		if (agentId) { chat.push("ch.user_id=?"); values.push(agentId); }
		if (walletId === "none") chat.push("ch.wallet_id IS NULL");
		else if (walletId) { chat.push("ch.wallet_id=?"); values.push(walletId); }
		conditions.push(`EXISTS (SELECT 1 FROM chats ch WHERE ${chat.join(" AND ")})`);
	}
	const rows = await execute(`SELECT c.id FROM contacts c WHERE ${conditions.join(" AND ")}`, values);
	const matching = new Set(rows.map(row => Number(row.id)));
	return candidates.filter(contact => matching.has(contact.id));
}
