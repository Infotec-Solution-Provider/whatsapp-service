import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import type { TemplateMessage } from "../adapters/template.adapter";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { loadReplyRules, metaTable, type ReplyTarget, type FieldPolicy } from "./meta-template-replies.service";
import type { TemplateVariables, WABAMessageTemplate } from "../types/whatsapp-api.types";
import database from "./prisma.service";

export interface Snapshot {
	name: string;
	language: string;
	templateId: string;
	fallback: ReplyTarget;
	buttons: {index: number; cardIndex?: number; text: string; target: ReplyTarget}[];
	cards?: { body: string; mediaId?: string; format: string; buttons: string[] }[];
	fields?: FieldPolicy[];
}
interface TemplateDeliveryInput {
	instance: string;
	clientId: number;
	contactId: number;
	sectorId: number;
	userId: number | null;
	template: TemplateMessage;
	waiting: boolean;
	variables?: TemplateVariables;
}
interface ReplyInput {
	instance: string;
	clientId: number;
	contactId: number;
	incomingId: number;
	quotedWabaId?: string | null;
	payload?: string | null;
	allowSpontaneous: boolean;
	receivedAt: Date;
	flowFields?: Record<string, unknown>;
}
interface Match {
	target: ReplyTarget;
	contactId: number;
	originalMessageId: number;
	sectorId: number;
	userId: number | null;
	cardIndex?: number;
	cardTitle?: string;
	flow?: { bot: Record<string, string>; ai: Record<string, string> };
}
interface Candidate extends Omit<Match, "target"> {
	snapshot: Snapshot | string;
}
const normal: ReplyTarget = { type: "normal" };

export async function prepareTemplateDelivery(input: TemplateDeliveryInput) {
	const { instance, clientId, contactId, sectorId, userId, template, waiting } = input;
	const table = metaTable(instance, "deliveries");
	const templateId: string = template.raw?.id;
	if (template.source !== "waba" || !/^[1-9]\d{0,31}$/.test(templateId)) throw new Error("Identificador de template inválido.");
	const [channel] = await withDatabaseTenant(instance, async () => database.$queryRawUnsafe<{ WABAAccountId: string | null }[]>(
		"SELECT waba_account_id AS WABAAccountId FROM clients WHERE instance=? AND id=? AND type='WABA' AND is_active=1",
		instance, clientId
	));
	if (!channel?.WABAAccountId) throw new Error("Conta de envio indisponível.");
	const rules = await loadReplyRules(instance, clientId, channel.WABAAccountId, templateId);
	const components = (template.raw as WABAMessageTemplate).components ?? [];
	const buttons = components.find(component => component.type === "BUTTONS")?.buttons ?? [];
	const snapshot: Snapshot = { templateId, name: template.name, language: template.language, fallback: rules.fallback, buttons: [] };
	const token = randomUUID().replaceAll("-", "");
	const payloads: Record<number, string> = {};
	const cardPayloads: Record<number, Record<number, string>> = {};
	const flow = buttons.find(button => button.type === "FLOW");
	if (flow) snapshot.fields = rules.flowId === flow.flow_id ? rules.fields ?? [] : [];
	for (const [index, button] of buttons.entries()) {
		if (button.type !== "QUICK_REPLY") continue;
		const target = rules.buttons.find(b => b.cardIndex === undefined && b.index === index && b.text === button.text)?.target ?? normal;
		snapshot.buttons.push({ index, text: button.text, target });
		payloads[index] = `ip:${token}:${index}`;
	}
	const carousel = components.find(component => component.type === "CAROUSEL");
	if (carousel) snapshot.cards = carousel.cards.map((card, cardIndex) => {
		const values = input.variables?.cards?.[cardIndex];
		const body = card.components.find(c => c.type === "BODY")?.text ?? "";
		const caption = body.replace(/\{\{([1-9]\d*)\}\}/g, (match, pos) => values?.bodyValues[Number(pos) - 1] ?? match);
		const format = card.components.find(c => c.type === "HEADER")?.format ?? "IMAGE";
		const actions = card.components.find(c => c.type === "BUTTONS")?.buttons ?? [];
		for (const [index, action] of actions.entries()) {
			if (action.type !== "QUICK_REPLY") continue;
			const target = rules.buttons.find(b => b.cardIndex === cardIndex && b.index === index && b.text === action.text)?.target ?? normal;
			snapshot.buttons.push({ index, cardIndex, text: action.text, target });
			(cardPayloads[cardIndex] ??= {})[index] = `ip:${token}:${index}:${cardIndex}`;
		}
		return { body: caption, format, ...(values?.mediaId ? { mediaId: values.mediaId } : {}), buttons: actions.map(a => a.text) };
	});
	return {
		payloads, cardPayloads, flowToken: "ipf:" + token,
		async save(message: { id: number; wabaId: string | null; sentAt?: Date }) {
			if (!message.wabaId || !message.id) throw new Error("A Meta não confirmou a identificação da mensagem.");
			await withDatabaseTenant(instance, async () => database.$executeRawUnsafe(
				`INSERT INTO ${table}
				  (message_id,instance,client_id,contact_id,sector_id,user_id,token,snapshot,waiting,accepted_at)
				 VALUES (?,?,?,?,?,?,?,?,?,?)`,
				message.id, instance, clientId, contactId, sectorId, userId, token, JSON.stringify(snapshot),
				waiting ? 1 : 0, message.sentAt ?? new Date()
			));
		}
	};
}

