import { BadRequestError } from "@rgranatodutra/http-errors";
import { startChatCardModels, type StartChatCardModel } from "../start-chat-cards.models";

export interface CardQuery {
	ids: number[];
	model: StartChatCardModel;
	monitor: boolean;
}

export function parseCardQuery(input: Record<string, unknown>): CardQuery {
	const { ids, model, monitor } = input;
	const invalid = () => new BadRequestError("Informe até 10 contatos válidos e um modelo de cartão.");
	if (Object.keys(input).some(key => !["ids", "model", "monitor"].includes(key)) ||
		typeof ids !== "string" || ids.length > 109 || !/^[1-9]\d{0,9}(,[1-9]\d{0,9}){0,9}$/.test(ids) ||
		(monitor !== undefined && monitor !== "true" && monitor !== "false")) throw invalid();
	const selected = startChatCardModels.find(value => value === model);
	const contactIds = ids.split(",").map(Number);
	if (!selected || contactIds.some(id => id > 2147483647) || new Set(contactIds).size !== contactIds.length) throw invalid();
	return { ids: contactIds, model: selected, monitor: monitor === "true" };
}

export interface CardSchedule {
	channel: "WHATSAPP" | "TELEFONIA";
	at: string;
	operator: string | null;
}

type Access = "ok" | "restricted" | "unavailable";
export interface StartChatCardSummary {
	contactId: number;
	customerId: number | null;
	status: Access | "unlinked";
	owner: string | null;
	agenda: Access | "unlinked";
	next: CardSchedule | null;
	whatsapp: CardSchedule | null;
	telephony: CardSchedule | null;
	city?: string;
	unit?: string;
	role?: string;
	note?: string;
	sector?: string;
	wallet?: string;
	lastEvent?: { at: string; label: string; operator: string | null };
	purchases?: { lastAt: string | null; lastAmount: number | null; count: number; average: number | null };
	message?: { at: string; text: string };
	commercial?: Access;
	messageAccess?: Access;
}
