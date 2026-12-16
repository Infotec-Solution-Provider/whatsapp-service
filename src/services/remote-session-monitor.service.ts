import { randomUUID } from "node:crypto";
import { Logger, sanitizeErrorMessage } from "@in.pulse-crm/utils";
import { SessionData, SocketEventType, SocketServerAdminRoom } from "../sdk-local";
import { WppClientType } from "@prisma/client";
import axios, { AxiosError } from "axios";
import { RemoteAuthBatch, RemoteSessionDirectoryItem, RemoteSessionInfo } from "../types/remote-client.types";
import prismaService from "./prisma.service";
import socketService from "./socket.service";
import { calculateSessionStability, calculateTransportStability, transportHistory } from "./remote-session-stability";
import { pickClientSession, pickRoutedSession } from "../utils/remote-session-directory";
import { remoteControlBase, remoteSessionBinding } from "../utils/remote-control-host";
import wwebjsHealthCheckService, { type HealthCheckTarget } from "./wwebjs-health-check.service";
import { ChannelMessageHealthReader } from "./channel-message-health.reader";
import type { ChannelMessageHealth } from "./channel-message-health";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { tenantSqlInstanceNames } from "../tenant-sql/router";
import { currentDatabaseTenant, withDatabaseTenant } from "../utils/database-tenant-context";
import { orderByVisibleSectorDefault } from "./default-channel-order";
import { channelMembers, PhysicalSessionHistory, physicalScope, sessionHealth } from "./physical-session-health";
import { AsyncKeyedSequencer } from "../utils/async-concurrency-limiter";

const REMOTE_TIMEOUT_MS = 5_000;
const STABILITY_WINDOW_MS = 24 * 60 * 60 * 1000;
const EVENT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export class RemoteSessionMonitorError extends Error {
	constructor(
		public readonly statusCode: number,
		message: string
	) {
		super(message);
		this.name = "RemoteSessionMonitorError";
	}
}

type SnapshotSource = "WEBHOOK" | "POLL";

interface SnapshotContext {
	source: SnapshotSource;
	traceId: string;
	occurredAt: string;
}

function optionalDate(value: string | null): Date | null {
	if (!value) {
		return null;
	}

	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		throw new RemoteSessionMonitorError(502, "Remote session returned an invalid timestamp");
	}
	return date;
}

function requiredDate(value: string): Date {
	const date = optionalDate(value);
	if (!date) {
		throw new RemoteSessionMonitorError(502, "Remote session returned an incomplete timestamp");
	}
	return date;
}

function sanitizedReason(reason: string | null): string | null {
	return reason ? reason.replace(/[\r\n\t]/g, " ").slice(0, 255) : null;
}

