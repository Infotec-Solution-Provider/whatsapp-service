import { BadRequestError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../../sdk-local";
import { messagesScopeFromSession } from "../../utils/chat-scope";
import positiveResourceId from "../../utils/positive-resource-id";

export const monitorUserKinds = ["message_sent", "chat_finished", "chat_transferred"] as const;
export type MonitorUserKind = typeof monitorUserKinds[number];
export type MonitorUserCoverage = "complete" | "partial" | "unavailable";

export interface MonitorUser {
	id: number;
	name: string;
	sectorId: number | null;
	sectorName: string | null;
}

export interface UsersMonitorScope {
	instance: string;
	sectorId: number | null;
	users: MonitorUser[];
}

export interface MonitorUserRange {
	from: Date;
	to: Date;
}
export interface MonitorUserEventPosition {
	at: Date;
	kind: MonitorUserKind;
	id: number;
}
export interface MonitorUserActivityInput {
	from?: unknown;
	to?: unknown;
	cursor?: unknown;
	limit?: unknown;
	userId?: unknown;
}

const MAX_INTERVAL = 31 * 24 * 60 * 60 * 1000;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const validId = (value: unknown): value is number =>
	typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;

export function parseUsersMonitorScope(value: unknown, session: SessionData): UsersMonitorScope | null {
	if (!isRecord(value) || (value["scope"] !== "tenant" && value["scope"] !== "sector") || !Array.isArray(value["users"])) return null;
	const currentSector = value["sectorId"];
	const legacySector = messagesScopeFromSession(session).sectorId ?? null;
	if (legacySector !== null && (!validId(legacySector) || value["scope"] !== "sector" || currentSector !== legacySector)) return null;
	if (value["scope"] === "sector" ? !validId(currentSector) : currentSector !== null) return null;
	const sectorId = currentSector as number | null;
	const users = new Map<number, MonitorUser>();
	for (const user of value["users"] as unknown[]) {
		if (!isRecord(user)) return null;
		const { id, name, sectorId: operatorSector, sectorName } = user;
		if (!validId(id) || users.has(id) || typeof name !== "string" ||
			(operatorSector !== null && !validId(operatorSector)) ||
			(sectorName !== null && typeof sectorName !== "string") ||
			(sectorId !== null && sectorId !== operatorSector)) return null;
		users.set(id, { id, name, sectorId: operatorSector, sectorName });
	}
	return { instance: session.instance, sectorId, users: [...users.values()] };
}

function parseInstant(input: unknown): Date {
	if (typeof input === "string" && ISO_INSTANT.test(input)) {
		const date = new Date(input);
		const calendar = input.slice(0, 10);
		const day = new Date(calendar);
		if (Number.isFinite(date.getTime()) && Number.isFinite(day.getTime()) && day.toISOString().slice(0, 10) === calendar) return date;
	}
	throw new BadRequestError("Informe datas ISO com fuso para o período da monitoria.");
}

export function parseMonitorUserRange(input: MonitorUserActivityInput): MonitorUserRange {
	const from = parseInstant(input.from);
	const to = parseInstant(input.to);
	const interval = to.getTime() - from.getTime();
	if (interval <= 0 || interval > MAX_INTERVAL) throw new BadRequestError("O período deve ter até 31 dias.");
	return { from, to };
}

export function parseMonitorUserLimit(value: unknown): number {
	const limit = value === undefined ? 30 : positiveResourceId(value);
	if (limit > 100) throw new BadRequestError("O limite de atividade deve ser de até 100 ações.");
	return limit;
}

export function isMonitorUserKind(value: unknown): value is MonitorUserKind {
	return monitorUserKinds.some(kind => kind === value);
}

function cursorContext(scope: UsersMonitorScope, range: MonitorUserRange, userId: number | null): string {
	return JSON.stringify([scope.instance, scope.sectorId, userId, range.from.toISOString(), range.to.toISOString()]);
}

export function parseMonitorUserCursor(
	input: unknown, scope: UsersMonitorScope, range: MonitorUserRange, userId: number | null
): MonitorUserEventPosition | null {
	if (input === undefined) return null;
	if (typeof input === "string" && /^[A-Za-z\d_-]{1,600}$/.test(input)) {
		try {
			const [version, context, occurredAt, kind, id] = JSON.parse(Buffer.from(input, "base64url").toString("utf8")) as unknown[];
			const at = parseInstant(occurredAt);
			if (version === 1 && context === cursorContext(scope, range, userId) && at >= range.from && at < range.to &&
				isMonitorUserKind(kind) && validId(id)) return { at, kind, id };
		} catch { /* Invalid opaque cursor. The query always derives scope from the current session. */ }
	}
	throw new BadRequestError("Cursor de atividade inválido.");
}

export function monitorUserCursor(
	position: MonitorUserEventPosition, scope: UsersMonitorScope, range: MonitorUserRange, userId: number | null
) {
	return Buffer.from(JSON.stringify([1, cursorContext(scope, range, userId), position.at.toISOString(), position.kind, position.id]))
		.toString("base64url");
}
