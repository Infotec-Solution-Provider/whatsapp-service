import { BadRequestError, NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import { messagesScopeFromSession } from "../utils/chat-scope";
import positiveResourceId from "../utils/positive-resource-id";
import { transferReasonMode } from "../parameters/transfer-reason";
import parametersService from "./parameters.service";
import database from "./prisma.service";
import { findChatActions, hasChatAction } from "./chat-actions-sql";
import instancesService from "./instances.service";
import { attendanceChatAudience } from "./wallet-membership";
import walletsService from "./wallets.service";

const actionTypes = ["OPENED", "ASSIGNED", "TRANSFERRED", "PRIORITY_CHANGED", "FINISHED"] as const;
type ActionType = typeof actionTypes[number];
type ActionSurface = "attendance" | "monitor";
type ActionSource = "notice" | "snapshot" | "transfer" | "action";
const sourceOrder: Record<ActionSource, number> = { snapshot: 0, notice: 1, transfer: 2, action: 3 };
const cursorVersion = 2;

interface ActionPosition {
	at: Date;
	stream: ActionSource;
	id: number;
}

interface EventDetails {
	type: ActionType;
	source: string;
	actorUserId?: number | null;
	actorName?: string | null;
	fromUserId?: number | null;
	toUserId?: number | null;
	fromSectorId?: number | null;
	toSectorId?: number | null;
	previousPriority?: string | null;
	priority?: string | null;
	reason?: string | null;
	result?: string | null;
	resultId?: number | null;
	legacyText?: string;
	sourceMessageId?: number;
}

type ActionRecord = ActionPosition & EventDetails;

function isActionType(value: unknown): value is ActionType {
	return actionTypes.some(type => type === value);
}

function isActionSource(value: unknown): value is ActionSource {
	return typeof value === "string" && Object.hasOwn(sourceOrder, value);
}

function positionRank(position: ActionPosition) {
	// A legacy closing snapshot comes after recorded events at the same instant.
	return position.stream === "snapshot" && position.id === 2 ? 4 : sourceOrder[position.stream];
}

function positionOrder(left: ActionPosition, right: ActionPosition) {
	return left.at.getTime() - right.at.getTime() ||
		positionRank(left) - positionRank(right) ||
		left.id - right.id;
}

function parseCursor(value: unknown, session: SessionData, chatId: number, type: ActionType | undefined, surface: ActionSurface) {
	if (value === undefined) return null;
	if (typeof value === "string" && /^[A-Za-z0-9_-]{1,512}$/.test(value)) {
		try {
			const [v, instance, chat, filter, route, timestamp, stream, id] =
				JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown[];
			if (v === cursorVersion && instance === session.instance && chat === chatId && filter === (type ?? null) &&
				route === surface && isActionSource(stream) && typeof timestamp === "string") {
				const at = new Date(timestamp);
				if (Number.isFinite(at.getTime()) && at.toISOString() === timestamp)
					return { at, stream, id: positiveResourceId(id) };
			}
		} catch { /* The requested cursor is invalid. */ }
	}
	throw new BadRequestError("Cursor do histórico inválido.");
}

function encodeCursor(record: ActionPosition, session: SessionData, chatId: number, type: ActionType | undefined, surface: ActionSurface) {
	const cursor = [cursorVersion, session.instance, chatId, type ?? null, surface, record.at.toISOString(), record.stream, record.id];
	return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function streamAfter(stream: "action" | "transfer", cursor: ActionPosition | null) {
	return cursor ? {
		at: cursor.at,
		inclusive: sourceOrder[stream] > positionRank(cursor),
		...(cursor.stream === stream ? { id: cursor.id } : {})
	} : null;
}

function transferAfter(cursor: ActionPosition | null) {
	const after = streamAfter("transfer", cursor);
	if (!after) return {};
	if (after.id !== undefined) return {
		OR: [{ transferredAt: { gt: after.at } }, { transferredAt: after.at, id: { gt: after.id } }]
	};
	return { transferredAt: after.inclusive ? { gte: after.at } : { gt: after.at } };
}

function positiveIds(records: (number | null | undefined)[]) {
	return [...new Set(records.filter((id): id is number => typeof id === "number" && id > 0))];
}

async function readCrmNames(instance: string, table: "operadores" | "resultados", ids: number[]) {
	if (!ids.length) return new Map<number, string>();
	try {
		const placeholders = ids.map(() => "?").join(", ");
		const rows = await instancesService.executeQuery<{ CODIGO: number; NOME: string }[]>(
			instance, `SELECT CODIGO, NOME FROM ${table} WHERE CODIGO IN (${placeholders})`, ids, { timeoutMs: 2500 }
		);
		return new Map(rows.filter(({ NOME }) => NOME?.trim()).map(row => [Number(row.CODIGO), row.NOME]));
	} catch {
		// The event remains visible if the CRM directory cannot resolve its names.
		return new Map<number, string>();
	}
}

export async function listChatActions(
	session: SessionData,
	input: { id: unknown; limit?: unknown; cursor?: unknown; type?: unknown },
	surface: ActionSurface
) {
	const chatId = positiveResourceId(input.id);
	const limit = input.limit === undefined ? 30 : positiveResourceId(input.limit);
	if (limit > 100) throw new BadRequestError("O limite do histórico deve ser de até 100 ações.");
	const type = input.type;
	if (type !== undefined && !isActionType(type)) throw new BadRequestError("Tipo de ação inválido.");
	const cursor = parseCursor(input.cursor, session, chatId, type, surface);

	const { instance, sectorId } = messagesScopeFromSession(session);
	const scope = { instance, chatId };
	const walletIds = surface === "attendance" ? (await walletsService.getUserWallets(session)).map(wallet => wallet.id) : [];
	const attendanceSector = sectorId == null ? {} : { OR: [{ sectorId }, { walletId: { not: null } }] };
	const visibility = surface === "attendance"
		? { AND: [attendanceChatAudience(session, walletIds), attendanceSector] }
		: sectorId == null ? {} : { sectorId };
	const chat = await database.wppChat.findFirst({
		where: { id: chatId, instance, ...visibility },
		select: { startedAt: true, isFinished: true, finishedAt: true, finishedBy: true, resultId: true }
	});
	if (!chat) throw new NotFoundError("Atendimento indisponível.");

	// Nunes limits the attendance view to the period after its most recent transfer notice.
	// The monitor already has its own authorized conversation scope and complete transcript.
	const notice = surface === "attendance" && instance === "nunes" ? await database.wppMessage.findFirst({
		where: { ...scope, from: "system", body: { startsWith: "Atendimento transferido" } },
		orderBy: [{ sentAt: "desc" }, { id: "desc" }],
		select: { id: true, sentAt: true, body: true }
	}) : null;
	const boundary = notice?.sentAt;
	const inPage = (record: ActionRecord) => (!type || type === record.type) &&
		(!boundary || record.at >= boundary) && (!cursor || positionOrder(record, cursor) > 0);
	const snapshots: ActionRecord[] = [];
	if (chat.startedAt)
		snapshots.push({ at: chat.startedAt, id: 1, stream: "snapshot", type: "OPENED", source: "legacy" });
	if (chat.isFinished && chat.finishedAt)
		snapshots.push({ at: chat.finishedAt, id: 2, stream: "snapshot", type: "FINISHED", source: "legacy",
			actorUserId: chat.finishedBy, resultId: chat.resultId });

	const [actions, transfers, visibleSnapshots, canonicalNotice] = await Promise.all([
		findChatActions({
			...scope,
			types: type ? [type] : actionTypes,
			...(boundary ? { boundary } : {}),
			after: streamAfter("action", cursor),
			take: limit + 1
		}),
		!type || type === "TRANSFERRED" ? database.wppChatTransferHistory.findMany({
			where: { ...scope, AND: [
				boundary ? { transferredAt: { gte: boundary } } : {}, transferAfter(cursor)
			] },
			orderBy: [{ transferredAt: "asc" }, { id: "asc" }], take: limit + 1
		}) : [],
		Promise.all(snapshots.filter(inPage).map(async record => {
			const structured = await hasChatAction(instance, chatId, record.type, record.at);
			return structured ? [] : [record];
		})),
		notice && (!type || type === "TRANSFERRED") ? database.wppChatTransferHistory.findFirst({
			where: { ...scope, transferredAt: notice.sentAt, source: { in: ["manual", "ai-agent"] } },
			select: { id: true }
		}) : null
	]);

	const records: ActionRecord[] = [
		...actions.flatMap(({ id, occurredAt, type: actionType, source, ...details }): ActionRecord[] =>
			isActionType(actionType) ? [{ ...details, id, at: occurredAt, stream: "action", type: actionType, source }] : []),
		...transfers.map(({ id, transferredAt, initiatedByUserId, fromUserId, toUserId, fromSectorId, toSectorId, source, reason }): ActionRecord => ({
			id, at: transferredAt, stream: "transfer", type: "TRANSFERRED", source, reason,
			actorUserId: initiatedByUserId, fromUserId, toUserId, fromSectorId, toSectorId
		})),
		...visibleSnapshots.flat()
	];
	if (notice && !canonicalNotice) records.push({
		id: notice.id, at: notice.sentAt, stream: "notice", type: "TRANSFERRED", source: "legacy",
		legacyText: notice.body, sourceMessageId: notice.id
	});

	const ordered = records.filter(inPage).sort(positionOrder);
	const page = ordered.slice(0, limit);
	const sectorIds = positiveIds(page.flatMap(action => [action.fromSectorId, action.toSectorId]));
	const hasTransferReason = page.some(action => action.type === "TRANSFERRED" && action.reason);
	const [operators, results, sectorRows, reasonSetting] = await Promise.all([
		readCrmNames(instance, "operadores", positiveIds(page.flatMap(action => [action.actorUserId, action.fromUserId, action.toUserId]))),
		readCrmNames(instance, "resultados", positiveIds(page.map(action => action.resultId))),
		sectorIds.length ? database.wppSector.findMany({
			where: { instance, id: { in: sectorIds } }, select: { id: true, name: true }
		}) : [],
		hasTransferReason ? parametersService.getTransferReason(instance) : null
	]);
	const sectors = new Map(sectorRows.map(sector => [sector.id, sector.name]));
	const name = (names: Map<number, string>, id?: number | null) => id == null ? null : names.get(id) ?? null;
	const operatorName = (id?: number | null) => id === -1 ? "Supervisão" : name(operators, id);

	return {
		events: page.map(action => ({
			id: `${action.stream}:${action.id}`,
			type: action.type,
			occurredAt: action.at.toISOString(),
			source: action.source,
			actorName: action.actorName ?? operatorName(action.actorUserId),
			fromUserName: operatorName(action.fromUserId),
			toUserName: operatorName(action.toUserId),
			fromSectorName: name(sectors, action.fromSectorId),
			toSectorName: name(sectors, action.toSectorId),
			previousPriority: action.previousPriority ?? null,
			priority: action.priority ?? null,
			reason: action.type === "TRANSFERRED" && transferReasonMode(reasonSetting) === "disabled" ? null : action.reason ?? null,
			result: action.result ?? name(results, action.resultId),
			legacyText: action.legacyText ?? null,
			sourceMessageId: action.sourceMessageId ?? null
		})),
		nextCursor: ordered.length > limit ? encodeCursor(page[limit - 1]!, session, chatId, type, surface) : null
	};
}