class RemoteSessionMonitorService {
	private readonly messageHealthReader = new ChannelMessageHealthReader(prismaService);
	private readonly physicalHistory = new PhysicalSessionHistory(prismaService);
	private readonly physicalWrites = new AsyncKeyedSequencer();
	public async recordSnapshot(clientId: number, session: RemoteSessionInfo, context: SnapshotContext): Promise<void> {
		const client = await prismaService.wppClient.findFirst({
			where: { id: clientId, type: WppClientType.REMOTE, isActive: true },
			include: { sectors: true, sessionSnapshot: true }
		});

		if (!client) {
			throw new RemoteSessionMonitorError(404, "Remote WhatsApp client not found");
		}

		const observedAt = requiredDate(session.observedAt);
		const stateChangedAt = requiredDate(session.stateChangedAt);
		const reason = sanitizedReason(session.lastDisconnectReason);
		const previousState = client.sessionSnapshot?.state || null;
		const transitionChanged =
			previousState !== session.state || client.sessionSnapshot?.lastDisconnectReason !== reason;

		await prismaService.$transaction(async (transaction) => {
			await transaction.wppClientSessionSnapshot.upsert({
				where: { clientId },
				create: {
					clientId,
					contractVersion: session.contractVersion,
					state: session.state,
					phone: session.phone || null,
					processStartedAt: requiredDate(session.processStartedAt),
					stateChangedAt,
					lastActivityAt: optionalDate(session.lastActivityAt),
					connectedSince: optionalDate(session.connectedSince),
					lastConnectedAt: optionalDate(session.lastConnectedAt),
					lastDisconnectedAt: optionalDate(session.lastDisconnectedAt),
					lastDisconnectReason: reason,
					reconnectAttempts: session.reconnectAttempts,
					lastReconnectAt: optionalDate(session.lastReconnectAt),
					lastObservedAt: observedAt,
					currentOperationId: session.currentOperation?.id || null,
					currentOperationType: session.currentOperation?.type || null,
					currentOperationStarted: optionalDate(session.currentOperation?.startedAt || null),
					consecutivePollFailures: 0
				},
				update: {
					contractVersion: session.contractVersion,
					state: session.state,
					phone: session.phone || null,
					processStartedAt: requiredDate(session.processStartedAt),
					stateChangedAt,
					lastActivityAt: optionalDate(session.lastActivityAt),
					connectedSince: optionalDate(session.connectedSince),
					lastConnectedAt: optionalDate(session.lastConnectedAt),
					lastDisconnectedAt: optionalDate(session.lastDisconnectedAt),
					lastDisconnectReason: reason,
					reconnectAttempts: session.reconnectAttempts,
					lastReconnectAt: optionalDate(session.lastReconnectAt),
					lastObservedAt: observedAt,
					currentOperationId: session.currentOperation?.id || null,
					currentOperationType: session.currentOperation?.type || null,
					currentOperationStarted: optionalDate(session.currentOperation?.startedAt || null),
					consecutivePollFailures: 0
				}
			});

			if (transitionChanged) {
				await transaction.wppClientSessionEvent.createMany({
					data: [
						{
							clientId,
							previousState,
							state: session.state,
							reason,
							occurredAt: requiredDate(context.occurredAt),
							traceId: context.traceId,
							transitionKey: `${clientId}:${session.state}:${stateChangedAt.toISOString()}`,
							source: context.source
						}
					],
					skipDuplicates: true
				});
			}

			if (session.state === "QR_PENDING" || session.state === "LOGGED_OUT") {
				await transaction.wppClient.update({ where: { id: clientId }, data: { phone: null } });
			} else if (session.state === "CONNECTED" && session.phone) {
				await transaction.wppClient.update({ where: { id: clientId }, data: { phone: session.phone } });
			}
		});

		this.emitStatus(client, session, observedAt);
	}

	public async recordLogout(clientId: number): Promise<void> {
		await prismaService.wppClient.updateMany({
			where: { id: clientId, type: WppClientType.REMOTE },
			data: { phone: null }
		});
	}

	public async listClients(session: SessionData) {
		const clients = await prismaService.wppClient.findMany({
			where: this.visibleClientWhere(session),
			select: {
				id: true,
				name: true,
				phone: true,
				remoteClientUrl: true,
				sessionSnapshot: true
			},
			orderBy: { name: "asc" }
		});

		const [orderedClients, disconnections, recentDisconnections, directory, messageHealth] = await Promise.all([
			orderByVisibleSectorDefault(prismaService, session, clients),
			this.countUnexpectedDisconnections(clients.map((client) => client.id)),
			this.countUnexpectedDisconnections(clients.map((client) => client.id), 60 * 60_000),
			this.loadRemoteSessionDirectory(clients, session.instance),
			this.messageHealthReader.read(session.instance, clients.map((client) => client.id))
		]);
		const sessions = await this.describeSessions(session.instance, clients, directory, false);
		return orderedClients.map((client) => ({
			...this.toClientResponse(session.instance, client, disconnections.get(client.id) || 0, messageHealth.get(client.id) || null, recentDisconnections.get(client.id) || 0),
			...this.sessionMetadata(pickClientSession(directory.get(client.id))),
			sessions: sessions.get(client.id) ?? null
		}));
	}

