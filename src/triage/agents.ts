import axios from "axios";
import parameters from "../services/parameters.service";
import { buildInternalServiceHeaders, getAiApiUrl } from "../utils/ai-agent-request";
import { withDatabaseTenant } from "../utils/database-tenant-context";
import type { NamedResource } from "./access";
import { isTriageAgentId } from "./definition";

interface TriageAgentCatalog {
	enabled: boolean;
	agents: NamedResource[];
}

export class TriageAgentsUnavailable extends Error {
	constructor() {
		super("Não foi possível consultar os agentes de IA. Tente novamente.");
	}
}

export async function listTriageAiAgents(
	instance: string,
	options?: { chatId?: number; agentId?: number }
): Promise<TriageAgentCatalog> {
	try {
		const rows = await withDatabaseTenant(instance, () => parameters.getInstanceParams(instance));
		const flags = Object.fromEntries(
			rows.filter((row) => row.userId === null && row.sectorId === null).map((row) => [row.key, row.value])
		);
		if (flags["feature_ai_enabled"] !== "true" || flags["feature_ai_agents_enabled"] !== "true") {
			return { enabled: false, agents: [] };
		}
		const headers = buildInternalServiceHeaders();
		if (Object.keys(headers).length === 0) throw new TriageAgentsUnavailable();
		const response = await axios.get<{ data?: Partial<TriageAgentCatalog> }>(
			getAiApiUrl() + "/api/ai/internal/triage/agents",
			{ headers, params: { instance, ...options }, timeout: 3000 }
		);
		const catalog = response.data.data;
		if (typeof catalog?.enabled !== "boolean" || !Array.isArray(catalog.agents) ||
			!catalog.agents.every((agent) => isTriageAgentId(agent?.id) && typeof agent.name === "string")) {
			throw new TriageAgentsUnavailable();
		}
		const agents = catalog.enabled ? catalog.agents.map(({ id, name }) => ({ id, name })) : [];
		agents.sort((a, b) => a.name.localeCompare(b.name, "pt-BR") || a.id - b.id);
		return { enabled: catalog.enabled, agents };
	} catch {
		// An Axios error may include internal headers and must stay out of the HTTP error body.
		throw new TriageAgentsUnavailable();
	}
}
