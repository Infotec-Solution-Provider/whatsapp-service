import { BadRequestError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../../sdk-local";
import { monitorPeopleSector } from "./monitor-people-scope";

type SearchColumn = "all" | "name" | "phone" | "customer";

interface PeopleSearch {
	searchText: string;
	searchColumn: SearchColumn;
	page: number;
}

interface PersonContact {
	id: number;
	name: string;
	phone: string | null;
	customerId: number | null;
}

interface PersonCustomer {
	id: number;
	name: string;
	erp: string | null;
	document: string | null;
	phone: string | null;
}

type Reader<Row> = (sql: string, params: unknown[]) => Promise<Row[]>;
interface PeopleReaders {
	contacts: Reader<PersonContact>;
	customers: Reader<PersonCustomer>;
}

const PAGE_SIZE = 10;

function parsePeopleSearch(input: unknown): PeopleSearch {
	if (!input || typeof input !== "object" || Array.isArray(input)) throw new BadRequestError("Informe a busca.");
	const { searchText, searchColumn, page = 1 } = input as Record<string, unknown>;
	if (typeof searchText !== "string" || !searchText.trim() || searchText.length > 250) {
		throw new BadRequestError("Informe um termo de busca de até 250 caracteres.");
	}
	if (searchColumn !== "all" && searchColumn !== "name" && searchColumn !== "phone" && searchColumn !== "customer") {
		throw new BadRequestError("Campo de busca inválido.");
	}
	if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 1_000_000) {
		throw new BadRequestError("Página inválida.");
	}
	return { searchText: searchText.trim(), searchColumn, page };
}

function like(value: string): string {
	return `%${value.replace(/[=%_]/g, "=$&")}%`;
}

function digitsSql(column: string, punctuation: string[] = [" ", "-", "(", ")", ".", "+"]): string {
	return punctuation.reduce((expression, character) => `REPLACE(${expression}, '${character}', '')`, column);
}

function phonePattern(text: string): string | null {
	if (!/^[+\d\s().-]+$/.test(text)) return null;
	const digits = text.replace(/\D/g, "");
	if (!digits) return null;
	// A Brazilian search with DDI must also find local representations of its full DDD and number.
	return like(/^55\d{10,11}$/.test(digits) ? digits.slice(2) : digits);
}

function customerPhone(column: string, areaColumn: string): string {
	const number = digitsSql(column);
	const area = `TRIM(CAST(${areaColumn} AS CHAR))`;
	return `(CASE WHEN ${number} REGEXP '^[1-9][0-9]{9,14}$' THEN ${number}
		WHEN ${number} REGEXP '^[0-9]{8,9}$' AND ${area} REGEXP '^[1-9][0-9]$' THEN CONCAT(${area}, ${number})
		ELSE NULL END)`;
}

function filter(columns: string[], pattern: string) {
	return { predicates: columns.map(column => `${column} LIKE ? ESCAPE '='`), params: columns.map(() => pattern) };
}

async function readContacts(session: SessionData, search: PeopleSearch, phone: string | null, reader: Reader<PersonContact>) {
	if (search.searchColumn === "customer" || (search.searchColumn === "phone" && phone === null)) return [];
	const conditions = ["c.instance = ?", "c.is_deleted = 0", "(c.whatsapp_id IS NULL OR c.whatsapp_id NOT LIKE '%@g.us')"];
	const scope: unknown[] = [session.instance];
	const sectorId = monitorPeopleSector(session);
	if (sectorId !== null) {
		conditions.push(`EXISTS (SELECT 1 FROM contacts_sectors cs JOIN sectors s ON s.id = cs.sectorId
			WHERE cs.contactId = c.id AND s.instance = c.instance AND cs.sectorId = ?)`);
		scope.push(sectorId);
	}
	const name = filter(search.searchColumn === "phone" ? [] : ["c.name"], like(search.searchText));
	const number = filter(phone !== null && search.searchColumn !== "name" ? [digitsSql("c.phone")] : [], phone ?? "");
	return reader(`SELECT c.id, c.name, NULLIF(TRIM(c.phone), '') AS phone, c.customer_id AS customerId FROM contacts c
		WHERE ${conditions.join(" AND ")} AND (${[...name.predicates, ...number.predicates].join(" OR ")})
		ORDER BY c.id ASC LIMIT ? OFFSET ?`, [...scope, ...name.params, ...number.params, PAGE_SIZE + 1, (search.page - 1) * PAGE_SIZE]);
}

async function readCustomers(session: SessionData, search: PeopleSearch, phone: string | null, reader: Reader<PersonCustomer>) {
	if (search.searchColumn === "phone" && phone === null) return [];
	const phoneFields = [["c.FONE1", "c.AREA1"], ["c.FONE2", "c.AREA2"], ["c.FONE3", "c.AREA3"], ["c.FAX", "c.AREAFAX"]] as const;
	const phones = phoneFields.map(([column, area]) => customerPhone(column, area));
	const name = filter(search.searchColumn !== "phone" ? ["c.RAZAO", "c.FANTASIA"] : [], like(search.searchText));
	const crm = search.searchColumn === "all" || search.searchColumn === "customer";
	const erp = filter(crm ? ["c.COD_ERP"] : [], like(search.searchText));
	const doc = search.searchText.replace(/\D/g, "");
	const document = filter(crm && /^[\d.\s/-]+$/.test(search.searchText) && doc
		? [digitsSql("c.CPF_CNPJ", [" ", ".", "/", "-"])] : [], like(doc));
	const number = filter(phone !== null && (search.searchColumn === "all" || search.searchColumn === "phone") ? phones : [], phone ?? "");
	const preferred = number.predicates.length ? `CASE ${number.predicates.map((predicate, i) => `WHEN ${predicate} THEN ${phones[i]}`).join(" ")} END, ` : "";
	const sectorId = monitorPeopleSector(session);
	const scope = sectorId !== null ? "c.SETOR = ? AND " : "";
	return reader(`SELECT c.CODIGO AS id, COALESCE(NULLIF(TRIM(c.RAZAO), ''), NULLIF(TRIM(c.FANTASIA), ''), '') AS name,
		CAST(c.COD_ERP AS CHAR) AS erp, CAST(c.CPF_CNPJ AS CHAR) AS document, COALESCE(${preferred}${phones.join(", ")}) AS phone
		FROM clientes c WHERE ${scope}(${[...name.predicates, ...erp.predicates, ...document.predicates, ...number.predicates].join(" OR ")})
		ORDER BY c.CODIGO ASC LIMIT ? OFFSET ?`, [
		...number.params, ...(sectorId === null ? [] : [sectorId]), ...name.params, ...erp.params, ...document.params, ...number.params,
		PAGE_SIZE + 1, (search.page - 1) * PAGE_SIZE
	]);
}

export async function readMonitorPeople(session: SessionData, input: unknown, readers: PeopleReaders) {
	const search = parsePeopleSearch(input);
	const phone = phonePattern(search.searchText);
	const [contacts, customers] = await Promise.all([
		readContacts(session, search, phone, readers.contacts),
		readCustomers(session, search, phone, readers.customers)
	]);
	return {
		contacts: contacts.slice(0, PAGE_SIZE).map(contact => ({
			...contact, id: Number(contact.id), customerId: Number(contact.customerId) > 0 ? Number(contact.customerId) : null
		})),
		customers: customers.slice(0, PAGE_SIZE).map(customer => ({ ...customer, id: Number(customer.id) })),
		page: search.page,
		hasNext: contacts.length > PAGE_SIZE || customers.length > PAGE_SIZE
	};
}
