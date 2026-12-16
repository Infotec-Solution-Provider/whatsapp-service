import { Prisma, WppMessage } from "@prisma/client";
import prismaService, { type DatabaseClient } from "./prisma.service";
import { tenantSqlEnabled } from "../tenant-sql/registry";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import { operatorPauseAdmission } from "./operator-pause-admission";
import {
	assertOperatorOutboundReplay,
	OperatorOutboundDeliveryResult,
	OperatorOutboundEnqueueInput,
	OperatorOutboundEnqueueResult,
	OperatorOutboundHandler,
	OperatorOutboundRepository,
	OperatorOutboundScope,
} from "./operator-outbound.types";

const TERMINAL_STATES = ["SENT", "FAILED", "UNKNOWN"] as const;
const CONFIRMED_MESSAGE_STATES = ["SENT", "RECEIVED", "READ", "DOWNLOADED", "REVOKED"] as const;

function json(value: unknown): Prisma.InputJsonValue {
	return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}

/** Accept provider IDs and the WABA text conversion verified by the delivery handler. */
export function operatorOutboundProviderFields(result: Partial<WppMessage> | undefined): Prisma.WppMessageUncheckedUpdateInput {
	if (!result) return {};
	const patch: Prisma.WppMessageUncheckedUpdateInput = {};
	for (const key of ["wwebjsId", "wwebjsIdStanza", "wabaId", "gupshupId", "gupshupRequestId"] as const) {
		const value = result[key];
		if (typeof value === "string" && value) patch[key] = value;
	}
	if (patch.wabaId && result.type === "text" && result.fileId === null && typeof result.body === "string") {
		Object.assign(patch, { type: "text", body: result.body, fileId: null, fileName: null, fileType: null, fileSize: null });
	}
	return patch;
}

export default class PrismaOperatorOutboundRepository implements OperatorOutboundRepository {
	constructor(private readonly db: DatabaseClient = prismaService) {}

	async lookup(scope: OperatorOutboundScope, key: string) {
		const item = await this.db.operatorOutboundSend.findUnique({
			where: { instance_userId_idempotencyKey: { instance: scope.instance, userId: scope.userId, idempotencyKey: key } },
			include: { message: true },
		});
		if (!item) return null;
		const { message, ...job } = item;
		return { message, job };
	}

