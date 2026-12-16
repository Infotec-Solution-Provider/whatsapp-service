import { Logger } from "@in.pulse-crm/utils";
import type { Prisma } from "@prisma/client";
import prismaService from "./prisma.service";

type TransferSource =
	| "manual"
	| "auto-sector"
	| "auto-operator"
	| "auto-inbound-reassignment"
	| "bot-return-previous-operator"
	| "ai-agent";

interface ChatTransferSnapshot {
	id: number;
	instance: string;
	userId: number | null;
	sectorId: number | null;
	walletId?: number | null;
}

interface RecordTransferInput {
	previousChat: ChatTransferSnapshot;
	nextChat: ChatTransferSnapshot;
	source: TransferSource;
	initiatedByUserId?: number | null;
	reason?: string | null;
}

export interface PublicTransferExportFilters {
	limit: number;
	conversationId?: number;
	transferredFrom?: Date;
	transferredTo?: Date;
	afterId?: number;
}

export interface OperatorTransferAggregateRow {
	operatorId: number | null;
	transfersSentCount: bigint | number;
	transfersReceivedCount: bigint | number;
}

const buildInClause = (field: string, ids: number[] | null) => {
	if (!ids?.length) return "";
	return ` AND ${field} IN (${ids.join(",")})`;
};

class TransferHistoryService {
	public async recordTransfer(input: RecordTransferInput) {
		try {
			await this.recordTransferInTransaction(prismaService, input);
		} catch (error) {
			const { previousChat, source } = input;
			const reason = error instanceof Error ? error.message : String(error);
			Logger.error(
				`Falha ao registrar histórico de transferência: ${reason} | instance=${previousChat.instance} | chatId=${previousChat.id} | source=${source}`,
				error instanceof Error ? error : new Error(reason)
			);
		}
	}

	public async recordTransferInTransaction(
		db: Pick<Prisma.TransactionClient, "$executeRawUnsafe">,
		{ previousChat, nextChat, source, initiatedByUserId, reason }: RecordTransferInput
	) {
		const fromUserId = previousChat.userId ?? null;
		const toUserId = nextChat.userId ?? null;
		const fromSectorId = previousChat.sectorId ?? null;
		const toSectorId = nextChat.sectorId ?? null;

		if (fromUserId === toUserId && fromSectorId === toSectorId &&
			(previousChat.walletId ?? null) === (nextChat.walletId ?? null)) {
			return;
		}

		await db.$executeRawUnsafe(
			[
				"INSERT INTO chat_transfer_history (",
				"instance, chat_id, from_user_id, to_user_id, from_sector_id, to_sector_id, initiated_by_user_id, source, reason, transferred_at",
				") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
			].join(" "),
			previousChat.instance,
			previousChat.id,
			fromUserId,
			toUserId,
			fromSectorId,
			toSectorId,
			initiatedByUserId ?? null,
			source,
			reason ?? null,
			new Date()
		);
	}

	/** Transferências estruturadas para a rota BI, paginadas por cursor (id). */
	public async exportPublicTransfers(instance: string, filters: PublicTransferExportFilters) {
		const page = await prismaService.wppChatTransferHistory.findMany({
			where: {
				instance,
				...(filters.conversationId === undefined ? {} : { chatId: filters.conversationId }),
				...(filters.transferredFrom || filters.transferredTo
					? {
							transferredAt: {
								...(filters.transferredFrom ? { gte: filters.transferredFrom } : {}),
								...(filters.transferredTo ? { lte: filters.transferredTo } : {})
							}
						}
					: {}),
				...(filters.afterId === undefined ? {} : { id: { gt: filters.afterId } })
			},
			orderBy: { id: "asc" },
			take: filters.limit + 1
		});
		const hasMore = page.length > filters.limit;
		const items = page.slice(0, filters.limit);

		return {
			items: items.map((row) => ({
				id: row.id,
				conversationId: row.chatId,
				fromUserId: row.fromUserId,
				toUserId: row.toUserId,
				fromSectorId: row.fromSectorId,
				toSectorId: row.toSectorId,
				initiatedByUserId: row.initiatedByUserId,
				source: row.source,
				transferredAt: row.transferredAt
			})),
			pagination: {
				limit: filters.limit,
				nextCursor: hasMore && items.length ? items[items.length - 1]!.id : null,
				hasMore
			}
		};
	}

	public async getOperatorTransferMetrics(
		instance: string,
		startDate: Date | null,
		endDate: Date | null,
		operatorIds: number[] | null,
		sectorIds: number[] | null
	) {
		const dateClauseParts: string[] = [];
		const dateParams: Array<string | Date> = [instance];

		if (startDate) {
			dateClauseParts.push("history.transferred_at >= ?");
			dateParams.push(startDate);
		}

		if (endDate) {
			dateClauseParts.push("history.transferred_at <= ?");
			dateParams.push(endDate);
		}

		const dateClause = dateClauseParts.length ? ` AND ${dateClauseParts.join(" AND ")}` : "";
		const sectorClause = sectorIds?.length
			? ` AND (history.from_sector_id IN (${sectorIds.join(",")}) OR history.to_sector_id IN (${sectorIds.join(",")}))`
			: "";

		const sentOperatorClause = buildInClause("history.from_user_id", operatorIds);
		const receivedOperatorClause = buildInClause("history.to_user_id", operatorIds);

		const query = `
			SELECT
				aggregated.operatorId,
				SUM(aggregated.transfersSentCount) AS transfersSentCount,
				SUM(aggregated.transfersReceivedCount) AS transfersReceivedCount
			FROM (
				SELECT
					history.from_user_id AS operatorId,
					COUNT(*) AS transfersSentCount,
					0 AS transfersReceivedCount
				FROM chat_transfer_history history
				WHERE history.instance = ?
					AND history.from_user_id IS NOT NULL
					AND history.from_user_id > 0
					${dateClause}
					${sectorClause}
					${sentOperatorClause}
				GROUP BY history.from_user_id

				UNION ALL

				SELECT
					history.to_user_id AS operatorId,
					0 AS transfersSentCount,
					COUNT(*) AS transfersReceivedCount
				FROM chat_transfer_history history
				WHERE history.instance = ?
					AND history.to_user_id IS NOT NULL
					AND history.to_user_id > 0
					${dateClause}
					${sectorClause}
					${receivedOperatorClause}
				GROUP BY history.to_user_id
			) aggregated
			GROUP BY aggregated.operatorId
		`;

		return prismaService.$queryRawUnsafe<OperatorTransferAggregateRow[]>(
			query,
			...dateParams,
			...dateParams
		);
	}
}

export default new TransferHistoryService();