type Reader = Pick<Prisma.TransactionClient, "$queryRawUnsafe">;
export type FormValue = { label: string; value: string; crm?: string };
export type StoredTarget = ReplyTarget & Pick<Match, "cardIndex" | "cardTitle" | "flow"> & { review?: FormValue[] };

export function formTarget(snapshot: Snapshot, fields: Record<string, unknown>): StoredTarget {
	const flow: NonNullable<Match["flow"]> = { bot: {}, ai: {} };
	const review: FormValue[] = [];
	const sectors = new Set<number>();
	for (const rule of snapshot.fields ?? []) {
		if (!Object.hasOwn(fields, rule.key)) continue;
		const field = fields[rule.key];
		const text = Array.isArray(field) && field.every(v => typeof v === "string") ? field.join(", ") : field;
		if (typeof text !== "string" && typeof text !== "number" && typeof text !== "boolean") continue;
		const value = String(text).trim();
		if (!value || value.length > 2048) continue;
		if (rule.operator) review.push({ label: rule.label, value, ...(rule.crm ? { crm: rule.crm } : {}) });
		if (rule.bot) flow.bot[rule.key] = value;
		if (rule.ai) flow.ai[rule.key] = value;
		if (rule.sectorId && rule.equals === value) sectors.add(rule.sectorId);
	}
	const [sectorId] = sectors;
	return { ...(sectorId && sectors.size === 1 ? { type: "sector" as const, sectorId } : snapshot.fallback), flow, review };
}
async function existingReply(db: Reader, instance: string, clientId: number, incomingId: number): Promise<Match | null> {
	const replies = metaTable(instance, "replies");
	const deliveries = metaTable(instance, "deliveries");
	const [row] = await db.$queryRawUnsafe<Match[]>(
		`SELECT r.target, d.contact_id AS contactId, d.message_id AS originalMessageId, d.sector_id AS sectorId, d.user_id AS userId
		 FROM ${replies} r JOIN ${deliveries} d ON d.message_id=r.message_id AND d.instance=r.instance AND d.client_id=r.client_id
		 WHERE r.incoming_id=? AND r.instance=? AND r.client_id=?`, incomingId, instance, clientId
	);
	if (!row) return null;
	const raw: StoredTarget = typeof row.target === "string" ? JSON.parse(row.target) : row.target;
	const { type, sectorId, botId, flow, cardIndex, cardTitle } = raw;
	const target: ReplyTarget = { type, ...(sectorId ? { sectorId } : {}), ...(botId ? { botId } : {}) };
	return { ...row, target, ...(flow ? { flow } : {}), ...(cardIndex != null ? { cardIndex } : {}), ...(cardTitle ? { cardTitle } : {}) };
}

