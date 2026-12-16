import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { tenantSqlEnabled } from "../../tenant-sql/registry";
import { withDatabaseTenant } from "../../utils/database-tenant-context";
import { type RemoteChannelScope } from "../whatsapp-control.service";
import database, { type DatabaseClient } from "../prisma.service";
import { findMergedContactAddresses, lockContactIdentities } from "../contact-identity-lock";
import {
	CONTACT_IMPORT_PROBLEMS, type ContactImportProblem, type ContactImportRun,
	type ContactImportState, type ContactImportTotals, type ContactPage, type ImportedContact
} from "./contact-import.contract";

type SqlInteger = number | bigint;
type RunRow = {
	instance: string;
	client_id: number;
	run_id: string;
	actor_id: number;
	sector_id: number;
	host_key: string;
	status: ContactImportState;
	session_id: string | null;
	source_account: string | null;
	next_cursor: string | null;
	scanned: SqlInteger;
	created: SqlInteger;
	existing: SqlInteger;
	skipped: SqlInteger;
	attempts: SqlInteger;
	lease_token: string | null;
	error_code: ContactImportProblem | null;
	created_at: Date | string;
	updated_at: Date | string;
};
export type ContactImportJob = {
	scope: RemoteChannelScope;
	clientId: number;
	runId: string;
	hostKey: string;
	sessionId: string | null;
	sourceAccount: string | null;
	cursor: string | null;
	attempts: number;
	leaseToken: string;
};

function isoDate(value: Date | string): string {
	return value instanceof Date ? value.toISOString() : new Date(value.replace(" ", "T") + (value.endsWith("Z") ? "" : "Z")).toISOString();
}

function runResponse(row: RunRow): ContactImportRun {
	const { scanned, created, existing, skipped } = row;
	return {
		id: row.run_id, state: row.status,
		totals: { scanned: Number(scanned), created: Number(created), existing: Number(existing), skipped: Number(skipped) },
		createdAt: isoDate(row.created_at), updatedAt: isoDate(row.updated_at),
		error: row.error_code ? CONTACT_IMPORT_PROBLEMS[row.error_code] ?? CONTACT_IMPORT_PROBLEMS.storage : null
	};
}

function identityWhere(instance: string, phones: string[], whatsappIds: string[]): Prisma.WppContactWhereInput {
	return { instance, OR: [{ phone: { in: phones } }, { whatsappId: { in: whatsappIds } }] };
}

function isUniqueConflict(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "P2002";
}

export async function insertNewContacts(tx: Prisma.TransactionClient, instance: string, sectorIds: number[],
	contacts: ContactPage["contacts"]): Promise<ContactImportTotals> {
	const entries = contacts.filter((entry): entry is ImportedContact => entry !== null);
	const totals: ContactImportTotals = { scanned: contacts.length, created: 0, existing: 0, skipped: contacts.length - entries.length };
	if (!entries.length) return totals;
	const unique = (values: string[]) => [...new Set(values)];
	const phones = unique(entries.flatMap(entry => entry.phones));
	const whatsappIds = unique(entries.flatMap(entry => entry.whatsappIds));
	await lockContactIdentities(tx, instance, phones, whatsappIds, true);
	const candidates = await tx.wppContact.findMany({
		where: identityWhere(instance, phones, whatsappIds),
		select: { phone: true, whatsappId: true }
	});
	const knownPhones = new Set(candidates.map((candidate) => candidate.phone));
	const knownIds = new Set(candidates.map((candidate) => candidate.whatsappId));
	for (const alias of await findMergedContactAddresses(tx, instance, phones, whatsappIds)) {
		if (alias.source_phone) knownPhones.add(alias.source_phone);
		if (alias.source_whatsapp_id) knownIds.add(alias.source_whatsapp_id);
	}
	for (const entry of entries) {
		const { name, phone, whatsappId, phones, whatsappIds } = entry;
		if (phones.some((value) => knownPhones.has(value)) || whatsappIds.some((value) => knownIds.has(value))) {
			totals.existing++;
			continue;
		}
		let id: number;
		try {
			({ id } = await tx.wppContact.create({ data: { instance, name, phone, whatsappId }, select: { id: true } }));
		} catch (error) {
			if (!isUniqueConflict(error) || !await tx.wppContact.findFirst({
				where: identityWhere(instance, phones, whatsappIds), select: { id: true }
			})) throw error;
			totals.existing++;
			continue;
		}
		if (sectorIds.length) {
			await tx.wppContactSector.createMany({ data: sectorIds.map((sectorId) => ({ contactId: id, sectorId })) });
		}
		for (const value of phones) knownPhones.add(value);
		for (const value of whatsappIds) knownIds.add(value);
		totals.created++;
	}
	return totals;
}

