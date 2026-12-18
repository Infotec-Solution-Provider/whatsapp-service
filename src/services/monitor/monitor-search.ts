import type { MonitorCategory, MonitorFilters } from "./monitor-contract";
import type { MonitorQuery } from "./monitor-query";

const fields = {
	contactName: 1,
	phone: 2,
	legalName: 4,
	tradeName: 8,
	document: 16,
	customerCode: 32,
	erpCode: 64,
	message: 128,
	scheduleDescription: 256,
	groupName: 512
} as const;
// Preserve field bits when adding scores. One exact hit outweighs all possible prefixes.
const prefixWeight = 1024;
const exactWeight = prefixWeight * 16;
type SearchField = keyof typeof fields;
type Search = Pick<MonitorFilters, "searchText" | "searchColumn">;

export interface ScoredSearch {
	score: MonitorQuery;
	match: MonitorQuery;
}

export function monitorSearchMatches(value: unknown): SearchField[] {
	const score = Number(value);
	return (Object.keys(fields) as SearchField[]).filter((field) => (score & fields[field]) !== 0);
}

export function monitorLike(value: string, exact = false): string {
	const escaped = value.replace(/[=%_]/g, "=$&");
	return exact ? escaped : `%${escaped}%`;
}

export function sumSearchScores(queries: ScoredSearch[]): ScoredSearch {
	return {
		score: {
			sql: queries.map(({ score }) => score.sql).join(" + ") || "0",
			params: queries.flatMap(({ score }) => score.params)
		},
		match: {
			sql: queries.map(({ match }) => match.sql).join(" OR ") || "0",
			params: queries.flatMap(({ match }) => match.params)
		}
	};
}

function exactSearch(field: SearchField, match: MonitorQuery): ScoredSearch {
	return { match, score: { sql: String(exactWeight + fields[field]), params: [] } };
}

export function monitorFieldScore(
	field: SearchField,
	column: string,
	text: string,
	{ encoded = false, digits = false, exactOnly = false, alternatives = [] as string[] } = {}
): ScoredSearch {
	const columns = [column, ...alternatives];
	const terms = columns.map(column => ({ column, text }));
	if (encoded) {
		const encodedText = encodeURIComponent(Buffer.from(text, "utf8").toString("utf8"));
		if (encodedText !== text) terms.push({ column, text: encodedText });
	}
	if (digits && /^[+\s().\d/-]+$/.test(text) && /\d/.test(text)) {
		const number = text.replace(/\D/g, "");
		for (const source of columns) {
			const normalized = [" ", "(", ")", ".", "-", "/", "+"].reduce(
				(value, char) => `REPLACE(${value}, '${char}', '')`,
				source
			);
			terms.push({ column: normalized, text: number });
			if (field === "phone" && /^55\d{10,11}$/.test(number)) terms.push({ column: normalized, text: number.slice(2) });
		}
	}
	const condition = terms.map((term) => `${term.column} LIKE ? ESCAPE '='`).join(" OR ");
	const exactParams = terms.map((term) => monitorLike(term.text, true));
	if (exactOnly) return exactSearch(field, { sql: condition, params: exactParams });
	const partialParams = terms.map((term) => monitorLike(term.text));
	return {
		match: { sql: condition, params: partialParams },
		score: {
			sql: `CASE WHEN ${condition} THEN ${exactWeight + fields[field]}
				WHEN ${condition} THEN ${prefixWeight + fields[field]}
				WHEN ${condition} THEN ${fields[field]} ELSE 0 END`,
			params: [...exactParams, ...exactParams.map(value => value + "%"), ...partialParams]
		}
	};
}

export function searchesCrm({ searchText, searchColumn }: Search): boolean {
	return Boolean(searchText) && ["all", "name", "customer", "document", "customerCode", "erpCode"].includes(searchColumn);
}

