import { BadRequestError } from "@rgranatodutra/http-errors";

const salesStages = ["repurchase", "inactive_90d", "first_purchase"] as const;
type SalesStage = typeof salesStages[number];
export interface ContactSalesFilters { mineOnly: boolean; stage?: SalesStage }

const customerFields = {
	purchaseStatus: "purchaseStatus", purchaseFrom: "purchaseFrom", purchaseTo: "purchaseTo",
	registeredFrom: "registeredFrom", registeredTo: "registeredTo", campaignIds: "campaignIds",
	segmentIds: "segmentIds", loyaltyOperatorIds: "loyaltyOperatorIds",
	states: "states", cityPairs: "cityPairs", groupIds: "groupIds", originIds: "originIds",
	mediaIds: "mediaIds", unitIds: "unitIds", brandIds: "brandIds", positionIds: "positionIds",
	customerPhone: "phone", customerEmail: "email", ownerIds: "ownerIds", lastResultIds: "lastResultIds",
	neighborhood: "neighborhood", zipFrom: "zipFrom", zipTo: "zipTo", noPurchaseDays: "noPurchaseDays",
	spendMin: "spendMin", spendMax: "spendMax", ticketMin: "ticketMin", ticketMax: "ticketMax",
	ordersMin: "ordersMin", ordersMax: "ordersMax", ATIVO: "ATIVO", PESSOA: "PESSOA"
} as const;
export type ContactCrmFilters = Partial<Record<typeof customerFields[keyof typeof customerFields], string>>;

// Keep CRM phone separate from the WhatsApp number. The mandatory /matches preflight
// validates geography, signed customer codes and the other values, even for an empty page.
export function parseContactCrmFilters(query: Record<string, unknown>): ContactCrmFilters | undefined {
	const filters: ContactCrmFilters = {};
	for (const [key, target] of Object.entries(customerFields)) {
		const value = query[key];
		if (value === undefined) continue;
		if (typeof value !== "string" || !value.trim() || value.length > 1500) {
			throw new BadRequestError("Filtro de cliente inválido.");
		}
		filters[target] = value.trim();
	}
	if (!Object.keys(filters).length) return undefined;
	if (query["monitor"] === "true") throw new BadRequestError("A busca direta da Monitoria não aceita filtros de clientes.");
	return filters;
}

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
