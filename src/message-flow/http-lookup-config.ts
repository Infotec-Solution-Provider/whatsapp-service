import type { JsonScalar } from "../services/message-flow-http-integrations";
import { flowFieldCatalog } from "./field-catalog";
import { parseResponseContract, type ResponseContract } from "./response-contract";

export const HTTP_LOOKUP_OPERATION = "httpLookup";

type Binding = { kind: "literal"; value: JsonScalar } | { kind: "field"; path: string };
export type FlowHttpLookup = (
	stepNumber: number, integrationId: number, parameters: Record<string, JsonScalar>, signal: AbortSignal
) => Promise<unknown>;

const forbidden = new Set(["__proto__", "prototype", "constructor"]);
const reserved = new Set([...forbidden, "contact", "message", "logger", "instance", "sectorId", "customer", "legacyCampaignType", "legacySchedule"]);
const scalarPaths = new Set(flowFieldCatalog.filter(
	field => ["integer", "number", "boolean", "string"].includes(field.type)
).map(field => field.path));

export function isHttpLookupStep(step: { type: string; config?: unknown }): boolean {
	return step.type === "QUERY" && isRecord(step.config) && step.config["operation"] === HTTP_LOOKUP_OPERATION;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isHttpParameterValue(value: unknown): value is JsonScalar {
	return typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value));
}

export function ownFlowValue(value: unknown, parts: string[]): unknown {
	for (const part of parts) {
		if (forbidden.has(part) || value === null || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
		value = (value as Record<string, unknown>)[part];
	}
	return value;
}

export function parseHttpLookupConfig(config: Record<string, unknown>): {
	integrationId: number;
	storeAs: string;
	bindings: Record<string, Binding>;
	responseContract?: ResponseContract;
} {
	const integrationId = config["integrationId"];
	const storeAs = config["storeAs"];
	const rawBindings = config["bindings"];
	if (typeof integrationId !== "number" || !Number.isSafeInteger(integrationId) || integrationId <= 0 || integrationId > 2147483647) {
		throw Error("Selecione uma integração HTTP.");
	}
	if (typeof storeAs !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(storeAs) || reserved.has(storeAs)) {
		throw Error("Informe um nome válido para a variável de resposta.");
	}
	if (!isRecord(rawBindings) || Object.keys(rawBindings).length > 32) throw Error("Confira os parâmetros da consulta HTTP.");
	const bindings: Record<string, Binding> = Object.create(null);
	for (const [name, binding] of Object.entries(rawBindings)) {
		if (!/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) || forbidden.has(name) || !isRecord(binding)) {
			throw Error("Informe um parâmetro válido para a consulta HTTP.");
		}
		const kind = binding["kind"];
		const path = binding["path"];
		const value = binding["value"];
		if (kind === "field" && typeof path === "string" && scalarPaths.has(path)) bindings[name] = { kind, path };
		else if (kind === "literal" && isHttpParameterValue(value)) bindings[name] = { kind, value };
		else throw Error("Escolha um campo nativo ou informe um valor fixo para o parâmetro HTTP.");
	}
	const responseContract = config["responseContract"];
	return { integrationId, storeAs, bindings,
		...(responseContract !== undefined && { responseContract: parseResponseContract(responseContract) }) };
}