export function crmSearchScore(search: Search, alias: string): ScoredSearch {
	const { searchText: text, searchColumn: selected } = search;
	const queries: ScoredSearch[] = [];
	if (selected === "all" || selected === "name" || selected === "customer") {
		queries.push(monitorFieldScore("legalName", `${alias}.RAZAO`, text));
		queries.push(monitorFieldScore("tradeName", `${alias}.FANTASIA`, text));
	}
	if (selected === "all" || selected === "customer" || selected === "document") {
		queries.push(monitorFieldScore("document", `${alias}.CPF_CNPJ`, text, { digits: true }));
	}
	if (selected === "all" && /^\d+$/.test(text))
		queries.push(monitorFieldScore("customerCode", `CAST(${alias}.CODIGO AS CHAR)`, text));
	if (selected === "customerCode" && /^[1-9]\d{0,9}$/.test(text))
		queries.push(exactSearch("customerCode", {
			sql: `${alias}.CODIGO = ?`,
			params: [Number(text)]
		}));
	if (selected === "all" || selected === "customer" || selected === "erpCode") {
		queries.push(monitorFieldScore("erpCode", `${alias}.COD_ERP`, text, { exactOnly: selected === "erpCode" }));
	}
	return sumSearchScores(queries);
}

export function crmMatchesQuery(search: Search): MonitorQuery {
	const { score, match } = crmSearchScore(search, "cu");
	return {
		sql: `SELECT cu.CODIGO AS customer_id, ${score.sql} AS search_score FROM clientes cu WHERE ${match.sql}`,
		params: [...score.params, ...match.params]
	};
}

export interface CrmSearchMatch {
	customer_id: unknown;
	search_score: unknown;
}

export function linkedCustomerScore(matches: CrmSearchMatch[], column = "ct.customer_id"): ScoredSearch {
	const groups = new Map<number, number[]>();
	for (const match of matches) {
		const score = Number(match.search_score);
		const ids = groups.get(score) ?? [];
		ids.push(Number(match.customer_id));
		groups.set(score, ids);
	}
	const predicate = (ids: number[]) => `${column} IN (${ids.map(() => "?").join(",")})`;
	const params = [...groups.values()].flat();
	const match = { sql: params.length ? predicate(params) : "0", params };
	return {
		match,
		score: {
			sql: groups.size
				? `CASE ${[...groups].map(([score, ids]) =>
					`WHEN ${predicate(ids)} THEN ${score}`
				).join(" ")} ELSE 0 END`
				: "0",
			params
		}
	};
}

export const exactSearchOrder = `CASE WHEN search_score >= ${exactWeight} THEN 0 WHEN search_score >= ${prefixWeight} THEN 1 ELSE 2 END`;
export function searchRank(value: unknown) {
	const score = Number(value);
	return score >= exactWeight ? 2 : score >= prefixWeight ? 1 : 0;
}

export function conversationSearchScore(
	category: MonitorCategory,
	f: Search,
	local: boolean,
	instance: string,
	customerMatches: CrmSearchMatch[],
	columns = { name: "ct.name", phone: "ct.phone", customerId: "ct.customer_id", message: "lm.body" }
): ScoredSearch {
	const searchQueries: ScoredSearch[] = [];
	if (f.searchText) {
		const options = { encoded: local && category !== "internal" };
		const matches = (field: MonitorFilters["searchColumn"]) => f.searchColumn === "all" || f.searchColumn === field;
		if (matches("name"))
			searchQueries.push(category === "internal"
				? monitorFieldScore("groupName", "c.group_name", f.searchText)
				: monitorFieldScore("contactName", columns.name, f.searchText, options));
		if (category !== "internal" && matches("phone"))
			searchQueries.push(monitorFieldScore("phone", columns.phone, f.searchText, { digits: true }));
		if (category !== "internal" && searchesCrm(f))
			searchQueries.push(local ? crmSearchScore(f, "cu") : linkedCustomerScore(customerMatches, columns.customerId));
		if (matches("message"))
			searchQueries.push(category === "schedule"
				? monitorFieldScore("scheduleDescription", "c.description", f.searchText, options)
				: monitorFieldScore("message", columns.message, f.searchText, {
					encoded: options.encoded || (category === "wpp" && instance === "vollo")
				}));
	}
	return sumSearchScores(searchQueries);
}
