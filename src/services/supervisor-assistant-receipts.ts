import { randomUUID } from "node:crypto";
import { ConflictError, NotFoundError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import prismaService from "./prisma.service";

export type AssistantReceipt = { status: "EXECUTED" | "EXECUTING" | "UNKNOWN"; result?: Record<string, unknown> };
export type AssistantReceiptSeed = { kind: "whatsapp-text"; chatId: number; payloadHash: string };
type ReceiptRow = {
	actor_id: number;
	claim_id: string;
	request_hash: string;
	status: AssistantReceipt["status"];
	result_json: string | null;
	started_at: Date;
};

function present(row: ReceiptRow): AssistantReceipt {
	if (row.status === "EXECUTING" && Date.now() - new Date(row.started_at).getTime() >= 120_000) {
		return { status: "UNKNOWN" };
	}
	return row.status === "EXECUTED" && row.result_json
		? { status: row.status, result: JSON.parse(row.result_json) as Record<string, unknown> }
		: { status: row.status };
}

export const assistantReceipts = {
	async find(session: SessionData, operationId: string) {
		const [row] = await withDatabaseTenant(session.instance, () => prismaService.$queryRawUnsafe<ReceiptRow[]>(
			"SELECT actor_id,claim_id,request_hash,status,result_json,started_at FROM supervisor_assistant_receipts WHERE instance=? AND operation_id=?",
			session.instance, operationId
		));
		if (row && Number(row.actor_id) !== session.userId) throw new NotFoundError("Operação não encontrada.");
		return row;
	},
	present,
	async claim(session: SessionData, operationId: string, requestHash: string, revisionHash: string, activeKey: string, seed?: AssistantReceiptSeed) {
		const claimId = randomUUID();
		await withDatabaseTenant(session.instance, () => prismaService.$executeRawUnsafe(
			"INSERT INTO supervisor_assistant_receipts (instance,operation_id,actor_id,claim_id,request_hash,revision_hash,active_key,status,result_json,started_at) " +
			"VALUES (?,?,?,?,?,?,?,'EXECUTING',?,UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE operation_id=operation_id",
			session.instance, operationId, session.userId, claimId, requestHash, revisionHash, activeKey, seed ? JSON.stringify(seed) : null
		));
		const row = await this.find(session, operationId);
		if (!row || row.request_hash !== requestHash) {
			throw new ConflictError("Esta confirmação já foi usada ou há uma operação equivalente sem resultado confirmado.");
		}
		return row.claim_id === claimId ? { claimId } : { receipt: present(row) };
	},
	async complete(session: SessionData, operationId: string, claimId: string, receipt: AssistantReceipt) {
		const count = await withDatabaseTenant(session.instance, () => prismaService.$executeRawUnsafe(
			"UPDATE supervisor_assistant_receipts SET status=?, result_json=IF(?='EXECUTED',?,result_json), active_key=IF(?='EXECUTED',NULL,active_key), completed_at=UTC_TIMESTAMP() " +
			"WHERE instance=? AND operation_id=? AND actor_id=? AND claim_id=? AND status='EXECUTING'",
			receipt.status, receipt.status, receipt.result ? JSON.stringify(receipt.result) : null, receipt.status,
			session.instance, operationId, session.userId, claimId
		));
		if (count !== 1) throw new Error("SUPERVISOR_ASSISTANT_RECEIPT_NOT_UPDATED");
	}
};
