import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { MessageFlowHttpIntegration } from "@prisma/client";
import prisma, { type DatabaseClient } from "./prisma.service";
import { createFlowHttpTransport, flowHttpUrl, type FlowHttpMethod, type FlowHttpTransport, type JsonScalar } from "./message-flow-http-transport";

export type { JsonScalar } from "./message-flow-http-transport";
export type FlowHttpAuthMode = "none" | "bearer" | "apiKey";
export interface FlowHttpParameter { name: string; required: boolean }
export interface FlowHttpIntegration {
	id: number;
	name: string;
	url: string;
	method: FlowHttpMethod;
	parameters: FlowHttpParameter[];
	authMode: FlowHttpAuthMode;
	enabled: boolean;
	hasCredential: boolean;
}

const messages = {
	INVALID: { status: 422, code: "HTTP_INTEGRATION_INVALID", message: "Confira os dados e os parâmetros da integração HTTP." },
	DENIED: { status: 422, code: "HTTP_INTEGRATION_NOT_ALLOWED", message: "O endereço e o método HTTP não estão autorizados para esta empresa." },
	DISABLED: { status: 422, code: "HTTP_INTEGRATION_DISABLED", message: "A integração HTTP está desativada." },
	MISSING: { status: 404, code: "HTTP_INTEGRATION_NOT_FOUND", message: "Integração HTTP indisponível nesta empresa." },
	UNAVAILABLE: { status: 503, code: "HTTP_INTEGRATIONS_UNAVAILABLE", message: "As integrações HTTP estão indisponíveis." },
	CREDENTIAL: { status: 422, code: "HTTP_INTEGRATION_CREDENTIAL_INVALID", message: "A credencial da integração HTTP está ausente ou indisponível." },
	REQUEST: { status: 502, code: "HTTP_INTEGRATION_REQUEST_FAILED", message: "A consulta HTTP falhou ou retornou uma resposta inválida." }
} as const;

export class FlowHttpIntegrationError extends Error {
	readonly status: number;
	readonly code: string;

	constructor(kind: keyof typeof messages) {
		const details = messages[kind];
		super(details.message);
		this.name = "FlowHttpIntegrationError";
		this.status = details.status;
		this.code = details.code;
	}
}

type Db = Pick<DatabaseClient, "messageFlowHttpIntegration">;
type Credentials = Pick<MessageFlowHttpIntegration, "instance" | "url" | "method" | "authMode">;
type KeyRing = { active: string; keys: Map<string, Buffer> };
const MAX_PARAMETERS = 32;
const inputName = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const keyName = /^[A-Za-z0-9_-]{1,32}$/;
const forbidden = new Set(["constructor", "prototype", "__proto__"]);

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsed(value: string | undefined): unknown {
	try { return value ? JSON.parse(value) : null; } catch { return null; }
}

function methodOf(value: unknown): FlowHttpMethod | undefined {
	return value === "GET" || value === "POST" ? value : undefined;
}

function authModeOf(value: unknown): FlowHttpAuthMode | undefined {
	return value === "none" || value === "bearer" || value === "apiKey" ? value : undefined;
}

const endpointKey = (method: FlowHttpMethod, url: URL) => method + " " + url.href;

function endpoints(env: NodeJS.ProcessEnv): Map<string, Set<string>> {
	const config = parsed(env["WHATSAPP_FLOW_HTTP_ALLOWED_ENDPOINTS"]);
	const result = new Map<string, Set<string>>();
	if (!record(config)) return result;
	for (const [instance, entries] of Object.entries(config)) {
		if (!instance.trim() || !Array.isArray(entries)) continue;
		const approved = new Set<string>();
		for (const entry of entries) {
			if (!record(entry)) continue;
			const method = methodOf(entry["method"]), url = flowHttpUrl(entry["url"]);
			if (method && url) approved.add(endpointKey(method, url));
		}
		if (approved.size) result.set(instance, approved);
	}
	return result;
}

function keyRing(env: NodeJS.ProcessEnv): KeyRing | null {
	const config = parsed(env["WHATSAPP_FLOW_HTTP_CREDENTIAL_KEYS"]);
	if (!record(config)) return null;
	const { active, keys } = config;
	if (typeof active !== "string" || !keyName.test(active) || !record(keys)) return null;
	const ring = new Map<string, Buffer>();
	for (const [version, key] of Object.entries(keys)) {
		if (!keyName.test(version) || typeof key !== "string" || !/^[a-f0-9]{64}$/i.test(key)) return null;
		ring.set(version, Buffer.from(key, "hex"));
	}
	return ring.has(active) ? { active, keys: ring } : null;
}

function nameOf(value: unknown): string {
	const name = typeof value === "string" ? value.trim() : "";
	if (!name || name.length > 191 || /[\u0000-\u001f\u007f]/.test(name)) throw new FlowHttpIntegrationError("INVALID");
	return name;
}

