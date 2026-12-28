import { BadRequestError } from "@rgranatodutra/http-errors";
import { ClosedChatScheduleError, postCrmTransaction, type ScheduleTarget } from "./crm-schedule-window";

export interface RepurchaseConfirmation {
	confirmed: true;
	reason?: string;
}

export function parseRepurchaseConfirmation(input: unknown): RepurchaseConfirmation | undefined {
	if (input === undefined) return;
	if (input && typeof input === "object" && !Array.isArray(input)) {
		const { confirmed, reason, ...extra } = input as Record<string, unknown>;
		if (confirmed === true && Object.keys(extra).length === 0 &&
			(reason === undefined || (typeof reason === "string" && reason.length <= 500))) {
			return { confirmed, ...(reason?.trim() ? { reason: reason.trim() } : {}) };
		}
	}
	throw new BadRequestError("Confirmação de recompra inválida. Use um motivo de até 500 caracteres.");
}

export function crmRepurchaseEnabled(instance: string) {
	return process.env["ADMIN_ENVIRONMENT"] === "homolog" && (instance === "infotec" || instance === "suprimaxxi");
}

export interface ChatRepurchase {
	actorId: number;
	chatId: number;
	target: ScheduleTarget;
	automatic?: boolean;
	repurchase?: RepurchaseConfirmation;
}

export class RepurchaseError extends Error {
	constructor(readonly code: string, message: string, readonly statusCode = 409) {
		super(message);
	}
}

function refused(code: string | undefined, input: ChatRepurchase): RepurchaseError {
	const [day, time] = input.target.scheduledAt.split("T");
	const at = day!.split("-").reverse().join("/") + " às " + time!.slice(0, 5);
	const warning = `O retorno ${input.automatic ? "automático " : ""}do CRM em ${at} ultrapassa o período de recompra do cliente.`;
	switch (code) {
		case "TENANT_SCHEDULE_WINDOW_BLOCKED":
			return new RepurchaseError(code, "O horário não está disponível. Consulte a agenda antes de finalizar.");
		case "TENANT_SCHEDULE_HOLIDAY_BLOCKED":
			return new RepurchaseError(code, "Não é permitido agendar em feriados. Escolha outra data antes de finalizar.");
		case "TENANT_REPURCHASE_CONFLICT":
			return new RepurchaseError(code, "A agenda mudou. Confira o retorno antes de finalizar a conversa.");
		case "TENANT_REPURCHASE_BLOCKED":
			return new RepurchaseError(code, `[RECOMPRA_BLOQUEAR] ${warning} ${input.automatic
				? "Escolha outro resultado compatível com o atendimento."
				: "Escolha uma data válida ou outro resultado compatível com o atendimento."}`);
		case "TENANT_REPURCHASE_CONFIRM":
			return new RepurchaseError(code, `[RECOMPRA_CONFIRMAR] ${warning} Confirme para autorizar o agendamento e finalizar a conversa.`);
		case "TENANT_REPURCHASE_REQUEST":
			return new RepurchaseError(code, `[RECOMPRA_SOLICITAR] ${warning} Ao solicitar, a conversa será finalizada e o retorno aguardará aprovação.`);
		case "TENANT_REPURCHASE_PENDING":
			return new RepurchaseError(code, "[RECOMPRA_BLOQUEAR] Já existe uma solicitação para este agendamento. Confira as solicitações de recompra.");
		case "TENANT_REPURCHASE_EXPIRED":
			return new RepurchaseError(code, "[RECOMPRA_BLOQUEAR] O horário do retorno já passou. Escolha um horário futuro.");
		default:
			return new RepurchaseError("CRM_SCHEDULE_CHECK_UNAVAILABLE", "Não foi possível validar o retorno no CRM. A conversa continua aberta.", 503);
	}
}

type Receipt = { enabled: boolean; pending: boolean; scheduleId?: number; requestId?: number };

// Preview must succeed before the chat closes. Recheck and write only after the chat commit.
export async function reviewChatReturn(instance: string, action: "chatPreview" | "chatWrite", input: ChatRepurchase) {
	try {
		const response = await postCrmTransaction(instance, { operation: "crm.repurchase", action, ...input });
		const result = await response.json() as { code?: string; data?: Receipt };
		if (!response.ok) throw refused(result?.code, input);
		const receipt = result?.data;
		if (typeof receipt?.enabled !== "boolean") throw refused(undefined, input);
		if (!receipt.enabled && action === "chatPreview") return { enabled: false, pending: false };
		if (typeof receipt.pending !== "boolean") throw refused(undefined, input);
		if (action === "chatWrite") {
			const id = receipt.pending ? receipt.requestId : receipt.scheduleId;
			if (!receipt.enabled || !id || !Number.isSafeInteger(id) || id <= 0) throw new ClosedChatScheduleError();
		}
		return receipt;
	} catch (error) {
		if (action === "chatWrite") throw new ClosedChatScheduleError();
		throw error instanceof RepurchaseError ? error : refused(undefined, input);
	}
}
