import { isTenantSqlTargetPrepared } from "../tenant-sql/router";
import { triageTriggers } from "../triage/triggers";
import { currentDatabaseTenant, normalizeDatabaseTenant, withDatabaseTenant } from "../utils/database-tenant-context";
import { MetaGraphError, type MetaTemplate } from "./meta-management.graph";
import database from "./prisma.service";

export type ReplyTarget = { type: "normal" | "record" | "origin" | "sector" | "bot"; sectorId?: number; botId?: number };
export type FieldPolicy = {
	key: string; label: string; operator: boolean; bot: boolean; ai: boolean;
	crm?: string; equals?: string; sectorId?: number;
};
export type ReplyRules = {
	fallback: ReplyTarget;
	buttons: { index: number; cardIndex?: number; text: string; target: ReplyTarget }[];
	fields?: FieldPolicy[];
	flowId?: string;
};
type Catalog = { sectors: {id: number; name: string}[]; bots: {id: number; name: string; sectorId: number}[] };

export function metaTable(instance: string, suffix: "reply_rules" | "deliveries" | "replies") {
	const current = currentDatabaseTenant();
	if (!normalizeDatabaseTenant(instance) || (current && current !== instance)) {
		throw new MetaGraphError(403, "META_RULES_SCOPE", "Empresa inválida para esta conversa.");
	}
	return (isTenantSqlTargetPrepared(database, instance) ? "wpp_runtime_" : "") + "meta_template_" + suffix;
}

function invalid(): never {
	throw new MetaGraphError(400, "META_INVALID_RULES", "Confira a versão, os botões e os destinos disponíveis neste canal.");
}

export function replyVersion(templateId: unknown, value: unknown) {
	const { name, language } = (value || {}) as Record<string, unknown>;
	if (typeof templateId !== "string" || !/^[1-9]\d{0,31}$/.test(templateId) ||
		typeof name !== "string" || !/^[a-z0-9_]{1,512}$/.test(name) ||
		typeof language !== "string" || !/^[a-zA-Z]{2,3}(?:_[a-zA-Z]{2,8})?$/.test(language)) invalid();
	return { id: templateId, name, language };
}

function destination(input: unknown, isButton: boolean, catalog: Catalog): ReplyTarget {
	if (!input || typeof input !== "object") invalid();
	const { type, sectorId, botId } = input as Record<string, unknown>;
	if (type === "normal" || (isButton && type === "record") || (!isButton && type === "origin")) return { type };
	if (typeof sectorId !== "number" || !catalog.sectors.some(s => s.id === sectorId)) invalid();
	if (type === "sector") return { type, sectorId };
	if (type !== "bot" || typeof botId !== "number" || !catalog.bots.some(b => b.id === botId && b.sectorId === sectorId)) invalid();
	return { type, sectorId, botId };
}

const customerFields = new Set(["EMAIL", "EMAIL2", "CONTATO_MAIL", "WEBSITE", "FANTASIA", "END_RUA", "BAIRRO", "CEP", "COMPLEMENTO", "FONE1", "FONE2", "FONE3"]);

function validateFields(fields: unknown, catalog: Catalog): FieldPolicy[] {
	if (!Array.isArray(fields) || fields.length > 48) invalid();
	const keys = new Set<string>();
	const mapped = new Set<string>();
	return fields.map((field: FieldPolicy) => {
		if (!field || typeof field.key !== "string" || !/^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(field.key) ||
			["flow_token", "constructor", "prototype"].includes(field.key) || keys.has(field.key) ||
			typeof field.label !== "string" || !field.label.trim() || field.label.length > 80) invalid();
		keys.add(field.key);
		if (field.bot === true && !/^[A-Za-z][A-Za-z0-9_-]{0,58}$/.test(field.key)) invalid();
		const operator = field.operator === true;
		if (field.crm) {
			if (!operator || !customerFields.has(field.crm) || mapped.has(field.crm)) invalid();
			mapped.add(field.crm);
		}
		if (field.sectorId != null && (!catalog.sectors.some(s => s.id === field.sectorId) ||
			typeof field.equals !== "string" || !field.equals.trim() || field.equals.length > 250)) invalid();
		return {
			key: field.key, label: field.label.trim(), operator, bot: field.bot === true, ai: field.ai === true,
			...(field.crm ? { crm: field.crm } : {}),
			...(field.sectorId && field.equals ? { sectorId: field.sectorId, equals: field.equals.trim() } : {})
		};
	});
}

