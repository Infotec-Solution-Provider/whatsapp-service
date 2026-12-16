import assert from "node:assert/strict";
import { test } from "node:test";
import axios, { type AxiosRequestConfig } from "axios";
import parameters from "../services/parameters.service";
import { currentDatabaseTenant } from "../utils/database-tenant-context";
import { listTriageAiAgents, TriageAgentsUnavailable } from "./agents";

test("consulta IA só com as duas flags da empresa e retorna apenas os dados do seletor", async (context) => {
	const tokenBefore = process.env["INTERNAL_SERVICE_TOKEN"];
	context.after(() => {
		if (tokenBefore === undefined) delete process.env["INTERNAL_SERVICE_TOKEN"];
		else process.env["INTERNAL_SERVICE_TOKEN"] = tokenBefore;
	});
	process.env["INTERNAL_SERVICE_TOKEN"] = "token-fixture";
	const flag = (key: string, value: string, sectorId: number | null = null) => ({ key, value, sectorId, userId: null });
	let enabled = false;
	context.mock.method(parameters, "getInstanceParams", async (instance: string) => {
		assert.equal(currentDatabaseTenant(), instance);
		return [
			flag("feature_ai_enabled", "true"),
			flag("feature_ai_agents_enabled", String(enabled)),
			flag("feature_ai_agents_enabled", "true", 201)
		];
	});
	let invalid = false;
	const request = context.mock.method(axios, "get", async (url: string, config: AxiosRequestConfig) => {
		assert.ok(url.endsWith("/api/ai/internal/triage/agents"));
		assert.deepEqual(config.params, { instance: "empresa-teste", agentId: 56, chatId: 13 });
		assert.deepEqual(config.headers, { "X-Internal-Service-Token": "token-fixture" });
		return { data: { data: { enabled: true, agents: [
			{ id: invalid ? "56" : 56, name: "Apoio", systemPrompt: "Não expor" }
		] } } };
	});
	const options = { agentId: 56, chatId: 13 };
	assert.deepEqual(await listTriageAiAgents("empresa-teste", options), { enabled: false, agents: [] });
	assert.equal(request.mock.callCount(), 0);
	enabled = true;
	assert.deepEqual(await listTriageAiAgents("empresa-teste", options), {
		enabled: true, agents: [{ id: 56, name: "Apoio" }]
	});
	invalid = true;
	await assert.rejects(listTriageAiAgents("empresa-teste", options), TriageAgentsUnavailable);
	delete process.env["INTERNAL_SERVICE_TOKEN"];
	await assert.rejects(listTriageAiAgents("empresa-teste", options), TriageAgentsUnavailable);
	assert.equal(request.mock.callCount(), 2);
});
