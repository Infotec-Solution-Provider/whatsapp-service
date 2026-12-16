import { BadRequestError } from "@rgranatodutra/http-errors";

export const TRANSFER_REASON_KEY = "whatsapp_transfer_reason";
export const TRANSFER_REASON_MODES = ["disabled", "optional", "required"] as const;
export type TransferReasonMode = (typeof TRANSFER_REASON_MODES)[number];

export function transferReasonMode(value: unknown): TransferReasonMode {
	return value === "optional" || value === "required" ? value : "disabled";
}

export function validateTransferReason(mode: TransferReasonMode, value: unknown): string | null {
	if (mode === "disabled") return null;
	if (value != null && typeof value !== "string") throw new BadRequestError("Informe um motivo válido.");
	const reason = typeof value === "string" ? value.trim() : "";
	if (reason.length > 255) throw new BadRequestError("O motivo da transferência deve ter até 255 caracteres.");
	if (mode === "required" && !reason) throw new BadRequestError("Informe o motivo da transferência.");
	return reason || null;
}