export function validateReplyRules(input: unknown, template: MetaTemplate, catalog: Catalog): ReplyRules {
	if (!input || typeof input !== "object") invalid();
	const { fallback, buttons, fields } = input as Record<string, unknown>;
	const flowId = template.buttons?.find(b => b.type === "FLOW")?.flow_id;
	if (!Array.isArray(buttons) || buttons.length > 20 || (!flowId && fields !== undefined)) invalid();
	const seen = new Set<string>();
	return {
		fallback: destination(fallback, false, catalog),
		...(flowId ? { flowId, fields: validateFields(fields ?? [], catalog) } : {}),
		buttons: buttons.map(item => {
			const index = item?.index;
			const cardIndex = item?.cardIndex;
			if (cardIndex != null && (!Number.isInteger(cardIndex) || cardIndex < 0 || cardIndex > 9)) invalid();
			const source = cardIndex == null ? template.buttons : template.cards?.[cardIndex]?.buttons;
			const button = source?.find((b, pos) => (b.index ?? pos) === index);
			const key = [cardIndex, index].join("/");
			if (!Number.isInteger(index) || index < 0 || seen.has(key) || button?.type !== "QUICK_REPLY") invalid();
			seen.add(key);
			return { index, ...(cardIndex != null ? { cardIndex } : {}), text: button.text, target: destination(item.target, true, catalog) };
		})
	};
}

export async function loadReplyRules(instance: string, clientId: number, accountId: string, templateId: string): Promise<ReplyRules> {
	const table = metaTable(instance, "reply_rules");
	const [row] = await withDatabaseTenant(instance, async () => database.$queryRawUnsafe<Array<{config: ReplyRules | string}>>(
		`SELECT config FROM ${table} WHERE instance=? AND client_id=? AND account_id=? AND template_id=?`,
		instance, clientId, accountId, templateId
	));
	if (!row) return { fallback: { type: "normal" }, buttons: [] };
	return typeof row.config === "string" ? JSON.parse(row.config) : row.config;
}

export async function editReplyRules(instance: string, clientId: number, accountId: string, template: MetaTemplate,
	change?: { userId: number; rules: unknown }) {
	const table = metaTable(instance, "reply_rules");
	return withDatabaseTenant(instance, async () => {
		const sectors = await database.$queryRawUnsafe<Catalog["sectors"]>(
			"SELECT s.id,s.name FROM sectors s JOIN _sector_clients sc ON sc.B=s.id " +
			"WHERE sc.A=? AND s.instance=? AND s.receive_chats=1 AND s.id>0 ORDER BY s.name,s.id", clientId, instance
		);
		const bots: Catalog["bots"] = [];
		for (const { id: sectorId } of sectors) {
			const catalog = await triageTriggers.catalog(instance, sectorId);
			for (const bot of catalog) if (bot.channelId === clientId) bots.push({ id: bot.botId, name: bot.name, sectorId });
		}
		if (!change) {
			const rules = await loadReplyRules(instance, clientId, accountId, template.id);
			rules.buttons = rules.buttons.filter(rule => {
				const source = rule.cardIndex == null ? template.buttons : template.cards?.[rule.cardIndex]?.buttons;
				return source?.some((b, i) => b.type === "QUICK_REPLY" && b.text === rule.text && (b.index ?? i) === rule.index);
			});
			if (rules.flowId !== template.buttons?.find(b => b.type === "FLOW")?.flow_id) delete rules.fields;
			return { rules, sectors, bots };
		}
		const config = JSON.stringify(validateReplyRules(change.rules, template, { sectors, bots }));
		await database.$executeRawUnsafe(
			`INSERT INTO ${table} (instance, client_id, account_id, template_id, config, updated_by, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))
			 ON DUPLICATE KEY UPDATE config=?, updated_by=?, updated_at=UTC_TIMESTAMP(3)`,
			instance, clientId, accountId, template.id, config, change.userId, config, change.userId
		);
		return { success: true };
	});
}
