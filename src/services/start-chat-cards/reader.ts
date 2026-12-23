import type { Customer, SessionData } from "../../sdk-local";
import { safeDecode } from "../../utils/safe-encode";
import { assertMonitorPeopleAdmin, monitorPeopleCustomerAllowed } from "../monitor/monitor-people-scope";
import { scheduleCivilDate } from "../operator-schedules.contract";
import { parseCardQuery, type CardSchedule, type StartChatCardSummary } from "./contract";
import { CardRepository, type CardContact, type Execute } from "./repository";
import type { StartChatCardModel } from "../start-chat-cards.models";

export type CardCustomer = Pick<Customer, "CODIGO" | "OPERADOR" | "SETOR" | "COD_UNIDADE" | "CIDADE" | "ESTADO" | "OBS_CLIENTES">;
export interface CardSources {
	whatsapp: Execute;
	crm: Execute;
	customers(ids: number[]): Promise<CardCustomer[]>;
	wallets(): Promise<number[]>;
}
type Visible = { contact: CardContact; customer: CardCustomer | null; card: StartChatCardSummary };
type Linked = Visible & { customer: CardCustomer };

function empty(contactId: number, status: StartChatCardSummary["status"]): StartChatCardSummary {
	return { contactId, customerId: null, status, owner: null, agenda: status, next: null, whatsapp: null, telephony: null };
}

// Legacy CRM codes are signed. Only null means this contact has no linked customer.
const customerCodes = (values: (number | null)[]) => [...new Set(values.filter((v): v is number => Number.isSafeInteger(v)))];
const positiveIds = (values: (number | null)[]) => [...new Set(values.map(Number).filter(v => Number.isSafeInteger(v) && v > 0))];
const clean = (value: string | null | undefined) => value?.trim() || undefined;
const numberOrNull = (value: unknown) => value != null && Number.isFinite(Number(value)) ? Number(value) : null;
const utc = (value: string) => new Date(value.replace(" ", "T") + "Z").toISOString();

function phone(value: string | null, area?: string | null) {
	const digits = String(value ?? "").replace(/\D/g, "");
	const complete = digits.length < 10 ? String(area ?? "").replace(/\D/g, "") + digits : digits;
	const national = /^55\d{10,11}$/.test(complete) ? complete.slice(2) : complete;
	return /^\d{10,11}$/.test(national) ? national : null;
}

async function loadAgenda(repo: CardRepository, rows: Visible[], customerIds: number[], now: Date) {
	const contactIds = rows.map(({ card }) => card.contactId);
	const [wa, tel] = await Promise.all([
		repo.whatsappSchedules(contactIds, now).catch(() => null),
		customerIds.length ? repo.telephonySchedules(customerIds, now).catch(() => null) : []
	]);
	const operators = positiveIds([
		...rows.map(({ customer }) => customer?.OPERADOR ?? null),
		...(wa ?? []).map(s => s.operatorId), ...(tel ?? []).map(s => s.operatorId)
	]);
	const names = new Map((operators.length ? await repo.operators(operators).catch(() => []) : [])
		.map(row => [Number(row.id), clean(row.name) ?? null]));
	const name = (id: number | null) => names.get(Number(id)) ?? null;
	const schedule = (channel: CardSchedule["channel"], record: { dateText: string; operatorId: number | null } | undefined) =>
		record ? { channel, operator: name(record.operatorId), at: channel === "WHATSAPP"
			? utc(record.dateText) : scheduleCivilDate(record.dateText).toISOString() } : null;

	for (const { card, customer } of rows) {
		if (customer) card.owner = name(customer.OPERADOR);
		try {
			card.whatsapp = schedule("WHATSAPP", wa?.find(s => Number(s.id) === card.contactId));
			// Telephony schedules require a CRM customer. WhatsApp is complete on its own otherwise.
			if (!customer) {
				card.agenda = wa ? "ok" : "unavailable";
				card.next = card.whatsapp;
				continue;
			}
			card.telephony = schedule("TELEFONIA", tel?.find(s => Number(s.id) === customer.CODIGO));
			// A partial query cannot establish the earliest date across both channels.
			if (!wa || !tel) card.agenda = "unavailable";
			else card.next = [card.whatsapp, card.telephony].filter((s): s is CardSchedule => s !== null)
				.sort((a, b) => a.at.localeCompare(b.at))[0] ?? null;
		} catch {
			card.agenda = "unavailable";
		}
	}
}

