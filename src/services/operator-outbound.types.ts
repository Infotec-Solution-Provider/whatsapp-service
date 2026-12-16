import type { OperatorOutboundSend, Prisma, WppMessage } from "@prisma/client";
import type { SendFailureCategory } from "../utils/send-failure-category";

export class OperatorOutboundRequestError extends Error {
	constructor(message: string, public readonly statusCode: 400 | 409) {
		super(message);
		this.name = "OperatorOutboundRequestError";
	}
}

export interface OperatorOutboundScope {
	instance: string;
	userId: number;
}

export interface OperatorOutboundEnqueueInput extends OperatorOutboundScope {
	clientId: number;
	idempotencyKey: string;
	payloadHash: string;
	message: Prisma.WppMessageUncheckedCreateInput;
	payload: Prisma.InputJsonObject;
	deliveryMode: "REMOTE" | "DIRECT";
	/** An approved send can require its scope to still match under the enqueue transaction. */
	validateBeforeEnqueue?: (tx: Prisma.TransactionClient) => Promise<void>;
}

export type OperatorOutboundItem = OperatorOutboundSend & { message: WppMessage };

export interface OperatorOutboundRecord {
	job: OperatorOutboundSend;
	message: WppMessage;
}

export type OperatorOutboundEnqueueResult = OperatorOutboundRecord & { created: boolean };

export interface OperatorOutboundDeliveryResult {
	status: "PENDING" | "SENT" | "FAILED" | "UNKNOWN";
	remoteJobId?: string;
	result?: Partial<WppMessage>;
	error?: string;
	failureCategory?: SendFailureCategory;
}

export interface OperatorOutboundHandler {
	/** Returning false defers work before entering a provider; no attempt is recorded. */
	preflight?(item: OperatorOutboundItem): Promise<boolean>;
	deliver(item: OperatorOutboundItem): Promise<OperatorOutboundDeliveryResult>;
	/** Read-only lookup of an already known remote job. Must never dispatch. */
	reconcile?(item: OperatorOutboundItem): Promise<OperatorOutboundDeliveryResult>;
	onMessage(message: WppMessage, payload: Prisma.JsonValue): Promise<void>;
	/** Database-only effects, committed atomically with SENT. Must be idempotent. */
	finalize?(tx: Prisma.TransactionClient, message: WppMessage, payload: Prisma.JsonValue): Promise<void>;
}

export interface OperatorOutboundRepository {
	enqueue(input: OperatorOutboundEnqueueInput): Promise<OperatorOutboundEnqueueResult>;
	lookup(scope: OperatorOutboundScope, key: string): Promise<OperatorOutboundRecord | null>;
	recoverExpired(now: Date): Promise<void>;
	candidates(now: Date, limit: number): Promise<string[]>;
	claim(id: string, token: string, now: Date, lockedUntil: Date): Promise<OperatorOutboundItem | null>;
	markAttemptStarted(id: string, token: string, now: Date): Promise<boolean>;
	renew(id: string, token: string, now: Date, lockedUntil: Date): Promise<void>;
	recordOutcome(id: string, token: string, outcome: OperatorOutboundDeliveryResult): Promise<boolean>;
	defer(id: string, token: string, outcome: OperatorOutboundDeliveryResult, nextAttemptAt: Date): Promise<void>;
	deferBeforeAttempt(id: string, token: string, nextAttemptAt: Date): Promise<void>;
	complete(id: string, token: string, finalize: OperatorOutboundHandler["finalize"]): Promise<void>;
	notificationCandidates(now: Date, limit: number): Promise<string[]>;
	claimNotification(id: string, token: string, now: Date, lockedUntil: Date): Promise<OperatorOutboundItem | null>;
	finishNotification(id: string, token: string, success: boolean, nextAttemptAt: Date): Promise<void>;
	reconciliationCandidates(now: Date, since: Date, limit: number): Promise<string[]>;
	claimReconciliation(id: string, token: string, now: Date, since: Date, lockedUntil: Date, nextAttemptAt: Date): Promise<OperatorOutboundItem | null>;
	completeReconciliation(id: string, token: string, now: Date, outcome: OperatorOutboundDeliveryResult, finalize: OperatorOutboundHandler["finalize"]): Promise<boolean>;
	releaseReconciliation(id: string, token: string): Promise<void>;
}

export function assertOperatorOutboundReplay(
	existing: Pick<OperatorOutboundSend, "payloadHash" | "clientId" | "deliveryMode">,
	input: Pick<OperatorOutboundEnqueueInput, "payloadHash" | "clientId" | "deliveryMode">,
): void {
	if (existing.payloadHash !== input.payloadHash || existing.clientId !== input.clientId || existing.deliveryMode !== input.deliveryMode) {
		throw new OperatorOutboundRequestError("Esta chave de envio já foi utilizada com outro conteúdo ou canal.", 409);
	}
}