const options = { isolationLevel: "ReadCommitted", maxWait: 1500, timeout: 15_000 } as const;
const leased = "instance = ? AND client_id = ? AND run_id = ? AND lease_token = ? AND status = 'RUNNING' AND lease_until > UTC_TIMESTAMP(3)";
const leaseParams = (job: ContactImportJob) => [job.scope.instance, job.clientId, job.runId, job.leaseToken] as const;
const runnable = "status IN ('PENDING', 'RUNNING') AND retry_at <= UTC_TIMESTAMP(3) AND (lease_until IS NULL OR lease_until <= UTC_TIMESTAMP(3))";
const LEASE_MS = 30_000;

export function missingContactImportTable(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const value = error as { code?: string; errno?: number; meta?: { code?: string | number } };
	return value.code === "ER_NO_SUCH_TABLE" || value.errno === 1146 ||
		(value.code === "P2010" && String(value.meta?.code) === "1146");
}

export class MysqlContactImportRepository {
	private readonly table: string;

	constructor(private readonly db: DatabaseClient = database, tenantSql = tenantSqlEnabled()) {
		this.table = tenantSql ? "wpp_runtime_whatsapp_contact_import_runs" : "whatsapp_contact_import_runs";
	}

	public async read(instance: string, clientId: number): Promise<ContactImportRun | null> {
		const rows = await withDatabaseTenant(instance, () => this.db.$queryRawUnsafe<RunRow[]>(
			`SELECT * FROM ${this.table} WHERE instance = ? AND client_id = ?`, instance, clientId));
		return rows[0] ? runResponse(rows[0]) : null;
	}

	public async enqueue(scope: RemoteChannelScope, clientId: number, hostKey: string): Promise<ContactImportRun> {
		const runId = randomUUID();
		return withDatabaseTenant(scope.instance, () => this.db.$transaction(async (tx) => {
			await tx.$executeRawUnsafe(`INSERT INTO ${this.table}
				(instance, client_id, run_id, actor_id, sector_id, host_key, status, retry_at, created_at, updated_at)
				VALUES (?, ?, ?, ?, ?, ?, 'PENDING', UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), UTC_TIMESTAMP(3))
				ON DUPLICATE KEY UPDATE client_id = client_id`, scope.instance, clientId, runId, scope.userId, scope.sectorId || 0, hostKey);
			await tx.$executeRawUnsafe(`UPDATE ${this.table} SET run_id = ?, actor_id = ?, sector_id = ?, host_key = ?, status = 'PENDING',
				session_id = NULL, source_account = NULL, next_cursor = NULL, scanned = 0, created = 0,
				existing = 0, skipped = 0, attempts = 0, retry_at = UTC_TIMESTAMP(3), lease_until = NULL,
				lease_token = NULL, error_code = NULL, created_at = UTC_TIMESTAMP(3), updated_at = UTC_TIMESTAMP(3)
				WHERE instance = ? AND client_id = ? AND status IN ('COMPLETED', 'FAILED')`,
				runId, scope.userId, scope.sectorId || 0, hostKey, scope.instance, clientId);
			const [row] = await tx.$queryRawUnsafe<RunRow[]>(`SELECT * FROM ${this.table} WHERE instance = ? AND client_id = ?`,
				scope.instance, clientId);
			if (!row) throw new Error("CONTACT_IMPORT_RUN_NOT_FOUND");
			return runResponse(row);
		}, options));
	}

