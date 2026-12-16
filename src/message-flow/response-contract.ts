const schemaTypes = ["object", "array", "string", "integer", "number", "boolean", "null"] as const;

export type StructuralType = (typeof schemaTypes)[number];
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

export interface StructuralSchema {
	type?: StructuralType | StructuralType[];
	properties?: Record<string, StructuralSchema>;
	items?: StructuralSchema;
	required?: string[];
	enum?: JsonValue[];
	description?: string;
	title?: string;
	additionalProperties?: boolean;
}

export interface ResponseContract {
	mode: "example" | "schema";
	schema: StructuralSchema;
}

const byteLimit = 64 * 1024;
const depthLimit = 16;
const nodeLimit = 4096;
const unsafeKeys = new Set(["__proto__", "prototype", "constructor"]);
const shapeKeys = new Set(["type", "properties", "items"]);
const schemaKeys = new Set([...shapeKeys, "required", "enum", "description", "title", "additionalProperties"]);
const dialects = new Set([
	"http://json-schema.org/draft-04/schema#",
	"http://json-schema.org/draft-06/schema#",
	"http://json-schema.org/draft-07/schema#",
	"https://json-schema.org/draft/2019-09/schema",
	"https://json-schema.org/draft/2020-12/schema"
]);

function isRecord(value: unknown): value is Record<string, unknown> {
	if (typeof value !== "object" || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function isStructuralType(value: unknown): value is StructuralType {
	return typeof value === "string" && (schemaTypes as readonly string[]).includes(value);
}

function isMode(value: unknown): value is ResponseContract["mode"] {
	return value === "example" || value === "schema";
}

function checkKey(key: string) {
	if (unsafeKeys.has(key)) throw Error(`A chave ${key} não é permitida no contrato.`);
}

function checkSize(value: string) {
	if (Buffer.byteLength(value, "utf8") > byteLimit) throw Error("O contrato de resposta deve ter até 64 KiB.");
}

function visit(depth: number, budget: { nodes: number }) {
	if (depth > depthLimit) throw Error("O contrato de resposta excede a profundidade permitida.");
	if (--budget.nodes < 0) throw Error("O contrato de resposta contém campos ou itens demais.");
}

function readEnumValue(value: unknown, depth: number, budget: { nodes: number }): JsonValue {
	visit(depth, budget);
	if (value === null || typeof value === "string" || typeof value === "boolean") return value;
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (Array.isArray(value)) return value.map(item => readEnumValue(item, depth + 1, budget));
	if (!isRecord(value)) throw Error("Use apenas valores JSON no enum do contrato.");
	return Object.fromEntries(Object.entries(value).map(([key, item]) => {
		checkKey(key);
		return [key, readEnumValue(item, depth + 1, budget)];
	}));
}

function readSchema(value: unknown, depth: number, budget: { nodes: number }, mode: ResponseContract["mode"], allowDialect = false): StructuralSchema {
	visit(depth, budget);
	if (!isRecord(value)) throw Error("Cada definição de JSON Schema precisa ser um objeto.");
	const keys = mode === "example" ? shapeKeys : schemaKeys;
	for (const key of Object.keys(value)) {
		if (key === "$schema" && allowDialect && depth === 0 && typeof value[key] === "string" && dialects.has(value[key])) continue;
		if (!keys.has(key)) throw Error(`Palavra-chave não suportada no contrato: ${key.slice(0, 80)}.`);
	}
	const schema: StructuralSchema = {};
	if (Object.hasOwn(value, "type")) {
		const types = value["type"];
		if (isStructuralType(types)) schema.type = types;
		else if (Array.isArray(types) && types.length > 0 && types.length <= schemaTypes.length && types.every(isStructuralType) && new Set(types).size === types.length) schema.type = [...types];
		else throw Error("Informe um tipo JSON válido ou uma lista de tipos distintos em type.");
	} else if (mode === "example") throw Error("Informe o tipo inferido de cada campo do exemplo.");
	if (Object.hasOwn(value, "properties")) {
		if (!isRecord(value["properties"])) throw Error("Informe as propriedades do contrato como um objeto.");
		schema.properties = Object.fromEntries(Object.entries(value["properties"]).map(([key, child]) => {
			checkKey(key);
			return [key, readSchema(child, depth + 1, budget, mode, allowDialect)];
		}));
	}
	if (Object.hasOwn(value, "items")) schema.items = readSchema(value["items"], depth + 1, budget, mode, allowDialect);
	if (Object.hasOwn(value, "required")) {
		const required = value["required"];
		if (!Array.isArray(required) || required.length > nodeLimit || !required.every(key => typeof key === "string") || new Set(required).size !== required.length) throw Error("Informe required como uma lista de campos distintos.");
		required.forEach(checkKey);
		schema.required = [...required];
	}
	if (Object.hasOwn(value, "enum")) {
		const options = value["enum"];
		if (!Array.isArray(options) || options.length === 0 || options.length > nodeLimit) throw Error("Informe ao menos uma opção válida em enum.");
		schema.enum = options.map(item => readEnumValue(item, depth + 1, budget));
	}
	for (const key of ["description", "title"] as const) {
		if (!Object.hasOwn(value, key)) continue;
		const text = value[key];
		if (typeof text !== "string") throw Error(`Informe um texto em ${key}.`);
		schema[key] = text;
	}
	if (Object.hasOwn(value, "additionalProperties")) {
		if (typeof value["additionalProperties"] !== "boolean") throw Error("Informe true ou false em additionalProperties.");
		schema.additionalProperties = value["additionalProperties"];
	}
	return schema;
}

type InferredSchema = StructuralSchema & { type: StructuralType | StructuralType[]; properties?: Record<string, InferredSchema>; items?: InferredSchema };

function mergeExamples(target: InferredSchema, incoming: InferredSchema): InferredSchema {
	const types = new Set<StructuralType>(Array.isArray(target.type) ? target.type : [target.type]);
	for (const type of Array.isArray(incoming.type) ? incoming.type : [incoming.type]) types.add(type);
	if (types.has("number")) types.delete("integer");
	target.type = types.size === 1 ? types.values().next().value! : [...types];
	if (incoming.properties) {
		const properties = target.properties ??= {};
		for (const [key, field] of Object.entries(incoming.properties)) {
			properties[key] = Object.hasOwn(properties, key) ? mergeExamples(properties[key]!, field) : field;
		}
	}
	if (incoming.items) target.items = target.items ? mergeExamples(target.items, incoming.items) : incoming.items;
	return target;
}

function inferExample(value: unknown, depth: number, budget: { nodes: number }): InferredSchema {
	visit(depth, budget);
	if (value === null) return { type: "null" };
	if (typeof value === "string") return { type: "string" };
	if (typeof value === "boolean") return { type: "boolean" };
	if (typeof value === "number" && Number.isFinite(value)) return { type: Number.isInteger(value) ? "integer" : "number" };
	if (Array.isArray(value)) {
		let items: InferredSchema | undefined;
		for (const item of value) {
			const inferred = inferExample(item, depth + 1, budget);
			items = items ? mergeExamples(items, inferred) : inferred;
		}
		return { type: "array", ...(items && { items }) };
	}
	if (!isRecord(value)) throw Error("Use apenas valores JSON no exemplo de resposta.");
	const properties = Object.fromEntries(Object.entries(value).map(([key, item]) => {
		checkKey(key);
		return [key, inferExample(item, depth + 1, budget)];
	}));
	return { type: "object", properties };
}

export function previewResponseContract(input: unknown): ResponseContract {
	if (!isRecord(input) || !isMode(input["mode"]) || typeof input["source"] !== "string") throw Error("Escolha um formato e informe o JSON do contrato.");
	checkSize(input["source"]);
	let value: unknown;
	try { value = JSON.parse(input["source"]); }
	catch { throw Error("Confira a sintaxe do JSON do contrato de resposta."); }
	const mode = input["mode"];
	const budget = { nodes: nodeLimit };
	const schema = mode === "example" ? inferExample(value, 0, budget) : readSchema(value, 0, budget, mode, true);
	const contract = { mode, schema };
	checkSize(JSON.stringify(contract));
	return contract;
}

export function parseResponseContract(value: unknown): ResponseContract {
	if (!isRecord(value) || !isMode(value["mode"]) || Object.keys(value).some(key => key !== "mode" && key !== "schema")) throw Error("Contrato de resposta inválido.");
	const mode = value["mode"];
	const contract = { mode, schema: readSchema(value["schema"], 0, { nodes: nodeLimit }, mode) };
	checkSize(JSON.stringify(contract));
	return contract;
}

function matchesType(type: StructuralType, value: unknown): boolean {
	switch (type) {
		case "null": return value === null;
		case "array": return Array.isArray(value);
		case "object": return isRecord(value);
		case "integer": return typeof value === "number" && Number.isInteger(value);
		case "number": return typeof value === "number" && Number.isFinite(value);
		default: return typeof value === type;
	}
}

function equalJson(expected: JsonValue, value: unknown): boolean {
	if (expected === value) return true;
	if (Array.isArray(expected)) return Array.isArray(value) && expected.length === value.length && expected.every((item, index) => equalJson(item, value[index]));
	if (expected === null || typeof expected !== "object" || !isRecord(value)) return false;
	const fields = Object.entries(expected);
	return fields.length === Object.keys(value).length && fields.every(([key, item]) => Object.hasOwn(value, key) && equalJson(item, value[key]));
}

function matchesSchema(schema: StructuralSchema, value: unknown): boolean {
	if (schema.type !== undefined && ![schema.type].flat().some(type => matchesType(type, value))) return false;
	if (schema.enum && !schema.enum.some(option => equalJson(option, value))) return false;
	if (Array.isArray(value) && schema.items && !value.every(item => matchesSchema(schema.items!, item))) return false;
	if (!isRecord(value)) return true;
	if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
	return Object.entries(value).every(([key, field]) => {
		if (schema.properties && Object.hasOwn(schema.properties, key)) return matchesSchema(schema.properties[key]!, field);
		return schema.additionalProperties !== false;
	});
}

export function matchesResponseContract(contract: ResponseContract, value: unknown): boolean {
	return contract.mode === "example" || matchesSchema(contract.schema, value);
}
