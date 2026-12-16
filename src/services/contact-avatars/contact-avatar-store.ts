import { randomUUID } from "node:crypto";
import prismaService, { type DatabaseClient } from "../prisma.service";
import { tenantSqlEnabled } from "../../tenant-sql/registry";
import { withDatabaseTenant } from "../../utils/database-tenant-context";
import { contactAvatarTables } from "./contact-avatar-schema";
import {
	CONTACT_AVATAR_PROVIDER_INTERVAL_MS,
	contactAvatarKey,
	type ContactAvatarOriginal,
	type ContactAvatarRefreshCause,
	type ContactAvatarTarget,
} from "./contact-avatar-types";

export interface ContactAvatarJob extends ContactAvatarTarget {
	readonly leaseToken: string;
	readonly attempts: number;
}

export interface ContactAvatarCacheRow {
	clientId: number;
	sessionKey: string;
	jid: string;
	version: string | null;
	hasOriginal: boolean;
	pending: number;
	retryAfterMs: number;
}

type SqlInteger = bigint | number | string;
type SqlCacheRow = Omit<ContactAvatarCacheRow, "clientId" | "hasOriginal" | "pending" | "retryAfterMs"> &
	{ clientId: SqlInteger; contactId: SqlInteger; hasOriginal: SqlInteger; pending: SqlInteger; retryAfterMs: SqlInteger };

export type ContactAvatarCompletion = {
	status: "photo";
	refreshAfterMs: number;
	hardExpirationMs: number;
	version: string;
	bytes: Buffer;
	original?: ContactAvatarOriginal;
} | {
	status: "original";
	refreshAfterMs: number;
	original: ContactAvatarOriginal;
} | {
	status: "absent";
	refreshAfterMs: number;
} | {
	status: "unavailable";
	refreshAfterMs: number;
	retry: boolean;
};

export interface ContactAvatarSaved {
	changed: boolean;
	retiredOriginal?: ContactAvatarOriginal;
}

export interface ContactAvatarStore {
	enqueue(instance: string, targets: readonly ContactAvatarTarget[], cause?: ContactAvatarRefreshCause): Promise<void>;
	readStates(instance: string, targets: readonly ContactAvatarTarget[]): Promise<ContactAvatarCacheRow[]>;
	readImage(target: ContactAvatarTarget, version: string): Promise<Buffer | null>;
	readOriginal(target: ContactAvatarTarget): Promise<ContactAvatarOriginal | null>;
	hasActiveConversation(target: ContactAvatarTarget): Promise<boolean>;
	listDueSessions(instance: string): Promise<number[]>;
	claim(instance: string, clientId: number): Promise<ContactAvatarJob | null>;
	complete(job: ContactAvatarJob, completion: ContactAvatarCompletion, cooldownMs?: number): Promise<ContactAvatarSaved | null>;
	prune(instance: string): Promise<number>;
}

const JOB_LEASE_MS = 30000;
const RETAIN_METADATA_DAYS = 9;
const BATCH_SIZE = 100;
const queryTimeout = { isolationLevel: "ReadCommitted", maxWait: 1500, timeout: 3000 } as const;
const keyPredicate = "instance = ? AND client_id = ? AND session_key = ? AND jid = ?";
const addMillis = "TIMESTAMPADD(MICROSECOND, ? * 1000, UTC_TIMESTAMP(3))";
const originalKeyPattern = /^[a-f0-9]{64}$/;

function originalReference(key: string | null | undefined): ContactAvatarOriginal | null {
	return key && originalKeyPattern.test(key) ? { key } : null;
}

function group<T>(items: readonly T[]): T[][] {
	const batches: T[][] = [];
	for (let index = 0; index < items.length; index += BATCH_SIZE) batches.push(items.slice(index, index + BATCH_SIZE));
	return batches;
}

function scope(target: ContactAvatarTarget) {
	return [target.instance, target.clientId, target.sessionKey, target.jid] as const;
}

function enforceTenant(instance: string, targets: readonly ContactAvatarTarget[]): void {
	if (targets.some(target => target.instance !== instance)) throw new Error("CONTACT_AVATAR_SCOPE_MISMATCH");
}

export class MysqlContactAvatarStore implements ContactAvatarStore {
	private readonly tables;
	private readonly chatsTable: string;
	private readonly contactsTable: string;

