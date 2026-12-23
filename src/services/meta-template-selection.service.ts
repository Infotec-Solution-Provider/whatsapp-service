import { BadRequestError, ConflictError, InternalServerError } from "@rgranatodutra/http-errors";
import axios from "axios";
import TemplateAdapter, { type TemplateMessage, type WABATemplateMessage } from "../adapters/template.adapter";
import type { WABAMessageTemplate } from "../types/whatsapp-api.types";
import { currentDatabaseTenant } from "../utils/database-tenant-context";
import { loadLocalArchives } from "./meta-template-archive.service";

export type TemplateSelection = "manual" | "automation";

interface TemplatePage {
	data: WABAMessageTemplate[];
	paging?: { next?: string; cursors?: { after?: string } };
}

function unavailableCatalog() {
	return new InternalServerError("Não foi possível consultar os templates deste canal. Tente novamente.");
}

// Never follow the provider's paging URL. Only reuse its cursor on the original account.
async function approvedTemplates(accountId: string, token: string, name?: string) {
	const query = new URLSearchParams({ fields: "id,name,language,category,status,components", status: "APPROVED", limit: "100" });
	if (name) query.set("name", name);
	const templates = new Map<string, WABATemplateMessage>();
	const cursors = new Set<string>();
	do {
		const url = `https://graph.facebook.com/v26.0/${accountId}/message_templates?${query}`;
		const { data } = await axios.get<TemplatePage>(url, {
			headers: { Authorization: `Bearer ${token}` }, timeout: 15_000, maxRedirects: 0
		});
		if (!Array.isArray(data?.data)) throw unavailableCatalog();
		for (const raw of data.data) {
			if (raw?.status !== "APPROVED" || (name && name !== raw.name)) continue;
			if (typeof raw.id !== "string" || !/^[1-9]\d{0,31}$/.test(raw.id) || !raw.name || !raw.language || !Array.isArray(raw.components)) {
				throw unavailableCatalog();
			}
			templates.set(raw.id, TemplateAdapter.fromWABATemplate(raw));
		}
		if (!data.paging?.next) return [...templates.values()];
		const after = data.paging.cursors?.after;
		if (!after || cursors.has(after) || cursors.size >= 100) throw unavailableCatalog();
		cursors.add(after);
		query.set("after", after);
	} while (true);
}

/** The local exception applies only to server-side execution of an existing automation. */
export async function selectableWabaTemplates(
	instance: string, accountId: string, token: string, purpose: TemplateSelection, name?: string
) {
	const tenant = currentDatabaseTenant();
	if ((tenant && tenant !== instance) || !/^[1-9]\d{0,31}$/.test(accountId)) {
		throw new BadRequestError("Canal de WhatsApp indisponível para esta empresa.");
	}
	try {
		const approved = await approvedTemplates(accountId, token, name);
		if (purpose === "automation") return approved;
		const archived = await loadLocalArchives(instance, accountId);
		return approved.filter(template => !archived.has(template.raw.id));
	} catch {
		// Do not expose Axios configuration or give callers an incomplete, unfiltered list.
		throw unavailableCatalog();
	}
}

export function resolveWabaSelection(templates: WABATemplateMessage[], requested: TemplateMessage) {
	const matches = templates.filter(item => item.name === requested.name && item.language === requested.language);
	const selected = matches[0];
	// Legacy id is the template name. Only raw.id identifies the exact translation on Meta.
	if (!selected || matches.length !== 1 || (requested.raw?.id != null && requested.raw.id !== selected.raw.id)) {
		throw new ConflictError("Este template foi arquivado, alterado ou está indisponível no canal. Reabra a seleção.");
	}
	return selected;
}