	async enqueue(input: OperatorOutboundEnqueueInput): Promise<OperatorOutboundEnqueueResult> {
		const existing = await this.lookup(input, input.idempotencyKey);
		if (existing) {
			assertOperatorOutboundReplay(existing.job, input);
			return { ...existing, created: false };
		}
		try {
			const create = (db: Pick<DatabaseClient, "operatorOutboundSend">) => db.operatorOutboundSend.create({
				data: {
					instance: input.instance, userId: input.userId, clientId: input.clientId,
					idempotencyKey: input.idempotencyKey, payloadHash: input.payloadHash,
					payload: input.payload, deliveryMode: input.deliveryMode,
					message: { create: {
						...input.message, instance: input.instance, userId: input.userId,
						clientId: input.clientId, status: "PENDING",
					} },
				},
				include: { message: true },
			});
			const native = tenantSqlEnabled();
			const { message, ...job } = native || input.validateBeforeEnqueue
				? await withDatabaseTenant(input.instance, () => this.db.$transaction(async tx => {
					await operatorPauseAdmission.assertSend(tx, { instance: input.instance, actorId: input.userId,
						chatId: input.message.chatId ?? null, contactId: input.message.contactId ?? null, to: input.message.to }, native);
					await input.validateBeforeEnqueue?.(tx);
					return create(tx);
				}, input.validateBeforeEnqueue ? { isolationLevel: "ReadCommitted" } : undefined))
				: await create(this.db);
			return { message, job, created: true };
		} catch (error) {
			if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== "P2002") throw error;
			// The losing transaction rolled back its message too; replay the winner.
			const raced = await this.lookup(input, input.idempotencyKey);
			if (!raced) throw error;
			assertOperatorOutboundReplay(raced.job, input);
			return { ...raced, created: false };
		}
	}

	async recoverExpired(now: Date): Promise<void> {
		const expired = await this.db.operatorOutboundSend.findMany({
			where: { status: "PROCESSING", lockedUntil: { lte: now } },
			orderBy: { lockedUntil: "asc" }, take: 100,
		});
		for (const item of expired) {
			await this.db.$transaction(async (tx) => {
				// Re-read the receipt under a row lock: an old worker may have saved a
				// confirmed result since the candidate snapshot was obtained.
				const locked = await tx.operatorOutboundSend.updateMany({
					where: { id: item.id, status: "PROCESSING", lockedBy: item.lockedBy, lockedUntil: { lte: now } },
					data: { updatedAt: now },
				});
				if (locked.count !== 1) return;
				const current = await tx.operatorOutboundSend.findUniqueOrThrow({ where: { id: item.id } });
				const unknown = current.deliveryMode === "DIRECT" && current.attemptStartedAt && !current.providerOutcome;
				await tx.operatorOutboundSend.update({
					where: { id: item.id },
					data: {
						status: "PENDING", lockedBy: null, lockedUntil: null, nextAttemptAt: now,
						...(unknown ? { providerOutcome: json({ status: "UNKNOWN", error: "Envio interrompido após registrar a tentativa; reenvio automático bloqueado." }) } : {}),
					},
				});
			});
		}
	}

	async candidates(now: Date, limit: number): Promise<string[]> {
		const rows = await this.db.operatorOutboundSend.findMany({
			where: { status: "PENDING", nextAttemptAt: { lte: now } },
			orderBy: { createdAt: "asc" }, take: limit, select: { id: true },
		});
		return rows.map((row) => row.id);
	}

	async claim(id: string, token: string, now: Date, lockedUntil: Date) {
		const updated = await this.db.operatorOutboundSend.updateMany({
			where: { id, status: "PENDING", nextAttemptAt: { lte: now } },
			data: { status: "PROCESSING", lockedBy: token, lockedUntil },
		});
		if (updated.count !== 1) return null;
		return this.db.operatorOutboundSend.findUnique({ where: { id }, include: { message: true } });
	}

	async markAttemptStarted(id: string, token: string, now: Date): Promise<boolean> {
		const owned: Prisma.OperatorOutboundSendWhereInput = {
			id, status: "PROCESSING", lockedBy: token, lockedUntil: { gt: now },
		};
		// Commit the first intent and counter together in one conditional write.
		// No interactive transaction is needed for this single-row transition.
		const first = await this.db.operatorOutboundSend.updateMany({
			where: { ...owned, attemptStartedAt: null },
			data: { attemptStartedAt: now, attemptCount: { increment: 1 } },
		});
		if (first.count === 1) return true;
		// Preserve the FIRST submission time, which bounds remote idempotency.
		// Recheck ownership in the write itself: recovery may have changed it.
		const repeated = await this.db.operatorOutboundSend.updateMany({
			where: { ...owned, attemptStartedAt: { not: null } },
			data: { attemptCount: { increment: 1 } },
		});
		return repeated.count === 1;
	}

	async renew(id: string, token: string, now: Date, lockedUntil: Date): Promise<void> {
		await this.db.operatorOutboundSend.updateMany({
			where: { id, lockedBy: token, lockedUntil: { gt: now } }, data: { lockedUntil },
		});
	}

	async recordOutcome(id: string, token: string, outcome: OperatorOutboundDeliveryResult): Promise<boolean> {
		const updated = await this.db.operatorOutboundSend.updateMany({
			where: { id, status: "PROCESSING", lockedBy: token },
			data: { providerOutcome: json(outcome), ...(outcome.remoteJobId ? { remoteJobId: outcome.remoteJobId } : {}) },
		});
		return updated.count === 1;
	}

	async defer(id: string, token: string, outcome: OperatorOutboundDeliveryResult, nextAttemptAt: Date): Promise<void> {
		await this.db.operatorOutboundSend.updateMany({
			where: { id, status: "PROCESSING", lockedBy: token, deliveryMode: "REMOTE" },
			data: {
				status: "PENDING", lockedBy: null, lockedUntil: null, nextAttemptAt,
				error: outcome.error?.slice(0, 4_000) ?? null,
				...(outcome.remoteJobId ? { remoteJobId: outcome.remoteJobId } : {}),
			},
		});
	}

	async deferBeforeAttempt(id: string, token: string, nextAttemptAt: Date): Promise<void> {
		await this.db.operatorOutboundSend.updateMany({
			where: {
				id, status: "PROCESSING", lockedBy: token,
				OR: [{ deliveryMode: "REMOTE" }, { deliveryMode: "DIRECT", attemptStartedAt: null }],
			},
			data: { status: "PENDING", lockedBy: null, lockedUntil: null, nextAttemptAt },
		});
	}

	async complete(id: string, token: string, finalize: OperatorOutboundHandler["finalize"]): Promise<void> {
		await this.db.$transaction(async (tx) => {
			// Lock job before reading its receipt; stale workers cannot finalize it.
			const owned = await tx.operatorOutboundSend.updateMany({
				where: { id, status: "PROCESSING", lockedBy: token }, data: { updatedAt: new Date() },
			});
			if (owned.count !== 1) return;
			const job = await tx.operatorOutboundSend.findUniqueOrThrow({ where: { id } });
			if (!job.providerOutcome) throw new Error("Cannot finalize without a durable provider outcome");
			const outcome = job.providerOutcome as unknown as OperatorOutboundDeliveryResult;
			if (outcome.status === "PENDING") throw new Error("A pending provider job cannot be finalized");
			await tx.wppMessage.update({ where: { id: job.messageId }, data: operatorOutboundProviderFields(outcome.result) });
			// SQL predicate uses the current row, even if an ACK arrived during this
			// transaction. Confirmed delivery/read/download/revoke never regresses.
			await tx.wppMessage.updateMany({
				where: { id: job.messageId, status: { notIn: [...CONFIRMED_MESSAGE_STATES] } },
				data: { status: outcome.status === "FAILED" ? "ERROR" : outcome.status },
			});
			const message = await tx.wppMessage.findUniqueOrThrow({ where: { id: job.messageId } });
			const confirmed = (CONFIRMED_MESSAGE_STATES as readonly string[]).includes(message.status);
			const status = confirmed ? "SENT" : outcome.status;
			if (status === "SENT" && finalize) await finalize(tx, message, job.payload);
			await tx.operatorOutboundSend.update({
				where: { id },
				data: {
					status, error: confirmed ? null : outcome.error?.slice(0, 4_000) ?? null,
					completedAt: new Date(), lockedBy: null, lockedUntil: null,
					notificationPending: true, nextAttemptAt: new Date(),
				},
			});
		});
	}

	async notificationCandidates(now: Date, limit: number): Promise<string[]> {
		const rows = await this.db.operatorOutboundSend.findMany({
			where: {
				status: { in: [...TERMINAL_STATES] }, notificationPending: true, nextAttemptAt: { lte: now },
				OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
			},
			orderBy: { nextAttemptAt: "asc" }, take: limit, select: { id: true },
		});
		return rows.map((row) => row.id);
	}

	async claimNotification(id: string, token: string, now: Date, lockedUntil: Date) {
		const claimed = await this.db.operatorOutboundSend.updateMany({
			where: {
				id, status: { in: [...TERMINAL_STATES] }, notificationPending: true, nextAttemptAt: { lte: now },
				OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
			},
			data: { lockedBy: token, lockedUntil },
		});
		if (claimed.count !== 1) return null;
		return this.db.operatorOutboundSend.findUnique({ where: { id }, include: { message: true } });
	}

	async finishNotification(id: string, token: string, success: boolean, nextAttemptAt: Date): Promise<void> {
		await this.db.operatorOutboundSend.updateMany({
			where: { id, lockedBy: token, status: { in: [...TERMINAL_STATES] } },
			data: { notificationPending: !success, lockedBy: null, lockedUntil: null, nextAttemptAt },
		});
	}

	private reconciliationWhere(now: Date, since: Date): Prisma.OperatorOutboundSendWhereInput {
		return {
			status: "UNKNOWN", deliveryMode: "REMOTE", remoteJobId: { not: null },
			notificationPending: false, completedAt: { gte: since },
			// Leading status + bounded time range use the existing queue index.
			nextAttemptAt: { gte: since, lte: now },
			OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }],
		};
	}

	async reconciliationCandidates(now: Date, since: Date, limit: number): Promise<string[]> {
		const rows = await this.db.operatorOutboundSend.findMany({
			where: this.reconciliationWhere(now, since),
			orderBy: [{ nextAttemptAt: "asc" }, { id: "asc" }], take: limit, select: { id: true },
		});
		return rows.map((row) => row.id);
	}

	async claimReconciliation(id: string, token: string, now: Date, since: Date, lockedUntil: Date, nextAttemptAt: Date) {
		const claimed = await this.db.operatorOutboundSend.updateMany({
			where: { ...this.reconciliationWhere(now, since), id },
			// UNKNOWN never becomes PENDING/PROCESSING. Persist cadence before IO:
			// a crash cannot cause immediate repeated lookups after restart.
			data: { lockedBy: token, lockedUntil, nextAttemptAt },
		});
		if (claimed.count !== 1) return null;
		return this.db.operatorOutboundSend.findUnique({ where: { id }, include: { message: true } });
	}

	async completeReconciliation(id: string, token: string, now: Date, outcome: OperatorOutboundDeliveryResult,
		finalize: OperatorOutboundHandler["finalize"]): Promise<boolean> {
		if (!outcome.remoteJobId || (outcome.status !== "SENT" && outcome.status !== "FAILED")) return false;
		const remoteJobId = outcome.remoteJobId;
		return this.db.$transaction(async (tx) => {
			const owned = await tx.operatorOutboundSend.updateMany({
				where: { id, status: "UNKNOWN", deliveryMode: "REMOTE", remoteJobId,
					lockedBy: token, lockedUntil: { gt: now }, notificationPending: false },
				data: { updatedAt: now },
			});
			if (owned.count !== 1) return false;
			const job = await tx.operatorOutboundSend.findUniqueOrThrow({ where: { id } });
			const fields = operatorOutboundProviderFields(outcome.result);
			const identities: Prisma.WppMessageWhereInput[] = [];
			for (const key of ["wwebjsId", "wwebjsIdStanza", "wabaId", "gupshupId", "gupshupRequestId"] as const) {
				const value = fields[key];
				if (typeof value === "string") identities.push({ OR: [{ [key]: null }, { [key]: value }] });
			}
			// This UPDATE locks the message before reading its status. A concurrent
			// real receipt can advance status, but cannot be overwritten/regressed.
			const scoped = await tx.wppMessage.updateMany({
				where: { id: job.messageId, instance: job.instance, clientId: job.clientId, AND: identities },
				data: { ...fields, id: job.messageId },
			});
			if (scoped.count !== 1) throw new Error("Remote reconciliation message identity mismatch");
			await tx.wppMessage.updateMany({
				where: { id: job.messageId, status: { notIn: [...CONFIRMED_MESSAGE_STATES] } },
				data: { status: outcome.status === "FAILED" ? "ERROR" : "SENT" },
			});
			const message = await tx.wppMessage.findUniqueOrThrow({ where: { id: job.messageId } });
			const confirmed = (CONFIRMED_MESSAGE_STATES as readonly string[]).includes(message.status);
			const status = confirmed ? "SENT" : "FAILED";
			if (status === "SENT" && finalize) await finalize(tx, message, job.payload);
			await tx.operatorOutboundSend.update({ where: { id }, data: {
				status, providerOutcome: json(outcome), error: confirmed ? null : outcome.error?.slice(0, 4_000) ?? null,
				completedAt: now, lockedBy: null, lockedUntil: null, notificationPending: true, nextAttemptAt: now,
			} });
			return true;
		});
	}

	async releaseReconciliation(id: string, token: string): Promise<void> {
		await this.db.operatorOutboundSend.updateMany({
			where: { id, status: "UNKNOWN", lockedBy: token }, data: { lockedBy: null, lockedUntil: null },
		});
	}
}