	constructor(private readonly database: DatabaseClient = prismaService, tenantSql: boolean = tenantSqlEnabled()) {
		this.tables = contactAvatarTables(tenantSql);
		this.chatsTable = tenantSql ? "wpp_runtime_chats" : "chats";
		this.contactsTable = tenantSql ? "wpp_runtime_contacts" : "contacts";
	}

	private activeConversation(contactId: "a.contact_id" | "?") {
		return `EXISTS (
			SELECT 1 FROM ${this.chatsTable} c JOIN ${this.contactsTable} p ON p.id = c.contact_id
			WHERE c.instance = ? AND CAST(c.instance AS BINARY) = CAST(? AS BINARY)
			AND c.contact_id = ${contactId} AND c.is_finished = 0
			AND CAST(p.instance AS BINARY) = CAST(c.instance AS BINARY) AND p.is_deleted = 0
		)`;
	}

	public async hasActiveConversation(target: ContactAvatarTarget): Promise<boolean> {
		const { instance, contactId } = target;
		const rows = await withDatabaseTenant(instance, () => this.database.$queryRawUnsafe<Array<{ active: SqlInteger }>>(
			`SELECT ${this.activeConversation("?")} AS active`, instance, instance, contactId
		));
		return Number(rows[0]?.active) === 1;
	}

	public async enqueue(
		instance: string,
		targets: readonly ContactAvatarTarget[],
		cause: ContactAvatarRefreshCause = "due"
	): Promise<void> {
		enforceTenant(instance, targets);
		// Conversation starts can advance a scheduled weekly check. An in-flight job or retry keeps its place.
		const canSchedule = cause === "conversation-start"
			? "(pending = 0 OR (attempts = 0 AND refresh_at > UTC_TIMESTAMP(3)))"
			: "pending = 0 AND refresh_at <= UTC_TIMESTAMP(3)";
		for (const batch of group(targets)) await withDatabaseTenant(instance, () => this.database.$executeRawUnsafe(
			`INSERT INTO ${this.tables.avatars}
			(instance, client_id, session_key, jid, contact_id, pending, refresh_at, updated_at)
			VALUES ${batch.map(() => "(?, ?, ?, ?, ?, 1, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))").join(", ")}
			ON DUPLICATE KEY UPDATE
			original_key = IF(contact_id = VALUES(contact_id), original_key, NULL),
			attempts = IF(contact_id <> VALUES(contact_id) OR (${canSchedule}), 0, attempts),
			updated_at = IF(contact_id <> VALUES(contact_id) OR (${canSchedule}), UTC_TIMESTAMP(3), updated_at),
			refresh_at = IF(contact_id <> VALUES(contact_id) OR (${canSchedule}), UTC_TIMESTAMP(3), refresh_at),
			pending = IF(refresh_at <= UTC_TIMESTAMP(3), 1, pending),
			contact_id = VALUES(contact_id)`,
			...batch.flatMap(target => [...scope(target), target.contactId])
		));
	}

	public async readStates(instance: string, targets: readonly ContactAvatarTarget[]): Promise<ContactAvatarCacheRow[]> {
		enforceTenant(instance, targets);
		const result: ContactAvatarCacheRow[] = [];
		for (const batch of group(targets)) {
			const contactIds = new Map(batch.map(target => [contactAvatarKey(target), target.contactId]));
			const rows = await withDatabaseTenant(instance, () => this.database.$queryRawUnsafe<SqlCacheRow[]>(
				`SELECT client_id AS clientId, session_key AS sessionKey, jid, contact_id AS contactId,
				IF(pending = 1 AND (attempts > 0 OR refresh_at <= UTC_TIMESTAMP(3)), 1, 0) AS pending,
				original_key IS NOT NULL AS hasOriginal,
				IF(hard_expires_at > UTC_TIMESTAMP(3), image_version, NULL) AS version,
				GREATEST(0, TIMESTAMPDIFF(MICROSECOND, UTC_TIMESTAMP(3), refresh_at) DIV 1000) AS retryAfterMs
				FROM ${this.tables.avatars} WHERE instance = ? AND (client_id, session_key, jid) IN
				(${batch.map(() => "(?, ?, ?)").join(", ")})`,
				instance, ...batch.flatMap(target => [target.clientId, target.sessionKey, target.jid])
			));
			result.push(...rows.map(({ contactId, ...row }) => {
				const entry = { ...row, clientId: Number(row.clientId), pending: Number(row.pending), retryAfterMs: Number(row.retryAfterMs) };
				return { ...entry, hasOriginal: Number(row.hasOriginal) === 1 && contactIds.get(contactAvatarKey(entry)) === Number(contactId) };
			}));
		}
		return result;
	}

