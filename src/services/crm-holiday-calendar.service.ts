import instancesService from "./instances.service";

function includesInstance(setting: string | undefined, instance: string): boolean {
	return setting?.split(",").some(name => name.trim() === instance) ?? false;
}

export function usesCrmHolidayCalendar(instance: string): boolean {
	return includesInstance(process.env["G02_ENABLED_INSTANCES"], instance);
}

export function isHolidayCalendarMigrating(instance: string): boolean {
	return includesInstance(process.env["G02_MIGRATING_INSTANCES"], instance);
}

function isCivilDate(value: unknown): value is string {
	if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
	const date = new Date(`${value}T00:00:00.000Z`);
	return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export async function readCrmHolidayDates(instance: string, through?: string): Promise<string[]> {
	const dates = await instancesService.executeQuery<{ date: unknown }[]>(instance,
		`SELECT DISTINCT DATE_FORMAT(DATA, '%Y-%m-%d') AS date FROM feriados
		 WHERE DATA IS NOT NULL${through ? " AND DATA <= ?" : ""} ORDER BY date`,
		through ? [through] : [], { timeoutMs: 3000 });
	if (!Array.isArray(dates)) throw new Error("CRM holiday calendar returned an invalid result");
	return dates.map(row => row.date).filter(isCivilDate);
}

// Explicit NAO closes registered dates. Missing/other values keep the existing scheduling behavior.
export const crmAllowsScheduleOn = `NOT (
	COALESCE((SELECT UPPER(TRIM(AGENDA_FERIADO)) FROM parametros ORDER BY CODIGO LIMIT 1), '') = 'NAO'
	AND EXISTS (SELECT 1 FROM feriados WHERE DATA = ?)
)`;

export async function isCrmScheduleAllowed(instance: string, day: string): Promise<boolean> {
	const rows = await instancesService.executeQuery<{ allowed: 0 | 1 | "0" | "1" }[]>(instance,
		`SELECT ${crmAllowsScheduleOn} AS allowed`, [day], { timeoutMs: 3000 });
	const allowed = rows?.[0]?.allowed;
	if (allowed === 0 || allowed === "0") return false;
	if (allowed === 1 || allowed === "1") return true;
	throw new Error("CRM holiday policy returned an invalid result");
}
