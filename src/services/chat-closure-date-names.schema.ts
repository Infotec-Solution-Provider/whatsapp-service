import { knownTenantSqlDatabase, tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import database from "./prisma.service";

type CalendarColumn = {
	databaseName: string;
	tableType: string;
	engine: string;
	columnName: string;
	columnType: string;
	isNullable: string;
	characterSet: string | null;
	columnKey: string;
};

const ready = new Map<string, Promise<void>>();

export class LegacyCalendarNamesUnavailable extends Error {
	constructor(cause?: unknown) {
		super("Não foi possível disponibilizar os nomes dos feriados.", { cause });
	}
}

function centralDatabase(): string | undefined {
	const config = process.env["WHATSAPP_DATABASE_URL"];
	if (!config) return undefined;
	try {
		const url = new URL(config);
		const name = decodeURIComponent(url.pathname.slice(1));
		if (url.protocol === "mysql:" && /^[a-z\d_-]+$/i.test(name) && name.toLowerCase() !== "crm-sgr-infotec-prod") return name;
	} catch {
		// Never include a connection string in an error.
	}
	return undefined;
}

async function inspect(expected: string, runtime: boolean): Promise<boolean> {
	const table = runtime ? "wpp_runtime_chat_auto_finish_closed_dates" : "chat_auto_finish_closed_dates";
	const columns = await database.$queryRaw<CalendarColumn[]>`
		SELECT DATABASE() AS databaseName, t.TABLE_TYPE AS tableType, t.ENGINE AS engine,
		       c.COLUMN_NAME AS columnName, c.COLUMN_TYPE AS columnType, c.IS_NULLABLE AS isNullable,
		       c.CHARACTER_SET_NAME AS characterSet, c.COLUMN_KEY AS columnKey
		FROM information_schema.TABLES t
		JOIN information_schema.COLUMNS c
		  ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
		WHERE t.TABLE_SCHEMA = DATABASE() AND t.TABLE_NAME = ${table}
	`;
	const byName = new Map(columns.map(column => [column.columnName, column]));
	const instance = byName.get("instance");
	const date = byName.get("date");
	const name = byName.get("name");
	const primaryKeys = columns.filter(column => column.columnKey === "PRI");
	if (!columns.every(column => column.databaseName === expected && column.tableType === "BASE TABLE" && column.engine === "InnoDB") ||
		primaryKeys.length !== 2 || instance?.columnType !== "varchar(191)" || instance.isNullable !== "NO" ||
		instance.columnKey !== "PRI" || date?.columnType !== "date" || date.isNullable !== "NO" || date.columnKey !== "PRI") {
		throw new Error("Unexpected WhatsApp closure dates table");
	}
	if (!name) return false;
	if (name.columnType !== "varchar(60)" || name.isNullable !== "YES" || name.characterSet !== "latin1") {
		throw new Error("Unexpected WhatsApp closure date name column");
	}
	return true;
}

async function prepare(expected: string, runtime: boolean): Promise<void> {
	if (await inspect(expected, runtime)) return;
	let alterFailure: unknown;
	try {
		if (runtime) {
			await database.$executeRaw`ALTER TABLE wpp_runtime_chat_auto_finish_closed_dates ADD COLUMN name VARCHAR(60) CHARACTER SET latin1 NULL`;
		} else {
			await database.$executeRaw`ALTER TABLE chat_auto_finish_closed_dates ADD COLUMN name VARCHAR(60) CHARACTER SET latin1 NULL`;
		}
	} catch (error) {
		alterFailure = error;
	}
	// Another process may have appended the column while this request was inspecting it.
	if (!await inspect(expected, runtime)) throw new LegacyCalendarNamesUnavailable(alterFailure);
}

export async function withLegacyCalendarNames<T>(instance: string, action: () => Promise<T>): Promise<T> {
	const runtime = tenantSqlEnabled();
	const expected = runtime ? knownTenantSqlDatabase(instance) : centralDatabase();
	if (!expected) throw new LegacyCalendarNamesUnavailable();
	const key = `${runtime ? "runtime" : "central"}:${expected}`;
	let pending = ready.get(key);
	if (!pending) {
		pending = withDatabaseTenant(instance, () => prepare(expected, runtime));
		ready.set(key, pending);
	}
	try {
		await pending;
		// The tenant router starts a lazy SQL operation when its thenable is awaited.
		return await withDatabaseTenant(instance, async () => await action());
	} catch (error) {
		if (ready.get(key) === pending) ready.delete(key);
		throw error instanceof LegacyCalendarNamesUnavailable ? error : new LegacyCalendarNamesUnavailable(error);
	}
}
