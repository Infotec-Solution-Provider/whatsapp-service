import axios from "axios";
import { getAiApiUrl } from "../utils/ai-agent-request";
import { MetaGraphError } from "./meta-management.graph";
import database from "./prisma.service";

interface TemplateReference {
	id: number;
	name: string;
	templateName: string;
	templateLanguage: string | null;
	channelIds: number[] | null;
	accountId?: string | null;
	templateId?: string | null;
}

interface Target {
	id: string;
	name: string;
	language: string;
}

function validReference(value: unknown): value is TemplateReference {
	if (!value || typeof value !== "object") return false;
	const row = value as Partial<TemplateReference>;
	return Number.isSafeInteger(row.id) && typeof row.name === "string" && typeof row.templateName === "string" &&
		(row.templateLanguage === null || typeof row.templateLanguage === "string") &&
		((row.templateId == null && row.accountId == null) ||
			(typeof row.templateId === "string" && /^[1-9]\d{0,31}$/.test(row.templateId) &&
			typeof row.accountId === "string" && /^[1-9]\d{0,31}$/.test(row.accountId))) &&
		(row.channelIds === null || (Array.isArray(row.channelIds) &&
			row.channelIds.every(id => Number.isSafeInteger(id) && id > 0)));
}

// Legacy references only store the name and language. A channel known to
// belong to this WABA resolves the version. A deleted channel proves nothing.
export function classifyTemplateDependencies(template: Target, channelIds: number[], otherChannels: Set<number>,
	agents: TemplateReference[], campaigns: TemplateReference[], accountId: string) {
	const confirmed: string[] = [];
	const possible: string[] = [];
	const account = new Set(channelIds);
	function classify(label: "Agente de IA" | "Campanha", row: TemplateReference) {
		const description = `${label} #${row.id} · ${row.name.trim()}`;
		if (row.templateId) {
			if (row.accountId === accountId && row.templateId === template.id) confirmed.push(description);
			return;
		}
		if (row.templateName.trim() !== template.name) return;
		const language = row.templateLanguage?.trim();
		if (language && language !== template.language) return;
		// An existing AI session or an explicit triage hand-off can bypass
		// activation rules. Only a campaign's fixed sender excludes other accounts.
		if (label === "Campanha" && row.channelIds?.length && row.channelIds.every(id => otherChannels.has(id))) return;
		const exact = language && row.channelIds?.some(id => account.has(id));
		(exact ? confirmed : possible).push(description);
	}
	for (const row of agents) classify("Agente de IA", row);
	for (const row of campaigns) classify("Campanha", row);
	return { confirmed, possible };
}

export async function findTemplateDependencies(instance: string, accountId: string, channelIds: number[], template: Target,
	authorization?: string): Promise<{ confirmed: string[]; possible: string[] }> {
	const unavailable = () => new MetaGraphError(503, "META_DEPENDENCIES_UNAVAILABLE",
		"Não foi possível conferir os vínculos de agentes e campanhas. Tente novamente antes de retirar o template da Meta.");
	if (!authorization?.trim()) throw unavailable();
	const token = /^Bearer /i.test(authorization) ? authorization : `Bearer ${authorization}`;
	const fetchReferences = async (url: string): Promise<TemplateReference[]> => {
		const { data } = await axios.get(url, {
			headers: { Authorization: token }, params: { name: template.name }, timeout: 6000, maxRedirects: 0
		});
		if (data?.instance !== instance || !Array.isArray(data.data) || !data.data.every(validReference)) throw unavailable();
		return data.data;
	};
	try {
		const marketing = (process.env["MARKETING_API_URL"]?.trim() || "http://localhost:8007").replace(/\/+$/, "");
		const [agents, campaigns] = await Promise.all([
			fetchReferences(`${getAiApiUrl()}/api/ai/agents/template-dependencies`),
			fetchReferences(`${marketing}/api/marketing/campaigns/template-dependencies`)
		]);
		const ids = [...new Set([...agents, ...campaigns].flatMap(row => row.channelIds ?? []))];
		const channels = ids.length ? await database.wppClient.findMany({
			where: { instance, id: { in: ids } }, select: { id: true, type: true, WABAAccountId: true }
		}) : [];
		const others = new Set<number>();
		const scoped = new Set(channelIds);
		for (const channel of channels) {
			if (channel.WABAAccountId === accountId && channel.type === "WABA") scoped.add(channel.id);
			else if (!scoped.has(channel.id) && (channel.type !== "WABA" || channel.WABAAccountId)) others.add(channel.id);
		}
		return classifyTemplateDependencies(template, [...scoped], others, agents, campaigns, accountId);
	} catch {
		// Do not propagate transport details or bearer credentials to request logs.
		throw unavailable();
	}
}