	public async readImage(target: ContactAvatarTarget, version: string): Promise<Buffer | null> {
		const rows = await withDatabaseTenant(target.instance, () => this.database.$queryRawUnsafe<Array<{ bytes: Uint8Array }>>(
			`SELECT image_bytes AS bytes FROM ${this.tables.avatars} WHERE ${keyPredicate} AND image_version = ?
			AND hard_expires_at > UTC_TIMESTAMP(3)`, ...scope(target), version
		));
		return rows[0]?.bytes ? Buffer.from(rows[0].bytes) : null;
	}

	public async readOriginal(target: ContactAvatarTarget): Promise<ContactAvatarOriginal | null> {
		const rows = await withDatabaseTenant(target.instance, () => this.database.$queryRawUnsafe<Array<{ originalKey: string | null }>>(
			`SELECT original_key AS originalKey FROM ${this.tables.avatars} WHERE ${keyPredicate} AND contact_id = ?`,
			...scope(target), target.contactId
		));
		return originalReference(rows[0]?.originalKey);
	}

	public async listDueSessions(instance: string): Promise<number[]> {
		const rows = await withDatabaseTenant(instance, () => this.database.$queryRawUnsafe<Array<{ clientId: SqlInteger }>>(
			`SELECT a.client_id AS clientId FROM ${this.tables.avatars} a LEFT JOIN ${this.tables.sessions} s
			ON s.instance = a.instance AND s.client_id = a.client_id
			WHERE a.instance = ? AND a.pending = 1 AND a.refresh_at <= UTC_TIMESTAMP(3)
			AND (s.next_request_at IS NULL OR s.next_request_at <= UTC_TIMESTAMP(3))
			AND (s.lease_until IS NULL OR s.lease_until <= UTC_TIMESTAMP(3))
			AND ${this.activeConversation("a.contact_id")}
			GROUP BY a.client_id ORDER BY MIN(a.refresh_at), a.client_id LIMIT 16`, instance, instance, instance
		));
		return rows.map(row => Number(row.clientId));
	}

	public async claim(instance: string, clientId: number): Promise<ContactAvatarJob | null> {
		return withDatabaseTenant(instance, () => this.database.$transaction(async tx => {
			await tx.$executeRawUnsafe(
				`INSERT INTO ${this.tables.sessions} (instance, client_id, next_request_at) VALUES (?, ?, UTC_TIMESTAMP(3))
				ON DUPLICATE KEY UPDATE client_id = client_id`, instance, clientId
			);
			const leaseToken = randomUUID();
			const leased = await tx.$executeRawUnsafe(
				`UPDATE ${this.tables.sessions} SET lease_until = ${addMillis}, lease_token = ?, next_request_at = ${addMillis}
				WHERE instance = ? AND client_id = ? AND next_request_at <= UTC_TIMESTAMP(3)
				AND (lease_until IS NULL OR lease_until <= UTC_TIMESTAMP(3))`,
				JOB_LEASE_MS, leaseToken, CONTACT_AVATAR_PROVIDER_INTERVAL_MS, instance, clientId
			);
			if (leased !== 1) return null;
			const jobs = await tx.$queryRawUnsafe<Array<Pick<ContactAvatarJob, "sessionKey" | "jid"> & { contactId: SqlInteger; attempts: SqlInteger }>>(
				`SELECT a.session_key AS sessionKey, a.contact_id AS contactId, a.jid, a.attempts
				FROM ${this.tables.avatars} a WHERE a.instance = ? AND a.client_id = ? AND a.pending = 1
				AND a.refresh_at <= UTC_TIMESTAMP(3) AND ${this.activeConversation("a.contact_id")}
				ORDER BY a.refresh_at, a.session_key, a.jid LIMIT 1 FOR UPDATE`, instance, clientId, instance, instance
			);
			const job = jobs[0];
			if (job) return { ...job, instance, clientId, leaseToken, contactId: Number(job.contactId), attempts: Number(job.attempts) };
			await tx.$executeRawUnsafe(
				`UPDATE ${this.tables.sessions} SET lease_until = NULL, lease_token = NULL, next_request_at = UTC_TIMESTAMP(3)
				WHERE instance = ? AND client_id = ?`,
				instance, clientId
			);
			return null;
		}, queryTimeout));
	}

