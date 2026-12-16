import { BadRequestError } from "@rgranatodutra/http-errors";

const salesStages = ["repurchase", "inactive_90d", "first_purchase"] as const;
type SalesStage = typeof salesStages[number];
export interface ContactSalesFilters { mineOnly: boolean; stage?: SalesStage }

export function parseContactSalesFilters(query: Record<string, unknown>): ContactSalesFilters | undefined {
	const { mineOnly, salesStage } = query;
	if (mineOnly !== undefined && mineOnly !== "true" && mineOnly !== "false") {
		throw new BadRequestError("Filtro de fidelização inválido.");
	}
	if (salesStage !== undefined && !salesStages.includes(salesStage as SalesStage)) {
		throw new BadRequestError("Filtro de venda inválido.");
	}
	if ((salesStage && ["purchaseStatus", "purchaseFrom", "purchaseTo"].some(key => query[key] !== undefined)) ||
		(mineOnly === "true" && query["loyaltyOperatorIds"] !== undefined)) {
		throw new BadRequestError("Os filtros de venda já definem esses critérios.");
	}
	if (mineOnly !== "true" && salesStage === undefined) return undefined;
	return { mineOnly: mineOnly === "true", ...(salesStage !== undefined ? { stage: salesStage as SalesStage } : {}) };
}