async function loadCustomerExtras(model: StartChatCardModel, repo: CardRepository, rows: Linked[], customerIds: number[], now: Date) {
	if (!rows.length) return;
	if (["agenda", "profile", "portfolio", "details"].includes(model)) {
		const ids = positiveIds(rows.map(({ customer }) => customer.COD_UNIDADE));
		const units = ids.length ? await repo.units(ids).catch(() => []) : [];
		for (const { customer, card } of rows) {
			const label = clean(units.find(unit => Number(unit.id) === customer.COD_UNIDADE)?.name);
			if (label) card.unit = label;
		}
	}
	if (model === "profile" || model === "details") {
		const positions = await repo.positions(customerIds).catch(() => []);
		for (const { customer, contact, card } of rows) {
			const city = [clean(customer.CIDADE), clean(customer.ESTADO)].filter(Boolean).join(", ");
			if (city) card.city = city;
			const note = clean(customer.OBS_CLIENTES);
			if (model === "details" && note) card.note = note.slice(0, 240);
			// CRM contacts and WhatsApp contacts have independent IDs. Only an exact, unique phone match is safe.
			const target = phone(contact.phone);
			if (!target || positions.length > 500) continue;
			const matches = positions.filter(row => Number(row.id) === customer.CODIGO &&
				(phone(row.phone, row.area) === target || phone(row.direct, row.directArea) === target));
			const role = matches.length === 1 && clean(matches[0]?.name);
			if (role) card.role = role;
		}
	}
	if (model === "timeline" || model === "purchases") {
		const [purchases, events] = await Promise.all([
			repo.purchases(customerIds, now).catch(() => null),
			model === "timeline" ? repo.events(customerIds).catch(() => []) : []
		]);
		for (const { customer, card } of rows) {
			const order = purchases?.find(row => Number(row.id) === customer.CODIGO);
			card.commercial = !purchases ? "unavailable" : !order ? "restricted" : "ok";
			if (order) {
				try {
					card.purchases = {
						lastAt: order.dateText ? scheduleCivilDate(order.dateText).toISOString() : null,
						lastAmount: numberOrNull(order.amount), count: Number(order.total), average: numberOrNull(order.mean)
					};
				} catch { card.commercial = "unavailable"; }
			}
			const event = events.find(row => Number(row.id) === customer.CODIGO);
			if (event) {
				try {
					card.lastEvent = { at: scheduleCivilDate(event.dateText).toISOString(),
						label: clean(event.name) ?? "Atendimento finalizado", operator: clean(event.operator) ?? null };
				} catch { /* An invalid historical date does not affect future schedules. */ }
			}
		}
	}
}

async function loadContactExtras(model: StartChatCardModel, repo: CardRepository, visible: Visible[],
	sources: CardSources, session: SessionData) {
	const contactProfile = model === "profile" || model === "details";
	if (!contactProfile && model !== "channels" && model !== "portfolio" && model !== "message") return;
	const rows = contactProfile ? visible.filter(row => !row.customer) : visible;
	if (!rows.length) return;
	const contactIds = rows.map(({ card }) => card.contactId);
	const wallets = await sources.wallets().catch(() => null);
	if (model === "message") {
		const messages = wallets && await repo.previews(contactIds, wallets).catch(() => null);
		for (const { card } of rows) {
			card.messageAccess = messages ? "ok" : "unavailable";
			const message = messages?.find(row => Number(row.id) === card.contactId);
			if (!message) continue;
			const text = clean(session.instance === "vollo" ? safeDecode(message.preview) : message.preview);
			if (!text) continue;
			try { card.message = { at: utc(message.dateText), text: Array.from(text).slice(0, 240).join("") }; }
			catch { card.messageAccess = "unavailable"; }
		}
	} else if (wallets) {
		const assignments = await repo.assignments(contactIds, wallets).catch(() => []);
		for (const { card } of rows) {
			const assignment = assignments.find(row => Number(row.id) === card.contactId);
			if (assignment?.sector) card.sector = assignment.sector;
			if ((model === "portfolio" || contactProfile) && assignment?.wallet) card.wallet = assignment.wallet;
		}
	}
}

export async function readStartChatCards(session: SessionData, input: Record<string, unknown>, sources: CardSources, now = new Date()) {
	const { ids, model, monitor } = parseCardQuery(input);
	if (monitor) assertMonitorPeopleAdmin(session);
	// Return the same shape for absent and inaccessible IDs. Never take a customer ID from the browser.
	const data = ids.map(id => empty(id, "restricted"));
	if (session.role === "EXTERNO") return { data };
	const repo = new CardRepository(session, sources.whatsapp, sources.crm);
	const contacts = await repo.contacts(ids);
	const candidates = customerCodes(contacts.map(c => c.customerId));
	const customers = candidates.length ? await sources.customers(candidates).catch(() => null) : [];
	const visible: Visible[] = [];
	for (const card of data) {
		const contact = contacts.find(c => Number(c.id) === card.contactId);
		if (!contact) continue;
		if (contact.customerId === null) {
			Object.assign(card, empty(card.contactId, "unlinked"));
			visible.push({ card, contact, customer: null });
			continue;
		}
		if (!customers) {
			Object.assign(card, empty(card.contactId, "unavailable"));
			continue;
		}
		const customer = customers.find(c => c.CODIGO === contact.customerId);
		if (!customer || !monitorPeopleCustomerAllowed(session, customer.SETOR)) continue;
		card.customerId = customer.CODIGO;
		card.status = card.agenda = "ok";
		visible.push({ card, contact, customer });
	}
	if (visible.length) {
		const linked = visible.filter((row): row is Linked => row.customer !== null);
		const customerIds = customerCodes(linked.map(({ customer }) => customer.CODIGO));
		await Promise.all([
			loadAgenda(repo, visible, customerIds, now),
			loadCustomerExtras(model, repo, linked, customerIds, now),
			loadContactExtras(model, repo, visible, sources, session)
		]);
	}
	return { data };
}