	public async getClientDetail(session: SessionData, clientId: number) {
		const client = await prismaService.wppClient.findFirst({
			where: { ...this.visibleClientWhere(session), id: clientId },
			select: { id: true, name: true, phone: true, remoteClientUrl: true, sessionSnapshot: true }
		});

		if (!client) {
			throw new RemoteSessionMonitorError(404, "Remote WhatsApp client not found");
		}

		const since = new Date(Date.now() - STABILITY_WINDOW_MS);
		const [events, disconnections, recentDisconnections, messageHealth, directory] = await Promise.all([
			prismaService.wppClientSessionEvent.findMany({
				where: { clientId, occurredAt: { gte: since } },
				select: { id: true, previousState: true, state: true, reason: true, occurredAt: true, source: true },
				orderBy: { occurredAt: "desc" },
				take: 200
			}),
			this.countUnexpectedDisconnections([clientId]),
			this.countUnexpectedDisconnections([clientId], 60 * 60_000),
			this.messageHealthReader.read(session.instance, [clientId]),
			this.loadRemoteSessionDirectory([client], session.instance)
		]);

		const sessions = await this.describeSessions(session.instance, [client], directory, true);
		return { ...this.toClientResponse(session.instance, client, disconnections.get(clientId) || 0, messageHealth.get(clientId) || null, recentDisconnections.get(clientId) || 0), events,
			sessions: sessions.get(client.id) ?? null };
	}

	public async restart(session: SessionData, clientId: number) {
		const { client, pathPrefix } = await this.getScopedRemoteSessionTarget(session, clientId);
		return this.remoteRequest(client.remoteClientUrl, "post", `${pathPrefix}/session/restart`);
	}

	public async resetForQr(session: SessionData, clientId: number, confirmed: boolean) {
		if (!confirmed) {
			throw new RemoteSessionMonitorError(400, "Confirmation is required to generate a new QR code");
		}

		const { client, pathPrefix } = await this.getScopedRemoteSessionTarget(session, clientId);
		return this.remoteRequest(client.remoteClientUrl, "post", `${pathPrefix}/session/reset-qr`, { confirm: true });
	}

	public async getQr(session: SessionData, clientId: number) {
		const { client, pathPrefix } = await this.getScopedRemoteSessionTarget(session, clientId);
		return this.remoteRequest(client.remoteClientUrl, "get", `${pathPrefix}/session/qr`);
	}

	public async runFunctionalCheck(session: SessionData, clientId: number) {
		const client = await this.getScopedRemoteClient(session, clientId);
		return wwebjsHealthCheckService.runHealthCheck({
			clientId,
			instance: session.instance,
			remoteClientUrl: client.remoteClientUrl!
		});
	}

	/** Run the scheduled functional check against every configured remote API. */
	public async runScheduledFunctionalChecks(): Promise<void> {
		const clients = await prismaService.wppClient.findMany({
			where: { type: WppClientType.REMOTE, isActive: true, remoteClientUrl: { not: null } },
			select: { id: true, instance: true, remoteClientUrl: true }
		});
		const targets = new Map<string, HealthCheckTarget>();
		for (const client of clients) {
			const url = client.remoteClientUrl;
			if (!url?.trim()) continue;
			const bound = !remoteControlBase(url) && remoteSessionBinding(url);
			const target = bound ? { remoteClientUrl: url, instance: client.instance, clientId: client.id } : { remoteClientUrl: url };
			targets.set(JSON.stringify(target), target);
		}
		const scheduled = [...targets.values()];
		if (scheduled.length === 0) {
			Logger.warning("[WwebjsHealthCheck] No active remote client URL is configured");
			return;
		}

		const checks = await Promise.allSettled(
			scheduled.map(target => wwebjsHealthCheckService.runHealthCheck(target))
		);
		checks.forEach((check, index) => {
			if (check.status === "rejected") {
				Logger.error(
					`[WwebjsHealthCheck] Scheduled check failed for ${scheduled[index]?.remoteClientUrl}: ${check.reason instanceof Error ? check.reason.message : String(check.reason)}`
				);
				return;
			}
			const counts = check.value.reduce<Record<string, number>>((result, item) => {
				result[item.receiveStatus] = (result[item.receiveStatus] || 0) + 1;
				return result;
			}, {});
			Logger.info(
				`[WwebjsHealthCheck] Scheduled check completed for ${scheduled[index]?.remoteClientUrl} (${check.value.length} session result(s)): ${JSON.stringify(counts)}`
			);
		});
	}

