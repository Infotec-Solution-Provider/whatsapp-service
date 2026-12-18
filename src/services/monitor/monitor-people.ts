import { BadRequestError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../../sdk-local";
import { monitorPeopleSector } from "./monitor-people-scope";

import type { MonitorFilters } from "./monitor-contract";
import { crmSearchScore, exactSearchOrder, searchRank, monitorFieldScore, monitorLike, monitorSearchMatches, sumSearchScores } from "./monitor-search";

type SearchColumn = Exclude<MonitorFilters["searchColumn"], "message">;
const peopleSearchColumns: readonly SearchColumn[] = ["all", "name", "phone", "customer", "document", "customerCode", "erpCode"];
const isPeopleSearchColumn = (value: unknown): value is SearchColumn =>
	peopleSearchColumns.some(column => column === value);

interface PeopleSearch {
	searchText: string;
	searchColumn: SearchColumn;
	page: number;
}

interface PersonContact {
	search_score: number | bigint;
	id: number;
	name: string;
	phone: string | null;
	customerId: number | null;
}

interface PersonCustomer {
	search_score: number | bigint;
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
	if (!isPeopleSearchColumn(searchColumn)) {
		throw new BadRequestError("Campo de busca inválido.");
	}
	if (typeof page !== "number" || !Number.isSafeInteger(page) || page < 1 || page > 1_000_000) {
		throw new BadRequestError("Página inválida.");
	}
	return { searchText: searchText.trim(), searchColumn, page };
}

function digitsSql(column: string, punctuation: string[] = [" ", "-", "(", ")", ".", "+"]): string {
	return punctuation.reduce((expression, character) => `REPLACE(${expression}, '${character}', '')`, column);
}

function phonePattern(text: string): string | null {
	if (!/^[+\d\s().-]+$/.test(text)) return null;
	const digits = text.replace(/\D/g, "");
	if (!digits) return null;
	// A Brazilian search with DDI must also find local representations of its full DDD and number.
	return monitorLike(/^55\d{10,11}$/.test(digits) ? digits.slice(2) : digits);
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
	const { searchColumn, searchText } = search;
	if (!["all", "name", "phone"].includes(searchColumn) || (searchColumn === "phone" && phone === null)) return [];
	const conditions = ["c.instance = ?", "c.is_deleted = 0", "(c.whatsapp_id IS NULL OR c.whatsapp_id NOT LIKE '%@g.us')"];
	const scope: unknown[] = [session.instance];
	const sectorId = monitorPeopleSector(session);
	if (sectorId !== null) {
		conditions.push(`EXISTS (SELECT 1 FROM contacts_sectors cs JOIN sectors s ON s.id = cs.sectorId
			WHERE cs.contactId = c.id AND s.instance = c.instance AND cs.sectorId = ?)`);
		scope.push(sectorId);
	}
	const fields = [];
	if (searchColumn !== "phone") fields.push(monitorFieldScore("contactName", "c.name", searchText));
	if (phone !== null && searchColumn !== "name") fields.push(monitorFieldScore("phone", "c.phone", searchText, { digits: true }));
	const { score, match } = sumSearchScores(fields);
	return reader(`SELECT c.id, c.name, NULLIF(TRIM(c.phone), '') AS phone, c.customer_id AS customerId, ${score.sql} AS search_score FROM contacts c
		WHERE ${conditions.join(" AND ")} AND (${match.sql})
		ORDER BY ${exactSearchOrder}, c.id ASC LIMIT ? OFFSET ?`, [...score.params, ...scope, ...match.params, PAGE_SIZE + 1, (search.page - 1) * PAGE_SIZE]);
}

async function readCustomers(session: SessionData, search: PeopleSearch, phone: string | null, reader: Reader<PersonCustomer>) {
	if (search.searchColumn === "phone" && phone === null) return [];
	const phoneFields = [["c.FONE1", "c.AREA1"], ["c.FONE2", "c.AREA2"], ["c.FONE3", "c.AREA3"], ["c.FAX", "c.AREAFAX"]] as const;
	const phones = phoneFields.map(([column, area]) => customerPhone(column, area));
	const fields = [crmSearchScore(search, "c")];
	const searchPhones = phone !== null && ["all", "phone"].includes(search.searchColumn);
	if (searchPhones) {
		const [first, ...alternatives] = phones;
		fields.push(monitorFieldScore("phone", first!, search.searchText, { alternatives, digits: true }));
	}
	const { score, match } = sumSearchScores(fields.filter(field => field.match.sql !== "0"));
	const number = filter(searchPhones ? phones : [], phone ?? "");
	const preferred = number.predicates.length ? `CASE ${number.predicates.map((predicate, i) => `WHEN ${predicate} THEN ${phones[i]}`).join(" ")} END, ` : "";
	const sectorId = monitorPeopleSector(session);
	const scope = sectorId !== null ? "c.SETOR = ? AND " : "";
	return reader(`SELECT c.CODIGO AS id, COALESCE(NULLIF(TRIM(c.RAZAO), ''), NULLIF(TRIM(c.FANTASIA), ''), '') AS name,
		CAST(c.COD_ERP AS CHAR) AS erp, CAST(c.CPF_CNPJ AS CHAR) AS document, COALESCE(${preferred}${phones.join(", ")}) AS phone,
		${score.sql} AS search_score
		FROM clientes c WHERE ${scope}(${match.sql})
		ORDER BY ${exactSearchOrder}, c.CODIGO ASC LIMIT ? OFFSET ?`, [
		...number.params, ...score.params, ...(sectorId === null ? [] : [sectorId]), ...match.params,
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
		contacts: contacts.slice(0, PAGE_SIZE).map(({ search_score, ...contact }) => ({
			searchMatches: monitorSearchMatches(search_score), exactSearchMatch: searchRank(search_score) === 2,
			...(searchRank(search_score) === 1 && { prefixSearchMatch: true }),
			...contact, id: Number(contact.id), customerId: Number(contact.customerId) > 0 ? Number(contact.customerId) : null
		})),
		customers: customers.slice(0, PAGE_SIZE).map(({ search_score, ...customer }) => ({
			...customer, id: Number(customer.id),
			searchMatches: monitorSearchMatches(search_score), exactSearchMatch: searchRank(search_score) === 2,
			...(searchRank(search_score) === 1 && { prefixSearchMatch: true })
		})),
		page: search.page,
		hasNext: contacts.length > PAGE_SIZE || customers.length > PAGE_SIZE
	};
}
