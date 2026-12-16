import { BadRequestError } from "@rgranatodutra/http-errors";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { withLegacyCalendarNames } from "./chat-closure-date-names.schema";
import prismaService from "./prisma.service";

function parseDate(value: unknown): Date {
	if (typeof value === "string" && /^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) {
		const date = new Date(`${value}T00:00:00.000Z`);
		if (Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value) return date;
	}
	throw new BadRequestError("Informe uma data válida no formato AAAA-MM-DD.");
}

export async function listForInstances(instances: string[], through?: string) {
	if (tenantSqlEnabled()) {
		const limit = through ? parseDate(through).toISOString().slice(0, 10) : null;
		const dates = await Promise.all([...new Set(instances)].map(instance =>
			withDatabaseTenant(instance, async () => await prismaService.$queryRaw<{ instance: string; date: string }[]>`
				SELECT instance, DATE_FORMAT(date, '%Y-%m-%d') AS date
				FROM wpp_runtime_chat_auto_finish_closed_dates
				WHERE instance = ${instance} AND (${limit} IS NULL OR date <= ${limit})
				ORDER BY date ASC
			`)
		));
		return dates.flat().sort((left, right) => left.date.localeCompare(right.date));
	}
	const rows = await prismaService.chatAutoFinishClosedDate.findMany({
		where: { instance: { in: instances }, ...(through ? { date: { lte: parseDate(through) } } : {}) },
		select: { instance: true, date: true },
		orderBy: { date: "asc" }
	});
	return rows.map(({ instance, date }) => ({ instance, date: date.toISOString().slice(0, 10) }));
}

export type NamedClosedDate = { date: string; name: string | null };

export async function listNamedClosedDates(instance: string): Promise<NamedClosedDate[]> {
	return withLegacyCalendarNames(instance, () => tenantSqlEnabled()
		? prismaService.$queryRaw<NamedClosedDate[]>`
			SELECT DATE_FORMAT(date, '%Y-%m-%d') AS date, name
			FROM wpp_runtime_chat_auto_finish_closed_dates WHERE instance = ${instance} ORDER BY date
		`
		: prismaService.$queryRaw<NamedClosedDate[]>`
			SELECT DATE_FORMAT(date, '%Y-%m-%d') AS date, name
			FROM chat_auto_finish_closed_dates WHERE instance = ${instance} ORDER BY date
		`);
}

function parseNameInput(input: unknown): string | null | undefined {
	if (input === undefined) return undefined;
	if (!input || typeof input !== "object" || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype ||
		Object.keys(input).some(key => key !== "name")) throw new BadRequestError("Dados de calendário inválidos.");
	if (!Object.hasOwn(input, "name")) return undefined;
	const { name } = input as { name: unknown };
	if (name === null) return null;
	if (typeof name !== "string") throw new BadRequestError("Informe um nome válido.");
	const value = name.trim();
	if (!value || value.length > 60 || /[^\u0020-\u007e\u00a0-\u00ff]/.test(value)) {
		throw new BadRequestError("Use até 60 caracteres compatíveis com o CRM.");
	}
	return value;
}

export async function addClosedDate(instance: string, value: unknown, input?: unknown): Promise<void> {
	const date = parseDate(value);
	const name = parseNameInput(input);
	if (name !== undefined) {
		const day = date.toISOString().slice(0, 10);
		await withLegacyCalendarNames(instance, () => tenantSqlEnabled()
			? prismaService.$executeRaw`
				INSERT INTO wpp_runtime_chat_auto_finish_closed_dates (instance, date, name)
				VALUES (${instance}, ${day}, ${name})
				ON DUPLICATE KEY UPDATE name = VALUES(name)
			`
			: prismaService.$executeRaw`
				INSERT INTO chat_auto_finish_closed_dates (instance, date, name)
				VALUES (${instance}, ${day}, ${name})
				ON DUPLICATE KEY UPDATE name = VALUES(name)
			`);
		return;
	}
	if (tenantSqlEnabled()) {
		await withDatabaseTenant(instance, async () => await prismaService.$executeRaw`
			INSERT INTO wpp_runtime_chat_auto_finish_closed_dates (instance, date)
			VALUES (${instance}, ${date.toISOString().slice(0, 10)})
			ON DUPLICATE KEY UPDATE date = VALUES(date)
		`);
		return;
	}
	await prismaService.chatAutoFinishClosedDate.createMany({ data: [{ instance, date }], skipDuplicates: true });
}

export async function removeClosedDate(instance: string, value: unknown): Promise<void> {
	const date = parseDate(value);
	if (tenantSqlEnabled()) {
		await withDatabaseTenant(instance, async () => await prismaService.$executeRaw`
			DELETE FROM wpp_runtime_chat_auto_finish_closed_dates
			WHERE instance = ${instance} AND date = ${date.toISOString().slice(0, 10)}
		`);
		return;
	}
	await prismaService.chatAutoFinishClosedDate.deleteMany({ where: { instance, date } });
}
