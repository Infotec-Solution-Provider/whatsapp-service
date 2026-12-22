import type { SessionData } from "../../sdk-local";
import { monitorPeopleSector } from "../monitor/monitor-people-scope";
import { inboundSql } from "../monitor/monitor-query";
import { scheduleCivil, scheduleCivilBoundary } from "../operator-schedules.contract";

export type Execute = <T>(sql: string, params: unknown[]) => Promise<T[]>;
export interface CardContact { id: number; customerId: number | null; phone: string | null }
interface Scheduled { id: number; dateText: string; operatorId: number | null }
interface Label { id: number; name: string | null }
interface Position extends Label { area: string | null; phone: string | null; directArea: string | null; direct: string | null }
interface Event extends Label { dateText: string; operator: string | null }
interface Purchase {
	id: number; dateText: string | null; amount: number | string | null; total: number; mean: number | string | null;
}
interface Preview { id: number; dateText: string; preview: string }
interface Assignment { id: number; sector: string | null; wallet: string | null }

const marks = (ids: number[]) => ids.map(() => "?").join(",");
const dateText = (column: string, utc = false) =>
	`DATE_FORMAT(${column}, '%Y-%m-%d %H:%i:%s${utc ? ".%f" : ""}')`;

export class CardRepository {
	private readonly sector: number | null;

	constructor(private readonly session: SessionData, private readonly whatsapp: Execute, private readonly crm: Execute) {
		// A request must not bypass the contact/CRM sector by omitting the monitor flag.
		this.sector = monitorPeopleSector(session);
	}

	async contacts(ids: number[]) {
		const restricted = this.sector !== null;
		const rows = await this.whatsapp<CardContact>(`SELECT c.id, c.customer_id AS customerId, c.phone
			FROM contacts c WHERE c.instance=? AND c.id IN (${marks(ids)}) AND c.is_deleted=0 AND c.is_blocked=0
			AND (c.whatsapp_id IS NULL OR c.whatsapp_id NOT LIKE '%@g.us')
			${this.session.role === "ADMIN" ? "" : "AND c.is_only_admin=0"}
			${restricted ? `AND EXISTS (SELECT 1 FROM contacts_sectors cs JOIN sectors s ON s.id=cs.sectorId
				WHERE cs.contactId=c.id AND s.instance=c.instance AND cs.sectorId=?)` : ""}`,
			[this.session.instance, ...ids, ...(restricted ? [this.sector] : [])]);
		return rows.map(c => ({ ...c, id: Number(c.id), customerId: c.customerId == null ? null : Number(c.customerId) }));
	}

	whatsappSchedules(ids: number[], now: Date) {
		// Runtime dates are UTC. Restrict each lookup to the exact WhatsApp contact.
		return this.whatsapp<Scheduled>(`SELECT c.id, ${dateText("s.schedule_date", true)} AS dateText, s.scheduled_for AS operatorId
			FROM contacts c JOIN schedules s ON s.instance=c.instance AND s.contact_id=c.id AND s.id=(
				SELECT a.id FROM schedules a WHERE a.instance=c.instance AND a.contact_id=c.id
				AND a.chat_id IS NULL AND a.schedule_date>=? ${this.sector === null ? "" : "AND a.sector_id=?"}
				ORDER BY a.schedule_date, a.id LIMIT 1)
			WHERE c.instance=? AND c.id IN (${marks(ids)})`,
			[now.toISOString().slice(0, 23).replace("T", " "), ...(this.sector === null ? [] : [this.sector]), this.session.instance, ...ids]);
	}

	telephonySchedules(ids: number[], now: Date) {
		// CRM dates are Brasília civil time. OPERADOR is the destination of the pending record.
		return this.crm<Scheduled>(`SELECT c.CODIGO AS id, ${dateText("s.DT_AGENDAMENTO")} AS dateText, s.OPERADOR AS operatorId
			FROM clientes c JOIN campanhas_clientes s ON s.CLIENTE=c.CODIGO AND s.CODIGO=(
				SELECT a.CODIGO FROM campanhas_clientes a INNER JOIN campanhas camp ON camp.CODIGO=a.CAMPANHA
				WHERE a.CLIENTE=c.CODIGO
				AND a.CONCLUIDO='NAO' AND a.DT_AGENDAMENTO>=?
				AND DAY(a.DT_AGENDAMENTO) BETWEEN 1 AND DAY(LAST_DAY(a.DT_AGENDAMENTO))
				ORDER BY a.DT_AGENDAMENTO, a.CODIGO LIMIT 1)
			WHERE c.CODIGO IN (${marks(ids)})`, [scheduleCivilBoundary(now), ...ids]);
	}

	operators(ids: number[]) {
		return this.crm<Label>(`SELECT CODIGO AS id, NOME AS name FROM operadores WHERE CODIGO IN (${marks(ids)})`, ids);
	}

	units(ids: number[]) {
		return this.crm<Label>(`SELECT CODIGO AS id, DESCRICAO AS name FROM unidades WHERE CODIGO IN (${marks(ids)})`, ids);
	}

	positions(ids: number[]) {
		return this.crm<Position>(`SELECT c.CLIENTE AS id, p.DESCRICAO AS name, c.AREA_CEL AS area,
			c.CELULAR AS phone, c.AREA_DIRETO AS directArea, c.FONE_DIRETO AS direct
			FROM contatos c LEFT JOIN cargos p ON p.CODIGO=c.CARGO
			WHERE c.CLIENTE IN (${marks(ids)}) LIMIT 501`, ids);
	}

