import { createHash } from "node:crypto";
import type { RemoteSessionDirectoryItem, RemoteSessionInfo } from "../types/remote-client.types";
import type { WhatsappFunctionalHealth } from "./wwebjs-health-check.service";
import type { DatabaseClient } from "./prisma.service";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { calculateTransportStability } from "./remote-session-stability";

const DAY = 24 * 60 * 60_000;
const dateString = (ms: number | bigint | string | null) => ms == null ? null : new Date(Number(ms)).toISOString();

export function physicalScope(instance: string, clientId: number, host: string, sessionId: string) {
	return createHash("sha256").update(JSON.stringify([instance, clientId, host.trim().replace(/\/+$/, ""), sessionId])).digest("hex");
}

/** A group belongs to the CRM channel represented by its principal; shadows may use auxiliary client IDs. */
export function channelMembers<T extends Pick<RemoteSessionDirectoryItem, "sessionId" | "clientId" | "instance" | "monitorRole" | "monitorGroupId">>(
	directory: T[], instance: string, clientId: number, boundSessionId?: string
) {
	if (!instance) return [];
	const own = directory.filter(item => item.instance === instance && typeof item.sessionId === "string" && !!item.sessionId);
	if (boundSessionId) {
		const bound = own.filter(item => item.clientId === clientId && item.sessionId === boundSessionId);
		if (bound.length !== 1) return [];
		if (bound[0]!.monitorRole !== "PRIMARY" || !bound[0]!.monitorGroupId) return bound;
	}
	const principals = own.filter(item => item.clientId === clientId && item.monitorRole === "PRIMARY");
	if (principals.length > 1) return [];
	if (!principals.length) {
		return own.filter(item => item.clientId === clientId && !item.monitorGroupId);
	}
	const primary = principals[0]!;
	const group = primary.monitorGroupId;
	if (!group) return [primary];
	const members = own.filter(item => item.monitorGroupId === group);
	if (members.some(item => item !== primary && item.monitorRole !== "SHADOW")) return [];
	return [primary, ...members.filter(item => item !== primary)];
}

type Transition = { state: string; occurredAt: string; reason: null };
type Last = { scope_hash: string; state: string; changed_ms: number | bigint; observed_ms: number | bigint;
	connected_ms: number | bigint | null; drops: number | bigint };
type Reading = { latest: Last; events?: Transition[] };

export class PhysicalSessionHistory {
	private readonly table = tenantSqlEnabled() ? "wpp_runtime_physical_session_transitions" : "physical_session_transitions";
	constructor(private readonly db: Pick<DatabaseClient, "$executeRawUnsafe" | "$queryRawUnsafe">) {}

	public async record(instance: string, clientId: number, host: string, item: RemoteSessionDirectoryItem, info: RemoteSessionInfo) {
		const changed = Date.parse(info.stateChangedAt), observed = Date.parse(info.observedAt);
		if (info.sessionId !== item.sessionId || item.instance !== instance || !info.state ||
			!Number.isFinite(changed) || !Number.isFinite(observed)) return;
		const connected = info.connectedSince ? Date.parse(info.connectedSince) : NaN;
		await withDatabaseTenant(instance, async () => await this.db.$executeRawUnsafe(
			`INSERT INTO ${this.table} (scope_hash, changed_ms, state, observed_ms, connected_ms)
			 VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE
			 connected_ms = IF(VALUES(observed_ms) >= observed_ms, VALUES(connected_ms), connected_ms),
			 observed_ms = GREATEST(observed_ms, VALUES(observed_ms))`,
			physicalScope(instance, clientId, host, item.sessionId), changed, info.state, observed, Number.isFinite(connected) ? connected : null
		));
	}