	public async createAuthBatch(
		session: SessionData,
		clientId: number,
		monitorGroupId: string,
		sessionId?: string
	): Promise<RemoteAuthBatch> {
		if (!monitorGroupId.trim()) throw new RemoteSessionMonitorError(400, "Monitoring group id is required");
		const client = await this.getScopedRemoteClient(session, clientId);
		await this.assertClientMonitorGroup(client, monitorGroupId.trim());
		return this.remoteRequest(client.remoteClientUrl, "post", "/api/auth-batches", {
			monitorGroupId: monitorGroupId.trim(),
			sessionId,
			createdBy: `whatsapp-service:${clientId}`
		});
	}

	public async getAuthBatch(session: SessionData, clientId: number, batchId: string): Promise<RemoteAuthBatch> {
		return (await this.getAuthorizedAuthBatch(session, clientId, batchId)).batch;
	}

	public async activateNextAuthItem(
		session: SessionData,
		clientId: number,
		batchId: string
	): Promise<RemoteAuthBatch> {
		const { client } = await this.getAuthorizedAuthBatch(session, clientId, batchId);
		return this.remoteRequest(
			client.remoteClientUrl,
			"post",
			`/api/auth-batches/${encodeURIComponent(batchId)}/next`
		);
	}

	public async retryAuthItem(
		session: SessionData,
		clientId: number,
		batchId: string,
		itemId: number
	): Promise<RemoteAuthBatch> {
		const { client } = await this.getAuthorizedAuthBatch(session, clientId, batchId);
		return this.remoteRequest(
			client.remoteClientUrl,
			"post",
			`/api/auth-batches/${encodeURIComponent(batchId)}/items/${itemId}/retry`
		);
	}

	public async cancelAuthBatch(session: SessionData, clientId: number, batchId: string): Promise<RemoteAuthBatch> {
		const { client } = await this.getAuthorizedAuthBatch(session, clientId, batchId);
		return this.remoteRequest(
			client.remoteClientUrl,
			"post",
			`/api/auth-batches/${encodeURIComponent(batchId)}/cancel`
		);
	}

	public async getAuthBatchQr(session: SessionData, clientId: number, batchId: string): Promise<unknown> {
		const { client, batch } = await this.getAuthorizedAuthBatch(session, clientId, batchId);
		const activeItem = batch.items.find((item) => item.status === "ACTIVATING" || item.status === "QR_PENDING");
		if (activeItem && activeItem.instance !== session.instance) throw new RemoteSessionMonitorError(403, "Sessão fora da instância.");
		// A provisioned shadow has a physical id on the host and need not have a separate CRM channel.
		const activeClient = activeItem && !remoteControlBase(client.remoteClientUrl)
			? await this.getScopedRemoteClient(session, activeItem.clientId) : client;
		return this.remoteRequest(
			activeClient.remoteClientUrl,
			"get",
			`/api/auth-batches/${encodeURIComponent(batchId)}/qr`
		);
	}

	public async refreshClient(clientId: number): Promise<void> {
		const client = await prismaService.wppClient.findFirst({
			where: { id: clientId, type: WppClientType.REMOTE, isActive: true },
			select: { remoteClientUrl: true, instance: true }
		});

		if (!client?.remoteClientUrl) {
			throw new RemoteSessionMonitorError(404, "Remote WhatsApp client not found");
		}

		try {
			const host = client.remoteClientUrl;
			const managed = remoteControlBase(host);
			const binding = !managed ? remoteSessionBinding(host) : null;
			const readBase = binding?.base ?? host;
			const directory = await this.remoteRequest<{ sessions: RemoteSessionDirectoryItem[] }>(
				readBase,
				"get",
				"/api/sessions"
			).catch(() => null);
			const members = channelMembers(directory?.sessions || [], client.instance, clientId, binding?.sessionId);
			if (binding && directory && !members.length) throw new RemoteSessionMonitorError(409, "A sessão vinculada não pertence ao canal.");
			const remoteSessionId = binding ? members.find(item => item.sessionId === binding.sessionId)?.sessionId
				: pickRoutedSession(directory?.sessions, clientId, client.instance, !!managed)?.sessionId;
			if (managed && !remoteSessionId) throw new RemoteSessionMonitorError(409, "Sessão principal indisponível.");
			const pathPrefix = remoteSessionId ? `/api/sessions/${encodeURIComponent(remoteSessionId)}` : "/api";
			const observe = async (item: RemoteSessionDirectoryItem, primary?: Promise<RemoteSessionInfo>) => {
				const info = await (primary || this.remoteRequest<RemoteSessionInfo>(readBase, "get",
					`/api/sessions/${encodeURIComponent(item.sessionId)}/session/info`));
				await this.physicalWrites.run(client.instance, () => this.physicalHistory.record(client.instance, clientId, host, item, info));
			};
			const main = this.remoteRequest<RemoteSessionInfo>(remoteSessionId ? readBase : host, "get", `${pathPrefix}/session/info`);
			const observers = members.filter(item => item.library !== "SIMULATOR" && item.enabled !== false && item.available !== false);
			const [session, observations] = await Promise.all([
				main,
				Promise.allSettled(observers.map(item => observe(item, item.sessionId === remoteSessionId ? main : undefined)))
			]);
			if (binding && session.sessionId !== binding.sessionId) throw new RemoteSessionMonitorError(409, "O host respondeu por outra sessão.");
			if (observations.some(result => result.status === "rejected")) {
				Logger.warning(`[RemoteSessionMonitor] Incomplete physical session observation for ${client.instance}/${clientId}`);
			}
			await this.recordSnapshot(clientId, session, {
				source: "POLL",
				traceId: randomUUID(),
				occurredAt: session.observedAt
			});
		} catch (error) {
			await prismaService.wppClientSessionSnapshot.updateMany({
				where: { clientId },
				data: { consecutivePollFailures: { increment: 1 } }
			});
			throw error;
		}
	}

