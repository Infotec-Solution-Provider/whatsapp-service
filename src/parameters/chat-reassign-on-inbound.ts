export const CHAT_REASSIGN_ON_INBOUND = "chat_reassign_on_inbound";

export type ChatReassignOnInboundDestination =
	| { type: "supervision" }
	| { type: "wallet"; walletId: number }
	| { type: "user"; userId: number };

export type ChatReassignOnInboundPolicy = ChatReassignOnInboundDestination & { effectiveFrom: Date };

function jsonObject(value: unknown): Record<string, unknown> | null {
	if (typeof value !== "string" || value.length > 1000) return null;
	try {
		const parsed: unknown = JSON.parse(value);
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? parsed as Record<string, unknown> : null;
	} catch {
		return null;
	}
}

function validId(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function readDestination(value: Record<string, unknown>): ChatReassignOnInboundDestination | null {
	const { type, walletId, userId } = value;
	const length = Object.keys(value).length;
	if (type === "supervision" && length === 1) return { type };
	if (type === "wallet" && validId(walletId) && length === 2) return { type, walletId };
	if (type === "user" && validId(userId) && length === 2) return { type, userId };
	return null;
}

export function parseChatReassignOnInboundDestination(value: unknown): ChatReassignOnInboundDestination | null {
	const parsed = jsonObject(value);
	return parsed ? readDestination(parsed) : null;
}

export function parseChatReassignOnInbound(value: string | null | undefined): ChatReassignOnInboundPolicy | null {
	const parsed = jsonObject(value);
	if (!parsed) return null;
	const { effectiveFrom, ...otherFields } = parsed;
	if (typeof effectiveFrom !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(effectiveFrom)) return null;
	const date = new Date(effectiveFrom);
	if (!Number.isFinite(date.getTime()) || date.toISOString() !== effectiveFrom) return null;
	const destination = readDestination(otherFields);
	return destination ? { ...destination, effectiveFrom: date } : null;
}

export function serializeChatReassignOnInbound(
	destination: ChatReassignOnInboundDestination, previous: string | null, now = new Date()
): string {
	const existing = parseChatReassignOnInbound(previous);
	if (existing) {
		const { effectiveFrom, ...existingDestination } = existing;
		if (JSON.stringify(existingDestination) === JSON.stringify(destination))
			return JSON.stringify({ ...destination, effectiveFrom });
	}
	return JSON.stringify({ ...destination, effectiveFrom: now });
}
