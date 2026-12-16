import { createHash } from "node:crypto";
import resolveContactIdentity, { registeredContactPhoneAlternatives } from "../../utils/resolve-contact-identity";

export const CONTACT_PAGE_SIZE = 50;
export const CONTACT_IMPORT_PROBLEMS = {
	scope: "O acesso ao canal ou sua configuração mudou. Confira o canal antes de tentar novamente.",
	source: "A sessão principal ou a conta do WhatsApp mudou. Confira o canal antes de tentar novamente.",
	offline: "A sessão principal está temporariamente indisponível. Conecte-a e tente novamente.",
	provider: "Não foi possível confirmar a agenda no host. Confira o canal e tente novamente.",
	storage: "Não foi possível salvar a página de contatos. Tente novamente."
} as const;
export type ContactImportProblem = keyof typeof CONTACT_IMPORT_PROBLEMS;

export class ContactImportFailure extends Error {
	constructor(public readonly problem: ContactImportProblem, public readonly retry = false) {
		super(CONTACT_IMPORT_PROBLEMS[problem]);
	}
}

export type ContactImportTotals = { scanned: number; created: number; existing: number; skipped: number };
export type ContactImportState = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED";
export type ContactImportRun = {
	id: string;
	state: ContactImportState;
	totals: ContactImportTotals;
	createdAt: string;
	updatedAt: string;
	error: string | null;
};

export type ContactSource = { sessionId: string; sourceAccount: string };
export type ImportedContact = { name: string; phone: string; whatsappId: string; phones: string[]; whatsappIds: string[] };
export type ContactPage = ContactSource & { contacts: Array<ImportedContact | null>; nextCursor: string | null };
export const hashSource = (value: string) => createHash("sha256").update(value).digest("hex");

function normalizeContact(value: unknown): ImportedContact | null {
	if (!value || typeof value !== "object") return null;
	const { phone, lid, name } = value as Record<string, unknown>;
	if (typeof phone !== "string" || !/^[1-9]\d{5,14}$/.test(phone)) return null;
	const lidDigits = typeof lid === "string" ? lid.match(/^([1-9]\d{0,19})(?:@lid)?$/)?.[1] : undefined;
	const cleanName = typeof name === "string" ? name.replace(/[\x00-\x1f\x7f]/g, " ").trim() : "";
	const displayName = [...resolveContactIdentity(phone, cleanName).name].slice(0, 191).join("");
	const phones = registeredContactPhoneAlternatives(phone);
	const ids = phones.flatMap((value) => [value, value + "@s.whatsapp.net", value + "@c.us"]);
	const typedLid = lidDigits ? `${lidDigits}@lid` : null;
	if (typedLid) ids.push(typedLid);
	return { name: displayName, phone, whatsappId: typedLid ?? phone, phones, whatsappIds: [...new Set(ids)] };
}

function validToken(value: unknown, maxLength: number): value is string {
	return typeof value === "string" && Boolean(value.trim()) && value.length <= maxLength && !/[\x00-\x1f\x7f]/.test(value);
}

const zapoCursor = /^[1-9]\d{0,19}(?::\d{1,5})?@(?:s\.whatsapp\.net|c\.us|lid)$/i;
const baileysContactCursor = /^c:[1-9]\d{0,19}@(?:s\.whatsapp\.net|lid)$/;
const baileysMappingCursor = /^m:(?:lid-mapping-[1-9]\d{0,19}_reverse)?$/;

function progresses(cursor: string | null, nextCursor: string): boolean {
	if (zapoCursor.test(nextCursor)) {
		// The host compares JIDs in the mailbox's SQL collation; preserve that order.
		return cursor === null || (zapoCursor.test(cursor) && cursor.toLowerCase() !== nextCursor.toLowerCase());
	}
	if (baileysContactCursor.test(nextCursor)) {
		return cursor === null || (baileysContactCursor.test(cursor) && nextCursor > cursor);
	}
	if (baileysMappingCursor.test(nextCursor)) {
		if (cursor === null || baileysContactCursor.test(cursor)) return nextCursor === "m:";
		return baileysMappingCursor.test(cursor) && nextCursor !== "m:" && nextCursor !== cursor;
	}
	return false;
}

export function parseContactPage(value: unknown, previous: ContactSource | null, cursor: string | null): ContactPage {
	if (!value || typeof value !== "object") throw new ContactImportFailure("provider");
	const { contacts, nextCursor, sessionId, sourceAccount } = value as Record<string, unknown>;
	if (!Array.isArray(contacts) || contacts.length > CONTACT_PAGE_SIZE ||
		!validToken(sessionId, 191) || typeof sourceAccount !== "string" || !/^[a-f0-9]{64}$/.test(sourceAccount) ||
		(nextCursor !== null && !validToken(nextCursor, 512))) {
		throw new ContactImportFailure("provider");
	}
	if (previous && (previous.sessionId !== sessionId || previous.sourceAccount !== sourceAccount)) {
		throw new ContactImportFailure("source");
	}
	if (nextCursor && !progresses(cursor, nextCursor)) throw new ContactImportFailure("provider");
	return { contacts: contacts.map(normalizeContact), nextCursor, sessionId, sourceAccount };
}