	public async dueCentralInstances(): Promise<string[]> {
		const rows = await this.db.$queryRawUnsafe<Array<{ instance: string }>>(
			`SELECT instance FROM ${this.table} WHERE ${runnable} GROUP BY instance ORDER BY MIN(updated_at) LIMIT 10`);
		return rows.map((row) => row.instance);
	}

	public async claim(instance: string): Promise<ContactImportJob | null> {
		return withDatabaseTenant(instance, () => this.db.$transaction(async (tx) => {
			const [row] = await tx.$queryRawUnsafe<RunRow[]>(
				`SELECT * FROM ${this.table} WHERE instance = ? AND ${runnable} ORDER BY updated_at, client_id LIMIT 1 FOR UPDATE`, instance);
			if (!row) return null;
			const leaseToken = randomUUID();
			await tx.$executeRawUnsafe(`UPDATE ${this.table} SET status = 'RUNNING', lease_token = ?,
				lease_until = TIMESTAMPADD(MICROSECOND, ?, UTC_TIMESTAMP(3)), updated_at = UTC_TIMESTAMP(3)
				WHERE instance = ? AND client_id = ?`, leaseToken, LEASE_MS * 1000, instance, row.client_id);
			return {
				scope: { instance, sectorId: Number(row.sector_id), userId: Number(row.actor_id) },
				clientId: Number(row.client_id), runId: row.run_id, hostKey: row.host_key, sessionId: row.session_id,
				sourceAccount: row.source_account, cursor: row.next_cursor, attempts: Number(row.attempts), leaseToken
			};
		}, options));
	}

	public async writePage(job: ContactImportJob, page: ContactPage,
		resolveSectors: (tx: Prisma.TransactionClient) => Promise<number[]>): Promise<void> {
		await withDatabaseTenant(job.scope.instance, () => this.db.$transaction(async (tx) => {
			const [owned] = await tx.$queryRawUnsafe<Array<{ run_id: string }>>(
				`SELECT run_id FROM ${this.table} WHERE ${leased} FOR UPDATE`, ...leaseParams(job));
			if (!owned) return;
			const sectors = await resolveSectors(tx);
			const totals = await insertNewContacts(tx, job.scope.instance, sectors, page.contacts);
			const state: ContactImportState = page.nextCursor ? "RUNNING" : "COMPLETED";
			const count = await tx.$executeRawUnsafe(`UPDATE ${this.table} SET status = ?, session_id = ?, source_account = ?,
				next_cursor = ?, scanned = scanned + ?, created = created + ?, existing = existing + ?,
				skipped = skipped + ?, attempts = 0, retry_at = UTC_TIMESTAMP(3), lease_token = NULL,
				lease_until = NULL, error_code = NULL, updated_at = UTC_TIMESTAMP(3) WHERE ${leased}`,
				state, page.nextCursor ? page.sessionId : null, page.nextCursor ? page.sourceAccount : null,
				page.nextCursor, totals.scanned, totals.created, totals.existing, totals.skipped, ...leaseParams(job));
			if (count !== 1) throw new Error("CONTACT_IMPORT_LEASE_EXPIRED");
		}, { ...options, isolationLevel: "Serializable" }));
	}

	public async fail(job: ContactImportJob, error: ContactImportProblem, retry: boolean): Promise<void> {
		await withDatabaseTenant(job.scope.instance, () => this.db.$executeRawUnsafe(`UPDATE ${this.table}
			SET status = ?, attempts = attempts + 1, error_code = ?, lease_token = NULL, lease_until = NULL,
			session_id = ?, source_account = ?, next_cursor = ?,
			retry_at = TIMESTAMPADD(SECOND, ?, UTC_TIMESTAMP(3)), updated_at = UTC_TIMESTAMP(3) WHERE ${leased}`,
			retry ? "PENDING" : "FAILED", retry ? null : error, retry ? job.sessionId : null,
			retry ? job.sourceAccount : null, retry ? job.cursor : null, retry ? 10 : 0, ...leaseParams(job)));
	}
}