export function getRecordedTemplateReply(instance: string, clientId: number, incomingId: number) {
	metaTable(instance, "replies");
	return withDatabaseTenant(instance, () => existingReply(database, instance, clientId, incomingId));
}

export async function resolveTemplateReply(input: ReplyInput): Promise<Match | null> {
	const { instance, clientId, contactId, incomingId, quotedWabaId, payload, receivedAt } = input;
	const form = payload?.match(/^ipf:([a-f0-9]{32})$/);
	const token = form ?? payload?.match(/^ip:([a-f0-9]{32}):([0-9])(?::([0-9]))?$/);
	if (payload != null && !token) return null;
	if (!token && !quotedWabaId && !input.allowSpontaneous) return null;
	if (!Number.isFinite(receivedAt.getTime())) return null;
	const deliveries = metaTable(instance, "deliveries");
	const replies = metaTable(instance, "replies");
	const filters = ["d.instance=?", "d.client_id=?", "d.contact_id=?", "m.status NOT IN ('ERROR','REVOKED')"];
	const args: (number | string | Date)[] = [instance, clientId, contactId];
	if (token) {
		filters.push("d.token=?");
		args.push(token[1]!);
	}
	if (quotedWabaId) {
		filters.push("BINARY m.waba_id=?");
		args.push(quotedWabaId);
	}
	if (!token && !quotedWabaId) {
		// WABA webhooks report seconds. Permit the remainder of the same second.
		filters.push("d.waiting=1 AND d.responded_at IS NULL AND d.accepted_at > ? AND d.accepted_at < ?");
		args.push(new Date(receivedAt.getTime() - 86_400_000), new Date(receivedAt.getTime() + 1000));
	}
	return withDatabaseTenant(instance, async () => database.$transaction(async tx => {
		const found = await existingReply(tx, instance, clientId, incomingId);
		if (found) return found.contactId === contactId ? found : null;
		const rows = await tx.$queryRawUnsafe<Candidate[]>(
			`SELECT d.message_id AS originalMessageId, d.contact_id AS contactId, d.user_id AS userId, d.sector_id AS sectorId, d.snapshot
			 FROM ${deliveries} d JOIN messages m ON m.id=d.message_id AND m.instance=? AND m.client_id=d.client_id
			 WHERE ${filters.join(" AND ")} LIMIT 2 FOR UPDATE`, instance, ...args
		);
		if (rows.length !== 1) return null;
		const { snapshot: raw, ...delivery } = rows[0]!;
		const snapshot: Snapshot = typeof raw === "string" ? JSON.parse(raw) : raw;
		const index = token?.[2] != null ? Number(token[2]) : null;
		const cardIndex = token?.[3] != null ? Number(token[3]) : undefined;
		if (form && (!snapshot.fields || !input.flowFields)) return null;
		const target: StoredTarget | undefined = form ? formTarget(snapshot, input.flowFields!) :
			index === null ? snapshot.fallback : snapshot.buttons.find(b => b.index === index && b.cardIndex === cardIndex)?.target;
		if (!target) return null;
		const resolved = cardIndex == null ? target : {
			...target, cardIndex, cardTitle: snapshot.cards?.[cardIndex]?.body.slice(0, 180) || "Oferta " + (cardIndex + 1)
		};
		await tx.$executeRawUnsafe(
			`INSERT INTO ${replies} (incoming_id,message_id,instance,client_id,target,button_index)
			 VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE incoming_id=incoming_id`,
			incomingId, delivery.originalMessageId, instance, clientId, JSON.stringify(resolved), index
		);
		const result = await existingReply(tx, instance, clientId, incomingId);
		if (result?.contactId !== contactId) return null;
		if (result.originalMessageId !== delivery.originalMessageId) return result;
		await tx.$executeRawUnsafe(
			`UPDATE ${deliveries} SET responded_at=COALESCE(responded_at,?) WHERE message_id=? AND instance=? AND client_id=?`,
			receivedAt, delivery.originalMessageId, instance, clientId
		);
		return result;
	}, { isolationLevel: "ReadCommitted" }));
}
