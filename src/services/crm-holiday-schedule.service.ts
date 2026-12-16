import instancesService from "./instances.service";
import { crmAllowsScheduleOn, isCrmScheduleAllowed } from "./crm-holiday-calendar.service";

type HolidayScheduleErrorCode =
	| "SCHEDULE_HOLIDAY_BLOCKED"
	| "SCHEDULE_HOLIDAY_CHECK_UNAVAILABLE"
	| "CHAT_FINISHED_SCHEDULE_HOLIDAY_BLOCKED"
	| "CHAT_FINISHED_SCHEDULE_UNCONFIRMED";

const errors: Record<HolidayScheduleErrorCode, { status: number; message: string }> = {
	SCHEDULE_HOLIDAY_BLOCKED: {
		status: 409, message: "A data escolhida é um feriado e a empresa não permite agendar retornos neste dia."
	},
	SCHEDULE_HOLIDAY_CHECK_UNAVAILABLE: {
		status: 503, message: "Não foi possível conferir o calendário do CRM. O atendimento segue aberto."
	},
	CHAT_FINISHED_SCHEDULE_HOLIDAY_BLOCKED: {
		status: 409, message: "O atendimento foi finalizado. O retorno não foi agendado porque a data está bloqueada pelo calendário do CRM."
	},
	CHAT_FINISHED_SCHEDULE_UNCONFIRMED: {
		status: 503, message: "O atendimento foi finalizado. Confira a agenda do CRM para confirmar se o retorno foi registrado."
	}
};

export class HolidayScheduleError extends Error {
	readonly statusCode: number;
	readonly chatFinished: boolean;

	constructor(readonly code: HolidayScheduleErrorCode) {
		super(errors[code].message);
		this.statusCode = errors[code].status;
		this.chatFinished = code.startsWith("CHAT_FINISHED_");
	}
}

const crmLocalDateTime = new Intl.DateTimeFormat("sv-SE", {
	timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
	hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
});

export function formatCrmScheduleDate(value: Date): string {
	return crmLocalDateTime.format(value);
}

export async function writeCrmScheduleWithHolidayGuard(
	instance: string, statementPrefix: string, parameters: unknown[], scheduleDate: string
): Promise<void> {
	const day = scheduleDate.slice(0, 10);
	try {
		const result = await instancesService.executeQueryOnce<{ affectedRows: number }>(instance,
			`${statementPrefix} ${crmAllowsScheduleOn}`, [...parameters, day]);
		if (result?.affectedRows === 1) return;
		if (result?.affectedRows === 0 && !await isCrmScheduleAllowed(instance, day)) {
			throw new HolidayScheduleError("CHAT_FINISHED_SCHEDULE_HOLIDAY_BLOCKED");
		}
	} catch (error) {
		if (error instanceof HolidayScheduleError) throw error;
	}
	throw new HolidayScheduleError("CHAT_FINISHED_SCHEDULE_UNCONFIRMED");
}