	public async complete(job: ContactAvatarJob, completion: ContactAvatarCompletion, cooldownMs = 0): Promise<ContactAvatarSaved | null> {
		const original = completion.status === "photo" || completion.status === "original" ? completion.original :
			completion.status === "absent" ? null : undefined;
		if (original && !originalReference(original.key)) throw new Error("CONTACT_AVATAR_INVALID_ORIGINAL_REFERENCE");
		return withDatabaseTenant(job.instance, () => this.database.$transaction(async tx => {
			const released = await tx.$executeRawUnsafe(
				`UPDATE ${this.tables.sessions} SET lease_until = NULL, lease_token = NULL,
				next_request_at = GREATEST(next_request_at, ${addMillis}) WHERE instance = ? AND client_id = ?
				AND lease_token = ? AND lease_until > UTC_TIMESTAMP(3)`, cooldownMs, job.instance, job.clientId, job.leaseToken
			);
			if (released !== 1) return null;
			const old = await tx.$queryRawUnsafe<Array<{ version: string | null; originalKey: string | null }>>(
				`SELECT IF(hard_expires_at > UTC_TIMESTAMP(3), image_version, NULL) AS version, original_key AS originalKey
				FROM ${this.tables.avatars} WHERE ${keyPredicate} AND contact_id = ? AND pending = 1 FOR UPDATE`,
				...scope(job), job.contactId
			);
			if (!old[0]) return null;
			const photoColumns = completion.status === "photo" ? `, hard_expires_at = ${addMillis}, image_version = ?, image_bytes = ?` :
				completion.status === "absent" ? ", hard_expires_at = NULL, image_version = NULL, image_bytes = NULL" : "";
			const photo = completion.status === "photo" ? [completion.hardExpirationMs, completion.version, completion.bytes] : [];
			const originalColumns = original === undefined ? "" : ", original_key = ?";
			const originalValues = original === undefined ? [] : [original?.key ?? null];
			const retry = completion.status === "unavailable" && completion.retry;
			await tx.$executeRawUnsafe(
				`UPDATE ${this.tables.avatars} SET attempts = ?, refresh_at = ${addMillis}, updated_at = UTC_TIMESTAMP(3)
				${photoColumns}${originalColumns} WHERE ${keyPredicate}`,
				retry ? job.attempts + 1 : 0, completion.refreshAfterMs, ...photo, ...originalValues, ...scope(job)
			);
			const { version, originalKey } = old[0];
			const thumbnailChanged = completion.status === "photo" ? version !== completion.version :
				completion.status === "absent" && version !== null;
			const originalChanged = original !== undefined && (original?.key ?? null) !== originalKey;
			const retiredOriginal = originalChanged ? originalReference(originalKey) : null;
			return { changed: thumbnailChanged || originalChanged, ...(retiredOriginal ? { retiredOriginal } : {}) };
		}, queryTimeout));
	}

	public async prune(instance: string): Promise<number> {
		return withDatabaseTenant(instance, async () => {
			const bytesRemoved = await this.database.$executeRawUnsafe(
				`UPDATE ${this.tables.avatars} SET hard_expires_at = NULL, image_version = NULL, image_bytes = NULL
				WHERE instance = ? AND hard_expires_at <= UTC_TIMESTAMP(3) LIMIT 250`, instance
			);
			const metadataRemoved = await this.database.$executeRawUnsafe(
				`DELETE FROM ${this.tables.avatars} WHERE instance = ?
				AND original_key IS NULL
				AND updated_at < TIMESTAMPADD(DAY, -${RETAIN_METADATA_DAYS}, UTC_TIMESTAMP(3)) LIMIT 250`, instance
			);
			return bytesRemoved + metadataRemoved;
		});
	}
}