function parametersOf(value: unknown): FlowHttpParameter[] {
	const invalid = () => new FlowHttpIntegrationError("INVALID");
	if (!Array.isArray(value) || value.length > MAX_PARAMETERS) throw invalid();
	const names = new Set<string>();
	return value.map(item => {
		if (!record(item) || Object.keys(item).some(key => key !== "name" && key !== "required")) throw invalid();
		const { name, required } = item;
		if (typeof name !== "string" || !inputName.test(name) || forbidden.has(name) || names.has(name) || typeof required !== "boolean") throw invalid();
		names.add(name);
		return { name, required };
	});
}

function publicIntegration(row: MessageFlowHttpIntegration): FlowHttpIntegration {
	const authMode = authModeOf(row.authMode), method = methodOf(row.method);
	if (!authMode || !method) throw new FlowHttpIntegrationError("UNAVAILABLE");
	return {
		id: row.id, name: row.name, url: row.url, method, parameters: parametersOf(row.parameters),
		authMode, enabled: row.enabled, hasCredential: row.credential !== null
	};
}

function credentialAad(scope: Credentials) {
	return Buffer.from(JSON.stringify(["message-flow-http", scope.instance, scope.url, scope.method, scope.authMode]));
}

function supportedScalar(value: unknown): value is JsonScalar {
	return typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value)) ||
		(typeof value === "string" && value.length <= 2048);
}

function validateKeys(declared: FlowHttpParameter[], values: Record<string, unknown>) {
	const names = new Set(declared.map(parameter => parameter.name));
	if (Object.keys(values).some(name => !names.has(name)) || declared.some(parameter => parameter.required && !Object.hasOwn(values, parameter.name))) {
		throw new FlowHttpIntegrationError("INVALID");
	}
}

export class MessageFlowHttpIntegrations {
	private readonly allowed: Map<string, Set<string>>;
	private readonly keyRing: KeyRing | null;

	constructor(private readonly db: Db, env: NodeJS.ProcessEnv = process.env,
		private readonly transport: FlowHttpTransport = createFlowHttpTransport()) {
		this.allowed = endpoints(env);
		this.keyRing = keyRing(env);
	}

	availability(instance: string): boolean {
		return this.allowed.has(instance);
	}

	async list(instance: string): Promise<{ available: boolean; integrations: FlowHttpIntegration[] }> {
		if (!this.availability(instance)) return { available: false, integrations: [] };
		const rows = await this.database(() => this.db.messageFlowHttpIntegration.findMany({ where: { instance }, orderBy: [{ name: "asc" }, { id: "asc" }] }));
		return { available: true, integrations: rows.filter(row => row.instance === instance).map(publicIntegration) };
	}

	async create(instance: string, input: unknown): Promise<FlowHttpIntegration> {
		if (!record(input) || Object.keys(input).some(key => !["name", "url", "method", "parameters", "authMode", "credential"].includes(key))) {
			throw new FlowHttpIntegrationError("INVALID");
		}
		const method = methodOf(input["method"]), authMode = authModeOf(input["authMode"]);
		const url = flowHttpUrl(input["url"]);
		if (!method || !authMode || !url) throw new FlowHttpIntegrationError("INVALID");
		this.assertEndpoint(instance, method, url);
		const name = nameOf(input["name"]);
		const parameters = parametersOf(input["parameters"]);
		const scope = { instance, method, url: url.href, authMode };
		if (authMode === "none" && Object.hasOwn(input, "credential")) throw new FlowHttpIntegrationError("INVALID");
		const credential = authMode === "none" ? null : this.encrypt(input["credential"], scope);
		const row = await this.database(() => this.db.messageFlowHttpIntegration.create({
			data: { ...scope, name, parameters: parameters.map(parameter => ({ ...parameter })), credential }
		}));
		return publicIntegration(row);
	}

	async update(instance: string, id: number, input: unknown): Promise<FlowHttpIntegration> {
		if (!record(input) || !Object.keys(input).length || Object.keys(input).some(key => !["name", "enabled", "credential"].includes(key))) {
			throw new FlowHttpIntegrationError("INVALID");
		}
		const changes: { name?: string; enabled?: boolean; credential?: string } = {};
		if (Object.hasOwn(input, "name")) changes.name = nameOf(input["name"]);
		if (Object.hasOwn(input, "enabled")) {
			if (typeof input["enabled"] !== "boolean") throw new FlowHttpIntegrationError("INVALID");
			changes.enabled = input["enabled"];
		}
		const current = await this.read(instance, id);
		if (Object.hasOwn(input, "credential")) {
			if (current.authMode === "none") throw new FlowHttpIntegrationError("INVALID");
			changes.credential = this.encrypt(input["credential"], current);
		}
		if (changes.enabled === true) {
			const url = flowHttpUrl(current.url), method = methodOf(current.method);
			if (!url || !method) throw new FlowHttpIntegrationError("UNAVAILABLE");
			this.assertEndpoint(instance, method, url);
			this.authorization({ ...current, credential: changes.credential ?? current.credential });
		}
		const row = await this.database(() => this.db.messageFlowHttpIntegration.update({ where: { id, instance }, data: changes }));
		return publicIntegration(row);
	}

