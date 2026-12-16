import { Logger } from "@in.pulse-crm/utils";
import { NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import positiveResourceId from "../utils/positive-resource-id";
import type { MonitorQuery } from "./monitor/monitor-query";
import {
	monitorUserCursor, monitorUserKinds, parseMonitorUserCursor, parseMonitorUserLimit, parseMonitorUserRange,
	type MonitorUserActivityInput, type MonitorUserCoverage, type MonitorUserEventPosition, type UsersMonitorScope
} from "./monitor/monitor-users-contract";
import { monitorUserEventQuery, monitorUserLoadQuery } from "./monitor/monitor-users-query";
import instancesService from "./instances.service";
import parametersService from "./parameters.service";
import database from "./prisma.service";

type LoadRow = { user_id: number; opened: bigint | number; waiting: bigint | number; oldest: number | string | null };
type CountsRow = { user_id: number; event_count: bigint | number; latest: Date | string };
type EventRow = { id: number; user_id: number; occurred_at: Date | string; chat_id: number | null };

function read<T>(query: MonitorQuery) {
	return database.$queryRawUnsafe<T[]>(query.sql, ...query.params);
}

async function observation<T>(source: string, instance: string, readData: () => Promise<T>, availability: MonitorUserCoverage) {
	try {
		return { status: availability, value: await readData() } as const;
	} catch (cause) {
		Logger.error(`[MonitorUsers] ${source} unavailable for ${instance}`, cause as Error);
		return { status: "unavailable", value: null } as const;
	}
}

async function readLoad(session: SessionData, scope: UsersMonitorScope, asOf: Date, native: boolean) {
	try {
		const parameters = await parametersService.getSessionParams(session);
		const local = !native && parameters["monitor:use_local_search"] === "true";
		return await observation("load", scope.instance, () => {
			const query = monitorUserLoadQuery({ ...scope, userIds: scope.users.map(user => user.id) }, local, asOf);
			if (local) return instancesService.executeQuery<LoadRow[]>(scope.instance, query.sql, query.params, { timeoutMs: 4000 });
			return read<LoadRow>(query);
		}, local ? "partial" : "complete");
	} catch (cause) {
		Logger.error(`[MonitorUsers] load configuration unavailable for ${scope.instance}`, cause as Error);
		return { status: "unavailable", value: null } as const;
	}
}

function utcInstant(value: Date | string) {
	return (value instanceof Date ? value : new Date(value)).toISOString();
}

export async function getMonitorUsersOverview(session: SessionData, scope: UsersMonitorScope, input: MonitorUserActivityInput) {
	const range = input.from === undefined && input.to === undefined ? null : parseMonitorUserRange(input);
	const asOf = new Date();
	const native = tenantSqlEnabled();
	const userIds = scope.users.map(user => user.id);
	const [load, ...totals] = await Promise.all([
		userIds.length ? readLoad(session, scope, asOf, native) : { status: "complete" as const, value: [] as LoadRow[] },
		...monitorUserKinds.map(kind => range && userIds.length
			? observation(kind, scope.instance,
				() => read<CountsRow>(monitorUserEventQuery(kind, { ...scope, userIds }, range, native)), "partial")
			: { status: "partial" as const, value: range ? [] as CountsRow[] : null })
	]);
	const loadByUser = new Map(load.value?.map(row => [Number(row.user_id), row]));
	const [sent, finished, transferred] = totals;
	const activity = [sent!, finished!, transferred!].map(entry => ({
		available: entry.value !== null,
		users: new Map(entry.value?.map(row => [Number(row.user_id), row]))
	}));
	const operators = scope.users.map(user => {
		const workload = loadByUser.get(user.id);
		const oldest = workload?.oldest == null ? null : Number(workload.oldest);
		const lastActions = activity.flatMap(source => {
			const last = source.users.get(user.id)?.latest;
			return last == null ? [] : [utcInstant(last)];
		}).sort();
		const counts = activity.map(source => source.available ? Number(source.users.get(user.id)?.event_count ?? 0) : null);
		return {
			userId: user.id, name: user.name, sectorId: user.sectorId, sectorName: user.sectorName,
			openChats: load.value ? Number(workload?.opened ?? 0) : null,
			waitingChats: load.value ? Number(workload?.waiting ?? 0) : null,
			longestWaitSeconds: oldest !== null && oldest > 0 && Number.isFinite(oldest)
				? Math.max(0, Math.floor((asOf.getTime() - oldest) / 1000)) : null,
			sentMessages: counts[0]!, finishedChats: counts[1]!, manualTransfers: counts[2]!,
			lastActionAt: lastActions.at(-1) ?? null
		};
	});
	return {
		asOf: asOf.toISOString(),
		coverage: { load: load.status, displayedActivity: range ? {
			sentMessages: sent!.status, finishedChats: finished!.status, manualTransfers: transferred!.status
		} : null },
		operators
	};
}

function positionOrder(left: MonitorUserEventPosition, right: MonitorUserEventPosition) {
	return right.at.getTime() - left.at.getTime() ||
		monitorUserKinds.indexOf(right.kind) - monitorUserKinds.indexOf(left.kind) ||
		right.id - left.id;
}

export async function getMonitorUsersActivity(scope: UsersMonitorScope, input: MonitorUserActivityInput) {
	const range = parseMonitorUserRange(input);
	const asOf = new Date();
	const native = tenantSqlEnabled();
	const limit = parseMonitorUserLimit(input.limit);
	const userId = input.userId === undefined ? null : positiveResourceId(input.userId);
	const userIds = scope.users.filter(user => userId === null || user.id === userId).map(user => user.id);
	if (userId !== null && !userIds.length) throw new NotFoundError("Funcionário indisponível na monitoria.");
	const cursor = parseMonitorUserCursor(input.cursor, scope, range, userId);
	const streams = await Promise.all(monitorUserKinds.map(async (kind) => {
		const stream = userIds.length ? await observation(kind, scope.instance,
			() => read<EventRow>(monitorUserEventQuery(kind, { ...scope, userIds }, range, native, { limit, cursor })), "partial")
			: { status: "partial" as const, value: [] as EventRow[] };
		return {
			status: stream.status,
			events: stream.value?.map(row => ({
				kind, id: Number(row.id), at: new Date(utcInstant(row.occurred_at)),
				userId: Number(row.user_id), chatId: row.chat_id === null ? null : Number(row.chat_id)
			})) ?? []
		};
	}));
	const events = streams.flatMap(stream => stream.events).sort(positionOrder);
	const page = events.slice(0, limit);
	return {
		asOf: asOf.toISOString(),
		coverage: {
			sentMessages: streams[0]!.status, finishedChats: streams[1]!.status, manualTransfers: streams[2]!.status
		},
		items: page.map(event => ({
			id: `${event.kind}:${event.id}`, userId: event.userId,
			occurredAt: event.at.toISOString(), kind: event.kind, chatId: event.chatId
		})),
		nextCursor: events.length > limit ? monitorUserCursor(page[limit - 1]!, scope, range, userId) : null
	};
}