	public async read(instance: string, scopes: string[], includeEvents: boolean) {
		const readings = new Map<string, Reading>();
		if (!scopes.length) return readings;
		const since = Date.now() - DAY;
		await withDatabaseTenant(instance, async () => {
			const rows = await this.db.$queryRawUnsafe<Last[]>(`
				SELECT p.scope_hash, p.state, p.changed_ms, p.observed_ms, p.connected_ms, summary.drops
				FROM ${this.table} p JOIN (
					SELECT scope_hash, MAX(observed_ms) AS last_ms,
						SUM(CASE WHEN changed_ms >= ? AND state IN ('DISCONNECTED','ERROR') THEN 1 ELSE 0 END) AS drops
					FROM ${this.table} WHERE scope_hash IN (${scopes.map(() => "?").join(",")}) GROUP BY scope_hash
				) summary ON p.scope_hash = summary.scope_hash AND p.observed_ms = summary.last_ms
				ORDER BY p.changed_ms`, since, ...scopes);
			for (const latest of rows) readings.set(latest.scope_hash, { latest });
			if (includeEvents) await Promise.all([...readings].map(async ([scope, reading]) => {
				const events = await this.db.$queryRawUnsafe<{state: string; changed_ms: number | bigint}[]>(
					`SELECT state, changed_ms FROM ${this.table} WHERE scope_hash = ? AND changed_ms >= ? ORDER BY changed_ms DESC LIMIT 200`, scope, since);
				reading.events = events.map(row => ({ state: row.state, occurredAt: dateString(row.changed_ms)!, reason: null }));
			}));
		});
		return readings;
	}

	public async cleanup(instance: string) {
		await withDatabaseTenant(instance, async () => await this.db.$executeRawUnsafe(
			`DELETE FROM ${this.table} WHERE observed_ms < ?`, Date.now() - 30 * DAY));
	}
}

export function sessionHealth(item: RemoteSessionDirectoryItem, reading: Reading | undefined, probe: WhatsappFunctionalHealth | null, now = Date.now()) {
	const latest = reading?.latest;
	const enabled = item.enabled !== false;
	const state = item.connectionState ?? (item.available !== false && enabled ? latest?.state : null) ?? null;
	const matches = !!latest && latest.state === state;
	// A common dispatch/response failure gives no evidence about the ability of this member to receive.
	const status = probe?.responseDispatchStatus === "PASSED" ? probe.receiveStatus : "SKIPPED";
	const receiveCheck = probe ? { status, completedAt: probe.completedAt, expiresAt: probe.expiresAt, latencyMs: status === "PASSED" ? probe.latencyMs : null } : null;
	const transport = calculateTransportStability(matches ? {
		state: latest.state, lastObservedAt: new Date(Number(latest.observed_ms)), stateChangedAt: new Date(Number(latest.changed_ms)), consecutivePollFailures: 0
	} : null, now);
	let stability: "STABLE" | "ATTENTION" | "UNSTABLE" | "NO_DATA" | "OFF" = "NO_DATA";
	let stabilityReason = transport.reason;
	if (item.library === "SIMULATOR") { stability = "OFF"; stabilityReason = "Sessão de simulação."; }
	else if (!enabled) { stability = "OFF"; stabilityReason = "Sessão desligada e fora da avaliação."; }
	else if (item.enrollmentPending || state === "QR_PENDING" || state === "LOGGED_OUT") {
		stability = "ATTENTION"; stabilityReason = "A sessão aguarda autenticação.";
	} else if (item.available === false || !matches) {
		stabilityReason = "Aguardando uma observação do estado atual desta sessão.";
	} else if (transport.level !== "STABLE") {
		stability = transport.level === "UNSTABLE" ? "UNSTABLE" : "ATTENTION";
	} else if (!receiveCheck || Date.parse(receiveCheck.expiresAt) <= now || status === "SKIPPED" ||
		Date.parse(probe!.startedAt) < Number(latest.changed_ms)) {
		stability = "ATTENTION"; stabilityReason = "Conexão observada. Falta um teste de recebimento válido para esta conexão.";
	} else if (status === "FAILED") {
		stability = "UNSTABLE"; stabilityReason = "A sessão não recebeu a resposta do teste.";
	} else {
		stability = "STABLE"; stabilityReason = "Conexão observada e resposta do teste recebida por esta sessão.";
	}
	return { sessionId: item.sessionId, library: item.library, monitorRole: item.monitorRole, monitorGroupId: item.monitorGroupId,
		enabled, available: item.available ?? null, enrollmentPending: item.enrollmentPending ?? false, connectionState: state,
		stability, stabilityReason, lastObservedAt: latest ? dateString(latest.observed_ms) : null,
		connectedSince: enabled && matches && state === "CONNECTED" ? dateString(latest.connected_ms) : null,
		disconnections24h: latest ? Number(latest.drops) : null, receiveCheck,
		...(reading?.events ? { events: reading.events } : {}) };
}