	private getPollClients(instance?: string) {
		return prismaService.wppClient.findMany({
			where: { type: WppClientType.REMOTE, isActive: true, remoteClientUrl: { not: null }, ...(instance ? { instance } : {}) },
			select: { id: true, instance: true }
		});
	}

	public async pollAll(): Promise<void> {
		const native = tenantSqlEnabled();
		const scope = native ? currentDatabaseTenant() : null;
		const pollAllTenants = native && !scope;
		const clients = pollAllTenants
			? (await Promise.all(tenantSqlInstanceNames().map(async (instance) => {
				try {
					return await this.getPollClients(instance);
				} catch (error) {
					const message = sanitizeErrorMessage(error) ?? "erro desconhecido";
					Logger.error(`[RemoteSessionMonitor] Poll failed for ${instance}: ${message}`);
					return [];
				}
			}))).flat()
			: await this.getPollClients(scope ?? undefined);

		for (let index = 0; index < clients.length; index += 5) {
			const batch = clients.slice(index, index + 5);
			await Promise.allSettled(batch.map(({ id, instance }) =>
				pollAllTenants ? withDatabaseTenant(instance, () => this.refreshClient(id)) : this.refreshClient(id)
			));
		}
	}

	public async cleanupEvents(): Promise<void> {
		await prismaService.wppClientSessionEvent.deleteMany({
			where: { occurredAt: { lt: new Date(Date.now() - EVENT_RETENTION_MS) } }
		});
		for (const instance of tenantSqlEnabled() ? tenantSqlInstanceNames() : [""]) await this.physicalHistory.cleanup(instance);
	}

	private visibleClientWhere(session: SessionData) {
		return {
			instance: session.instance,
			type: WppClientType.REMOTE,
			isActive: true,
			...(session.role === "ADMIN" ? {} : session.sectorId
				? { sectors: { some: { id: session.sectorId, instance: session.instance } } }
				: { sectors: { some: { id: { in: [] } } } })
		};
	}

	private async getScopedRemoteClient(session: SessionData, clientId: number) {
		const client = await prismaService.wppClient.findFirst({
			where: { ...this.visibleClientWhere(session), id: clientId },
			select: { id: true, instance: true, remoteClientUrl: true }
		});

		if (!client?.remoteClientUrl) {
			throw new RemoteSessionMonitorError(404, "Remote WhatsApp client not found");
		}
		return client;
	}

