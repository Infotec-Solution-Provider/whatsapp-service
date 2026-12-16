import { validateTransferReason } from "../parameters/transfer-reason";
import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { BadRequestError, ConflictError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import positiveResourceId from "../utils/positive-resource-id";
import parseScheduleEdit from "./schedule-edit.contract";

export type AssistantAction =
	| { type: "START_WHATSAPP_CHAT"; input: { contactId: number } }
	| { type: "TRANSFER_WHATSAPP_CHAT"; input: { chatId: number; reason?: string } & ({ toUserId: number } | { toSectorId: number }) }
	| { type: "FINISH_WHATSAPP_CHAT"; input: { chatId: number; resultId: number; scheduleDate?: string } }
	| { type: "CREATE_WHATSAPP_SCHEDULE"; input: { contactId: number; sectorId: number; scheduledFor: number; date: string; chatId?: number } }
	| { type: "UPDATE_WHATSAPP_SCHEDULE"; input: { scheduleId: number; scheduleDate: string } }
	| { type: "CANCEL_WHATSAPP_SCHEDULE"; input: { scheduleId: number } }
	| { type: "SEND_WHATSAPP_TEXT"; input: { chatId: number; text: string } }
	| { type: "SEND_INTERNAL_NOTICE"; input: { chatId: number; text: string } };

export type AssistantPreview = {
	title: string;
	details: { label: string; value: string }[];
	target?: { kind: string; id: number };
};

export function fields(value: unknown, allowed: readonly string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some(key => !allowed.includes(key))) {
		throw new BadRequestError("Campos da ação inválidos.");
	}
	return value as Record<string, unknown>;
}

function date(value: unknown) {
	return parseScheduleEdit({ scheduleDate: value }).scheduleDate!.toISOString();
}

export function parseAssistantAction(type: unknown, raw: unknown): AssistantAction {
	switch (type) {
		case "START_WHATSAPP_CHAT": {
			const input = fields(raw, ["contactId"]);
			return { type, input: { contactId: positiveResourceId(input["contactId"]) } };
		}
		case "TRANSFER_WHATSAPP_CHAT": {
			const input = fields(raw, ["chatId", "toUserId", "toSectorId", "reason"]);
			const chatId = positiveResourceId(input["chatId"]);
			if (Object.hasOwn(input, "toUserId") === Object.hasOwn(input, "toSectorId")) {
				throw new BadRequestError("Informe um único operador ou setor de destino.");
			}
			const reason = validateTransferReason("optional", input["reason"]);
			const destination = Object.hasOwn(input, "toUserId")
				? { toUserId: positiveResourceId(input["toUserId"]) }
				: { toSectorId: positiveResourceId(input["toSectorId"]) };
			return { type, input: { chatId, ...destination, ...(reason ? { reason } : {}) } };
		}
		case "FINISH_WHATSAPP_CHAT": {
			const input = fields(raw, ["chatId", "resultId", "scheduleDate"]);
			return { type, input: { chatId: positiveResourceId(input["chatId"]), resultId: positiveResourceId(input["resultId"]),
				...(Object.hasOwn(input, "scheduleDate") ? { scheduleDate: date(input["scheduleDate"]) } : {}) } };
		}
		case "CREATE_WHATSAPP_SCHEDULE": {
			const input = fields(raw, ["contactId", "sectorId", "scheduledFor", "date", "chatId"]);
			return { type, input: { contactId: positiveResourceId(input["contactId"]), sectorId: positiveResourceId(input["sectorId"]),
				scheduledFor: positiveResourceId(input["scheduledFor"]), date: date(input["date"]),
				...(Object.hasOwn(input, "chatId") ? { chatId: positiveResourceId(input["chatId"]) } : {}) } };
		}
		case "UPDATE_WHATSAPP_SCHEDULE": {
			const input = fields(raw, ["scheduleId", "scheduleDate"]);
			return { type, input: { scheduleId: positiveResourceId(input["scheduleId"]), scheduleDate: date(input["scheduleDate"]) } };
		}
		case "CANCEL_WHATSAPP_SCHEDULE": {
			const input = fields(raw, ["scheduleId"]);
			return { type, input: { scheduleId: positiveResourceId(input["scheduleId"]) } };
		}
		case "SEND_WHATSAPP_TEXT":
		case "SEND_INTERNAL_NOTICE": {
			const input = fields(raw, ["chatId", "text"]);
			const rawText = input["text"];
			const max = type === "SEND_WHATSAPP_TEXT" ? 4000 : 2000;
			if (typeof rawText !== "string" || !rawText.trim() || rawText.length > max || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(rawText)) {
				throw new BadRequestError(`Informe um texto de até ${max} caracteres.`);
			}
			return { type, input: { chatId: positiveResourceId(input["chatId"]), text: rawText.trim() } };
		}
		default: throw new BadRequestError("Tipo de ação inválido.");
	}
}

export function assistantOperationId(value: unknown) {
	if (typeof value !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
		throw new BadRequestError("Identificador de operação inválido.");
	}
	return value.toLowerCase();
}

export const assistantHash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function signature(identity: unknown, scope: unknown, envelope: string) {
	const key = process.env["SUPERVISOR_ASSISTANT_REVISION_KEY"];
	if (!key || Buffer.byteLength(key) < 32) throw new Error("SUPERVISOR_ASSISTANT_REVISION_UNAVAILABLE");
	return createHmac("sha256", key).update(JSON.stringify(["v1", identity, scope, envelope])).digest("hex");
}

export function assistantRevision(session: SessionData, action: AssistantAction, scope: unknown, provided?: string, now = Date.now()) {
	const identity = [session.instance, session.userId, session.role, session.sectorId, action];
	if (provided === undefined) {
		const envelope = `${now + 15 * 60_000}.${randomUUID()}`;
		return `${envelope}.${signature(identity, scope, envelope)}`;
	}
	const match = /^(\d{13})\.([0-9a-f-]{36})\.([0-9a-f]{64})$/.exec(provided);
	if (match && Number(match[1]) > now) {
		const expected = signature(identity, scope, `${match[1]}.${match[2]}`);
		if (timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(match[3]!, "hex"))) return provided;
	}
	throw new ConflictError("A prévia expirou ou o alvo mudou. Revise a ação antes de confirmar.");
}