	events(ids: number[]) {
		return this.crm<Event>(`SELECT c.CODIGO AS id, ${dateText("h.DATAHORA_FIM")} AS dateText,
			r.NOME AS name, op.NOME AS operator FROM clientes c JOIN historico_cli h ON h.CLIENTE=c.CODIGO AND h.CODIGO=(
				SELECT e.CODIGO FROM historico_cli e WHERE e.CLIENTE=c.CODIGO AND e.DATAHORA_FIM>='1970-01-01'
				ORDER BY e.DATAHORA_FIM DESC, e.CODIGO DESC LIMIT 1)
			LEFT JOIN resultados r ON r.CODIGO=h.RESULTADO LEFT JOIN operadores op ON op.CODIGO=h.OPERADOR
			WHERE c.CODIGO IN (${marks(ids)})`, ids);
	}

	purchases(ids: number[], now: Date) {
		const admin = this.session.role === "ADMIN";
		const end = scheduleCivil(now);
		// The latest valid purchase is all-time. Count and average cover the rolling 12 months.
		const valid = (p: string) => `${p}.DATA>='1970-01-01' AND ${p}.DATA<=? AND COALESCE(${p}.SITUACAO,'')<>'C'`;
		return this.crm<Purchase>(`SELECT c.CODIGO AS id, ${dateText("last_sale.DATA")} AS dateText,
			last_sale.VALOR AS amount, COUNT(p.CODIGO) AS total, AVG(p.VALOR) AS mean
			FROM clientes c LEFT JOIN compras last_sale ON last_sale.CLIENTE=c.CODIGO AND last_sale.CODIGO=(
				SELECT l.CODIGO FROM compras l WHERE l.CLIENTE=c.CODIGO AND ${valid("l")}
				ORDER BY l.DATA DESC,l.CODIGO DESC LIMIT 1)
			LEFT JOIN compras p ON p.CLIENTE=c.CODIGO AND ${valid("p")} AND p.DATA>=DATE_SUB(?, INTERVAL 12 MONTH)
			WHERE c.CODIGO IN (${marks(ids)})
			${admin ? "" : `AND COALESCE(c.BLOCK_COMPRAS,'NAO')<>'SIM' AND EXISTS
				(SELECT 1 FROM operadores o WHERE o.CODIGO=? AND o.ATIVO='SIM' AND o.VISUALIZA_COMPRAS='SIM')`}
			GROUP BY c.CODIGO,last_sale.DATA,last_sale.VALOR`, [end, end, end, ...ids, ...(admin ? [] : [this.session.userId])]);
	}

	// Keep wallet access aligned with walletHistoryFilter, including assignment to this operator.
	private chatAccess(wallets: number[]) {
		return {
			sql: `(ch.wallet_id IS NULL OR ch.user_id=? ${wallets.length ? `OR ch.wallet_id IN (${marks(wallets)})` : ""})
				${this.sector === null ? "" : "AND ch.sector_id=?"}`,
			values: [this.session.userId, ...wallets, ...(this.sector === null ? [] : [this.sector])]
		};
	}

	previews(ids: number[], wallets: number[]) {
		const access = this.chatAccess(wallets);
		// Vollo stores URI-encoded text. Decode the complete value before truncating it.
		const body = this.session.instance === "vollo" ? "m.body" : "SUBSTR(m.body,1,240)";
		return this.whatsapp<Preview>(`SELECT c.id, ${dateText("m.sent_at", true)} AS dateText, ${body} AS preview
			FROM contacts c JOIN messages m ON m.instance=c.instance AND m.contact_id=c.id AND m.id=(
				SELECT msg.id FROM chats ch JOIN messages msg ON msg.instance=ch.instance AND msg.chat_id=ch.id
				WHERE ch.instance=c.instance AND ch.contact_id=c.id AND msg.contact_id=c.id AND ${access.sql}
				AND msg.status <> 'REVOKED' AND msg.type IN ('chat','text') AND msg.agent_id IS NULL AND ${inboundSql("msg")}
				ORDER BY msg.sent_at DESC,msg.id DESC LIMIT 1)
			WHERE c.instance=? AND c.id IN (${marks(ids)})`, [...access.values, this.session.instance, ...ids]);
	}

	assignments(ids: number[], wallets: number[]) {
		const access = this.chatAccess(wallets);
		return this.whatsapp<Assignment>(`SELECT c.id, COALESCE(s.name, (
				SELECT GROUP_CONCAT(DISTINCT linked.name) FROM contacts_sectors cs JOIN sectors linked ON linked.id=cs.sectorId
				WHERE cs.contactId=c.id AND linked.instance=c.instance ${this.sector === null ? "" : "AND linked.id=?"}
			)) AS sector, w.name AS wallet FROM contacts c
			LEFT JOIN chats ch ON ch.instance=c.instance AND ch.contact_id=c.id AND ch.is_finished=0 AND ${access.sql}
			LEFT JOIN sectors s ON s.instance=ch.instance AND s.id=ch.sector_id
			LEFT JOIN wallets w ON w.instance=ch.instance AND w.id=ch.wallet_id
			WHERE c.instance=? AND c.id IN (${marks(ids)}) ORDER BY ch.id DESC`,
			[...(this.sector === null ? [] : [this.sector]), ...access.values, this.session.instance, ...ids]);
	}
}
