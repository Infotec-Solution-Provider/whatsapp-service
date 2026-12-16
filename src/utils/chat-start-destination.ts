import { BadRequestError } from "@rgranatodutra/http-errors";
import positiveResourceId from "./positive-resource-id";

export function parseChatStartDestination(value: unknown) {
	if (value === undefined) return undefined;
	if (value && typeof value === "object" && !Array.isArray(value)) {
		const { type, walletId, ...extra } = value as Record<string, unknown>;
		if (!Object.keys(extra).length) {
			if (type === "wallet") return { type, walletId: positiveResourceId(walletId) } as const;
			if ((type === "self" || type === "supervision") && walletId === undefined) return { type } as const;
		}
	}
	throw new BadRequestError("Destino de atendimento inválido.");
}
