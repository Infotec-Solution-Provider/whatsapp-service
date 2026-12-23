import { createHash } from "node:crypto";
import type { SessionData } from "../sdk-local/types/auth.types";
import { MetaGraphError, type MetaManagementGraph, type MetaTemplate, type MetaTemplateFilters } from "./meta-management.graph";
import type { parseTemplateAction } from "./meta-management.validation";
import { loadArchiveState, removeArchive, saveArchive } from "./meta-template-archive.service";
import { findTemplateDependencies } from "./meta-template-dependencies.service";

type ActionInput = ReturnType<typeof parseTemplateAction>;
type Account = {
	graph: MetaManagementGraph;
	accountId: string;
	channels: { id: number; name: string; phone: string | null }[];
	pricingOnly: boolean;
};

function changed(): never {
	throw new MetaGraphError(409, "META_TEMPLATE_CHANGED", "A versão ou seus vínculos mudaram. Atualize a lista e confira novamente.");
}

export async function managedTemplates(instance: string, accountId: string, graph: MetaManagementGraph, filters: MetaTemplateFilters) {
	const { local, meta } = await loadArchiveState(instance, accountId);
	const archived = filters.view === "archived" || (!filters.view && filters.status === "ARCHIVED");
	// The default endpoint may omit archived templates. Read local and provider
	// archives separately, assigning a version in both to the provider pass only.
	let provider = archived && (filters.status === "ARCHIVED" || !local.size || !!filters.after?.startsWith("meta:"));
	let after = archived ? filters.after?.replace(/^(meta|local):/, "") || undefined : filters.after;
	const seen = new Set<string>();
	const templates: Array<MetaTemplate & { localArchivedAt: string | null; metaArchivedAt: string | null }> = [];
	let nextCursor: string | null = null;
	do {
		if (provider && filters.status && filters.status !== "ARCHIVED") break;
		const key = (provider ? "meta:" : "local:") + (after ?? "");
		if (seen.has(key) || seen.size >= 100) throw new MetaGraphError(502, "META_INVALID_RESPONSE", "A paginação da Meta é inválida.");
		seen.add(key);
		const page = await graph.listTemplates(accountId, {
			...(filters.language ? { language: filters.language } : {}),
			...(after ? { after } : {}),
			...(provider ? { status: "ARCHIVED" } : filters.status ? { status: filters.status } : {})
		});
		for (const item of page.templates) {
			const onMeta = item.status === "ARCHIVED";
			if (onMeta !== provider || (!onMeta && archived !== local.has(item.id))) continue;
			if (filters.status && item.status !== filters.status) continue;
			templates.push({
				...item, localArchivedAt: local.get(item.id)?.archivedAt ?? null,
				metaArchivedAt: onMeta ? meta.get(item.id) ?? null : null
			});
		}
		after = page.nextCursor ?? undefined;
		if (!after && archived && !provider && !filters.status) {
			provider = true;
			continue;
		}
		if (!after) break;
		if (templates.length) {
			nextCursor = (archived ? provider ? "meta:" : "local:" : "") + (after ?? "");
			break;
		}
	} while (true);
	return { templates, nextCursor };
}

export async function templateImpact(session: SessionData, account: Account, input: ActionInput, authorization?: string) {
	const { instance, userId } = session;
	const { accountId, graph, channels, pricingOnly } = account;
	const { action, name, language, templateId } = input;
	if (pricingOnly && action !== "archive-local" && action !== "restore-local") {
		throw new MetaGraphError(403, "META_TEMPLATE_READ_ONLY", "O canal permite apenas organização local dos templates.");
	}
	const template = await graph.findAccountTemplate(accountId, templateId, name, language);
	const { local } = await loadArchiveState(instance, accountId);
	const localAt = local.get(templateId)?.archivedAt;
	if (["DELETED", "PENDING_DELETION"].includes(template.status)
		|| (action === "archive-local" && localAt)
		|| (action === "restore-local" && !localAt)
		|| (action === "archive-meta" && !["APPROVED", "REJECTED"].includes(template.status))
		|| (action === "restore-meta" && template.status !== "ARCHIVED")
		|| (action === "delete" && template.status === "DISABLED")) changed();
	const { confirmed, possible } = action === "archive-meta" || action === "delete"
		? await findTemplateDependencies(instance, accountId, channels.map(c => c.id), template, authorization)
		: { confirmed: [], possible: [] };
	const impact = { accountId, channels, confirmed: confirmed.sort(), possible: possible.sort() };
	const confirmation = createHash("sha256").update(JSON.stringify({ instance, userId, action, template, localAt, impact })).digest("hex");
	return { ...impact, confirmation };
}

export async function applyTemplateAction(session: SessionData, account: Account, input: ActionInput, authorization?: string) {
	const { instance, userId } = session;
	const { graph, accountId } = account;
	const { action, templateId, name, language } = input;
	if (!input.confirmation) changed();
	const impact = await templateImpact(session, account, input, authorization);
	if (impact.confirmed.length) throw new MetaGraphError(409, "META_TEMPLATE_IN_USE", "Desvincule o template das automações antes de prosseguir.");
	if (impact.confirmation !== input.confirmation) changed();
	if (impact.possible.length && !input.acceptPossible) {
		throw new MetaGraphError(409, "META_TEMPLATE_CONFIRM_USAGE", "Confirme que verificou os possíveis vínculos antes de prosseguir.");
	}
	const version = { id: templateId, name, language };
	if (action === "archive-local") return saveArchive(instance, accountId, version, "local", userId);
	if (action === "restore-local") return removeArchive(instance, accountId, templateId, "local");
	if (action === "delete") await graph.deleteTemplate(accountId, templateId, name);
	else await graph.changeTemplateArchive(accountId, templateId, action === "archive-meta");
	try {
		if (action === "archive-meta") await saveArchive(instance, accountId, version, "meta", userId);
		else await removeArchive(instance, accountId, templateId, action === "delete" ? "both" : "meta");
	} catch {
		throw new MetaGraphError(502, "META_REFRESH_REQUIRED", "A Meta confirmou a ação. Atualize a lista para conferir o registro local.");
	}
}