	async assertUsable(instance: string, id: number, bindings: unknown): Promise<void> {
		const { row, parameters } = await this.usable(instance, id);
		if (!record(bindings)) throw new FlowHttpIntegrationError("INVALID");
		validateKeys(parameters, bindings);
		for (const binding of Object.values(bindings)) {
			if (!record(binding) || Object.keys(binding).length !== 2 ||
				!(binding["kind"] === "literal" && supportedScalar(binding["value"]) ||
					binding["kind"] === "field" && typeof binding["path"] === "string" && !!binding["path"].trim() && binding["path"].length <= 512)) {
				throw new FlowHttpIntegrationError("INVALID");
			}
		}
		this.authorization(row);
	}

	async lookup(instance: string, id: number, parameters: Record<string, JsonScalar>, signal?: AbortSignal): Promise<unknown> {
		if (signal?.aborted) throw new FlowHttpIntegrationError("REQUEST");
		const { row, url, method, parameters: declared } = await this.usable(instance, id);
		if (signal?.aborted) throw new FlowHttpIntegrationError("REQUEST");
		if (!record(parameters) || Object.values(parameters).some(value => !supportedScalar(value))) throw new FlowHttpIntegrationError("INVALID");
		validateKeys(declared, parameters);
		const authorization = this.authorization(row);
		try {
			return await this.transport({ url, method, parameters, ...(authorization && { authorization }), ...(signal && { signal }) });
		} catch {
			throw new FlowHttpIntegrationError("REQUEST");
		}
	}

	private assertEndpoint(instance: string, method: FlowHttpMethod, url: URL): void {
		if (!this.allowed.get(instance)?.has(endpointKey(method, url))) throw new FlowHttpIntegrationError("DENIED");
	}

	private async read(instance: string, id: number) {
		if (!Number.isSafeInteger(id) || id <= 0 || id > 2147483647) throw new FlowHttpIntegrationError("MISSING");
		const row = await this.database(() => this.db.messageFlowHttpIntegration.findFirst({ where: { id, instance } }));
		if (!row || row.instance !== instance) throw new FlowHttpIntegrationError("MISSING");
		return row;
	}

	private async usable(instance: string, id: number) {
		if (!this.availability(instance)) throw new FlowHttpIntegrationError("DENIED");
		const row = await this.read(instance, id);
		if (!row.enabled) throw new FlowHttpIntegrationError("DISABLED");
		const url = flowHttpUrl(row.url), method = methodOf(row.method);
		if (!url || !method || url.href !== row.url) throw new FlowHttpIntegrationError("UNAVAILABLE");
		this.assertEndpoint(instance, method, url);
		return { row, url, method, parameters: parametersOf(row.parameters) };
	}

	private async database<T>(operation: () => Promise<T>): Promise<T> {
		try { return await operation(); } catch { throw new FlowHttpIntegrationError("UNAVAILABLE"); }
	}

	private encrypt(value: unknown, scope: Credentials): string {
		const ring = this.keyRing;
		if (!ring || typeof value !== "string" || !/^[!-~]{1,4096}$/.test(value)) throw new FlowHttpIntegrationError("CREDENTIAL");
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", ring.keys.get(ring.active)!, iv).setAAD(credentialAad(scope));
		const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
		return [ring.active, iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
	}

	private authorization(row: MessageFlowHttpIntegration) {
		if (row.authMode === "none") return undefined;
		try {
			const [version, iv, tag, encrypted, extra] = (row.credential ?? "").split(".");
			const key = version && this.keyRing?.keys.get(version);
			if (!key || !iv || !tag || !encrypted || extra !== undefined) throw new Error();
			const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"), { authTagLength: 16 })
				.setAAD(credentialAad(row)).setAuthTag(Buffer.from(tag, "base64url"));
			const token = Buffer.concat([decipher.update(Buffer.from(encrypted, "base64url")), decipher.final()]).toString("utf8");
			if (!/^[!-~]{1,4096}$/.test(token)) throw new Error();
			if (row.authMode === "bearer") return { header: "Authorization" as const, value: "Bearer " + token };
			if (row.authMode === "apiKey") return { header: "X-API-Key" as const, value: token };
		} catch {
			throw new FlowHttpIntegrationError("CREDENTIAL");
		}
		throw new FlowHttpIntegrationError("CREDENTIAL");
	}
}

export const flowHttpIntegrations = new MessageFlowHttpIntegrations(prisma);
