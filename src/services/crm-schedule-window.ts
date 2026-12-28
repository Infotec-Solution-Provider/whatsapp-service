import { createHmac, randomUUID } from "node:crypto";
import { BadRequestError, ConflictError } from "@rgranatodutra/http-errors";

export function crmWindowEnabled(instance: string) {
	return process.env["ADMIN_ENVIRONMENT"] === "homolog" &&
		(instance === "infotec" || instance === "suprimaxxi") &&
		(process.env["SCHEDULE_WINDOW_ENABLED_INSTANCES"] ?? "").split(",").some(name => name.trim() === instance);
}

export class ClosedChatScheduleError extends ConflictError {
	readonly code = "CHAT_FINISHED_SCHEDULE_UNCONFIRMED";
	constructor() {
		super("A conversa foi finalizada, mas a agenda mudou ou a gravação não foi confirmada. Confira a Monitoria.");
	}
}

export interface ScheduleTarget {
	customerId: number;
	operatorId: number;
	scheduleId: number;
	scheduledAt: string;
	expectedCompleted: boolean;
	expectedOperatorId: number | null;
	expectedScheduledAt: string | null;
}

const civilClock = new Intl.DateTimeFormat("sv-SE", {
	timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit",
	hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
});

// Never resend an uncertain write. The chat and the tenant CRM have separate commits.
export async function postCrmTransaction(instance: string, payload: Record<string, unknown>) {
	const key = process.env["TENANT_TRANSACTION_SECRET"];
	if (!key || Buffer.byteLength(key) < 32) throw new Error("Agenda indisponível.");
	const path = `/api/instances/${encodeURIComponent(instance)}/transactions`;
	const body = JSON.stringify(payload);
	const timestamp = String(Date.now()), nonce = randomUUID();
	const signature = createHmac("sha256", key).update([timestamp, nonce, path, body].join("\n")).digest("hex");
	const origin = (process.env["INSTANCES_API_URL"] || "http://localhost:8000").replace(/\/$/, "");
	return fetch(origin + path, {
		method: "POST", body, redirect: "error", signal: AbortSignal.timeout(15000),
		headers: {
			"content-type": "application/json", "x-tenant-timestamp": timestamp,
			"x-tenant-nonce": nonce, "x-tenant-signature": signature
		}
	});
}

async function command(instance: string, payload: Record<string, unknown>) {
	if (!crmWindowEnabled(instance)) throw new Error("Agenda indisponível.");
	const response = await postCrmTransaction(instance, payload);
	if (!response.ok) throw new Error("Não foi possível validar o horário da agenda.");
	const result = await response.json() as { data?: { enabled?: boolean; allowed?: boolean; scheduleId?: number } };
	return result?.data;
}

type LastAppointment = { CODIGO: number; CONCLUIDO: string; OPERADOR: number | null; originalDate?: string | null };

export function crmScheduleTarget(
	customerId: number, operatorId: number, date: Date | null, last: LastAppointment
): ScheduleTarget {
	if (!date || !Number.isFinite(date.getTime())) throw new BadRequestError("Informe uma data válida para agendar o retorno.");
	const scheduledAt = civilClock.format(date).replace(" ", "T");
	const expectedCompleted = last.CONCLUIDO === "SIM";
	const expectedScheduledAt = last.originalDate?.replace(" ", "T") ?? null;
	if (last.originalDate === undefined || (expectedScheduledAt !== null &&
		!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(expectedScheduledAt)))
		throw new ConflictError("Não foi possível conferir a data original na agenda.");
	return { customerId, operatorId, scheduledAt, expectedCompleted, scheduleId: last.CODIGO,
		expectedOperatorId: last.OPERADOR ?? null, expectedScheduledAt };
}

export async function prepareCrmWindow(
	instance: string, customerId: number, operatorId: number, date: Date | null, last: LastAppointment
): Promise<ScheduleTarget> {
	const target = crmScheduleTarget(customerId, operatorId, date, last);
	const { scheduledAt, expectedCompleted } = target;
	const data = await command(instance, {
		operation: "crm.schedule.window", actorId: operatorId, customerId, operatorId, scheduledAt,
		...(!expectedCompleted && Number(last.OPERADOR) === operatorId ? { scheduleId: last.CODIGO } : {})
	}).catch(() => { throw new ConflictError("Não foi possível consultar a agenda. Tente novamente."); });
	if (data?.enabled !== true || data.allowed !== true)
		throw new ConflictError("O horário não está disponível. Consulte a agenda antes de finalizar.");
	return target;
}

export async function writeCrmWindow(instance: string, target: ScheduleTarget) {
	const data = await command(instance, { operation: "crm.schedule.whatsapp", ...target }).catch(() => null);
	if (!data?.scheduleId || !Number.isSafeInteger(data.scheduleId) || data.scheduleId < 1)
		throw new ConflictError("A conversa foi finalizada. Confira o agendamento na Monitoria antes de tentar novamente.");
}