	private async getScopedRemoteSessionTarget(session: SessionData, clientId: number) {
		const client = await this.getScopedRemoteClient(session, clientId);
		const directory = await this.remoteRequest<{ sessions: RemoteSessionDirectoryItem[] }>(
			client.remoteClientUrl,
			"get",
			"/api/sessions"
		).catch(() => null);
		const managed = remoteControlBase(client.remoteClientUrl);
		const sessionId = pickRoutedSession(directory?.sessions, clientId, session.instance, !!managed)?.sessionId;
		if (managed && !sessionId) throw new RemoteSessionMonitorError(409, "Não foi possível identificar a sessão principal do canal.");
		return {
			client,
			pathPrefix: sessionId ? `/api/sessions/${encodeURIComponent(sessionId)}` : "/api"
		};
	}

	private async getAuthorizedAuthBatch(session: SessionData, clientId: number, batchId: string) {
		const client = await this.getScopedRemoteClient(session, clientId);
		const batch = await this.remoteRequest<RemoteAuthBatch>(
			client.remoteClientUrl,
			"get",
			`/api/auth-batches/${encodeURIComponent(batchId)}`
		);
		await this.assertClientMonitorGroup(client, batch.groupId);
		return { client, batch };
	}

	private async assertClientMonitorGroup(
		client: { id: number; instance: string; remoteClientUrl: string | null },
		groupId: string
	): Promise<void> {
		const directory = await this.remoteRequest<{ sessions: RemoteSessionDirectoryItem[] }>(
			client.remoteClientUrl,
			"get",
			"/api/sessions"
		);
		const member = pickClientSession(directory.sessions.filter(item => item.instance === client.instance), client.id);
		if (!member || member.monitorGroupId !== groupId) {
			throw new RemoteSessionMonitorError(
				403,
				"The selected WhatsApp client does not belong to this monitoring group"
			);
		}
		if (directory.sessions.some(item => item.monitorGroupId === groupId && item.instance !== client.instance)) {
			throw new RemoteSessionMonitorError(403, "O grupo contém uma sessão de outra instância.");
		}
	}

	private async countUnexpectedDisconnections(clientIds: number[], windowMs = STABILITY_WINDOW_MS): Promise<Map<number, number>> {
		if (clientIds.length === 0) {
			return new Map();
		}

		const events = await prismaService.wppClientSessionEvent.groupBy({
			by: ["clientId"],
			where: {
				clientId: { in: clientIds },
				occurredAt: { gte: new Date(Date.now() - windowMs) },
				state: { in: ["DISCONNECTED", "ERROR"] }
			},
			_count: { _all: true }
		});

		return new Map(events.map((event) => [event.clientId, event._count._all]));
	}

	private toClientResponse(
		instance: string,
		client: { id: number; name: string; phone: string | null; remoteClientUrl: string | null; sessionSnapshot: any },
		disconnectCount: number,
		messageHealth: ChannelMessageHealth | null,
		recentDisconnectCount = 0
	) {
		const snapshot = client.sessionSnapshot;
		const functionalHealth = wwebjsHealthCheckService.getLatest(instance, client.id, client.remoteClientUrl ?? undefined);
		const stability = calculateSessionStability(snapshot, disconnectCount, Date.now(), functionalHealth, messageHealth);

		return {
			id: client.id,
			name: client.name,
			phone: snapshot?.phone || client.phone,
			snapshot,
			functionalHealth,
			messageHealth,
			transportHealth: calculateTransportStability(snapshot),
			transportHistory: transportHistory(disconnectCount, recentDisconnectCount),
			stability: stability.level,
			stabilityReason: stability.reason,
			disconnections24h: disconnectCount,
			connectedUptimeSeconds: snapshot?.connectedSince
				? Math.max(0, Math.floor((Date.now() - snapshot.connectedSince.getTime()) / 1000))
				: 0
		};
	}

	private async loadRemoteSessionDirectory(
		clients: Array<{ id: number; remoteClientUrl: string | null }>, instance: string
	): Promise<Map<number, RemoteSessionDirectoryItem[]>> {
		const byClientId = new Map<number, RemoteSessionDirectoryItem[]>();
		const urls = [
			...new Set(clients.map((client) => client.remoteClientUrl).filter((url): url is string => !!url))
		];
		await Promise.all(
			urls.map(async (url) => {
				try {
					const binding = !remoteControlBase(url) ? remoteSessionBinding(url) : null;
					const response = await this.remoteRequest<{ sessions: RemoteSessionDirectoryItem[] }>(
						binding?.base ?? url,
						"get",
						"/api/sessions"
					);
					if (Array.isArray(response.sessions)) for (const client of clients.filter(item => item.remoteClientUrl === url))
						byClientId.set(client.id, channelMembers(response.sessions, instance, client.id, binding?.sessionId));
				} catch {
					// Session monitoring remains available when an older remote does not expose the directory.
				}
			})
		);
		return byClientId;
	}

	private async describeSessions(instance: string, clients: Array<{ id: number; remoteClientUrl: string | null }>,
		directory: Map<number, RemoteSessionDirectoryItem[]>, includeEvents: boolean) {
		const scopes = clients.flatMap(client => (directory.get(client.id) || []).filter(item => item.library !== "SIMULATOR").map(item =>
			physicalScope(instance, client.id, client.remoteClientUrl!, item.sessionId)));
		const readings = await this.physicalHistory.read(instance, scopes, includeEvents).catch(() => {
			Logger.warning(`[RemoteSessionMonitor] Physical session history unavailable for ${instance}`);
			return null;
		});
		const result = new Map<number, ReturnType<typeof sessionHealth>[]>();
		for (const client of clients) {
			const members = directory.get(client.id);
			const url = client.remoteClientUrl;
			if (!members || !url) continue;
			result.set(client.id, members.map(item => sessionHealth(item,
				readings?.get(physicalScope(instance, client.id, url, item.sessionId)),
				wwebjsHealthCheckService.getSessionResult(instance, item, url))));
		}
		return result;
	}

	private sessionMetadata(item: RemoteSessionDirectoryItem | undefined) {
		return {
			sessionId: item?.sessionId || null,
			library: item?.library || null,
			monitorGroupId: item?.monitorGroupId || null,
			monitorRole: item?.monitorRole || null,
			authBatchId: item?.authBatchId || null,
			authQueueStatus: item?.authQueueStatus || null
		};
	}

	private emitStatus(
		client: { id: number; name: string; instance: string; sectors: Array<{ id: number }> },
		session: RemoteSessionInfo,
		observedAt: Date
	): void {
		const payload = {
			clientId: client.id,
			name: client.name,
			phone: session.phone || null,
			state: session.state,
			stateChangedAt: session.stateChangedAt,
			lastObservedAt: observedAt.toISOString(),
			reconnectAttempts: session.reconnectAttempts,
			currentOperation: session.currentOperation
		};

		client.sectors.forEach((sector) => {
			const room: SocketServerAdminRoom = `${client.instance}:${sector.id}:admin`;
			void socketService.emit(SocketEventType.WwebjsSessionStatus, room, payload);
		});
	}

	private async remoteRequest<T = unknown>(
		baseUrl: string | null,
		method: "get" | "post",
		path: string,
		data?: unknown
	): Promise<T> {
		if (!baseUrl) {
			throw new RemoteSessionMonitorError(404, "Remote WhatsApp client not found");
		}

		try {
			const response = await axios.request<T>({
				baseURL: remoteControlBase(baseUrl) ?? baseUrl,
				url: path,
				method,
				data,
				timeout: REMOTE_TIMEOUT_MS,
				headers: { "Cache-Control": "no-store" }
			});
			return response.data;
		} catch (error) {
			const axiosError = error as AxiosError;
			if (axiosError.code === "ECONNABORTED") {
				throw new RemoteSessionMonitorError(504, "Remote WhatsApp session timed out");
			}
			if (axiosError.response?.status && axiosError.response.status >= 400 && axiosError.response.status < 500) {
				const message =
					(axiosError.response.data as { error?: string; message?: string } | undefined)?.message ||
					(axiosError.response.data as { error?: string } | undefined)?.error ||
					"Remote WhatsApp request was rejected";
				throw new RemoteSessionMonitorError(axiosError.response.status, message);
			}
			if (axiosError.response?.status === 503) {
				const message =
					(axiosError.response.data as { error?: string; message?: string } | undefined)?.message ||
					(axiosError.response.data as { error?: string } | undefined)?.error ||
					"Remote WhatsApp session is still starting";
				throw new RemoteSessionMonitorError(503, message);
			}
			throw new RemoteSessionMonitorError(502, "Remote WhatsApp session is unavailable");
		}
	}
}

export default new RemoteSessionMonitorService();
