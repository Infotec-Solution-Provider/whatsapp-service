import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesResponseContract, parseResponseContract, previewResponseContract } from "./response-contract";

test("o exemplo captura a estrutura de todos os itens e descarta os valores", () => {
	const contract = previewResponseContract({ mode: "example", source: JSON.stringify([
		{ cliente: { nome: "Nome de exemplo", codigo: 3 }, itens: [] },
		{ cliente: { codigo: 4.5, vip: true }, itens: [null, { id: 6 }] },
		{ cliente: null, itens: [{ categoria: "Categoria de exemplo" }] }
	]) });
	assert.deepEqual(contract, {
		mode: "example",
		schema: { type: "array", items: { type: "object", properties: {
			cliente: { type: ["object", "null"], properties: {
				nome: { type: "string" }, codigo: { type: "number" }, vip: { type: "boolean" }
			} },
			itens: { type: "array", items: { type: ["null", "object"], properties: {
				id: { type: "integer" }, categoria: { type: "string" }
			} } }
		} } }
	});
	const canonical = JSON.stringify(contract);
	assert.doesNotMatch(canonical, /Nome de exemplo|Categoria de exemplo|required/);
	assert.deepEqual(parseResponseContract(JSON.parse(canonical)), contract);
	assert.equal(matchesResponseContract(contract, "um formato visto somente em execução"), true);
	assert.deepEqual(previewResponseContract({ mode: "example", source: "[]" }).schema, { type: "array" });
	assert.deepEqual(previewResponseContract({ mode: "example", source: "true" }).schema, { type: "boolean" });
});

test("o JSON Schema verifica raízes escalares e listas com objetos aninhados", () => {
	const contract = previewResponseContract({ mode: "schema", source: JSON.stringify({
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "array", title: "Clientes", items: {
			type: "object", additionalProperties: false, required: ["documento", "categoria"], properties: {
				documento: { type: ["string", "null"], description: "Documento cadastrado" },
				categoria: { enum: ["ATIVO", "INATIVO"] }, contato: { type: "object", required: ["codigo"], properties: { codigo: { type: "integer" } } }
			}
		}
	}) });
	assert.equal(Object.hasOwn(contract.schema, "$schema"), false);
	assert.deepEqual(parseResponseContract(JSON.parse(JSON.stringify(contract))), contract);
	assert.equal(matchesResponseContract(contract, [{ documento: null, categoria: "ATIVO" }]), true);
	assert.equal(matchesResponseContract(contract, [{ documento: "abc", categoria: "INATIVO", contato: { codigo: 2 } }]), true);
	assert.equal(matchesResponseContract(contract, [{ documento: "abc", categoria: "OUTRA" }]), false);
	assert.equal(matchesResponseContract(contract, [{ documento: 42, categoria: "ATIVO" }]), false);
	assert.equal(matchesResponseContract(contract, [{ categoria: "ATIVO" }]), false);
	assert.equal(matchesResponseContract(contract, [{ documento: "abc", categoria: "ATIVO", outro: 3 }]), false);
	assert.equal(matchesResponseContract(contract, [{ documento: "abc", categoria: "ATIVO", contato: { codigo: 2.5 } }]), false);
	assert.equal(matchesResponseContract(contract, [{ documento: "abc", categoria: "ATIVO", contato: { codigo: 2 } }, {}]), false);
	assert.equal(matchesResponseContract(contract, { documento: "abc", categoria: "ATIVO" }), false);
	const scalar = previewResponseContract({ mode: "schema", source: '{"type":"integer","enum":[2,3]}' });
	assert.equal(matchesResponseContract(scalar, 2), true);
	assert.equal(matchesResponseContract(scalar, 4), false);
	assert.equal(matchesResponseContract(scalar, "2"), false);
	const enumObject = previewResponseContract({ mode: "schema", source: '{"enum":[{"a":1,"b":[true]}]}' });
	assert.equal(matchesResponseContract(enumObject, { b: [true], a: 1 }), true);
	assert.equal(matchesResponseContract(enumObject, { b: [true], a: 1, c: null }), false);
});

test("entradas inválidas ou fora dos limites têm erros tratáveis em português", () => {
	const preview = (source: string, mode: "example" | "schema" = "schema") => previewResponseContract({ mode, source });
	assert.throws(() => preview("{incompleto"), /sintaxe/);
	assert.throws(() => preview('{"$ref":"https://example.invalid/model.json"}'), /não suportada.*\$ref/);
	assert.throws(() => preview('{"items":{"$schema":"https://json-schema.org/draft/2020-12/schema"}}'), /não suportada.*\$schema/);
	assert.throws(() => preview('{"type":["object","object"]}'), /tipos distintos/);
	assert.throws(() => preview('{"required":["cliente","cliente"]}'), /campos distintos/);
	assert.throws(() => preview('{"additionalProperties":{}}'), /true ou false/);
	assert.throws(() => preview('{"properties":{"__proto__":{"type":"string"}}}'), /não é permitida/);
	assert.throws(() => preview('{"enum":[{"constructor":4}]}'), /não é permitida/);
	assert.throws(() => preview('{"x":{"prototype":3}}', "example"), /não é permitida/);
	assert.throws(() => preview("[1e400]", "example"), /valores JSON/);
	assert.throws(() => preview(JSON.stringify("á".repeat(33_000)), "example"), /64 KiB/);
	assert.throws(() => preview("[".repeat(20) + "0" + "]".repeat(20), "example"), /profundidade/);
	assert.throws(() => preview(JSON.stringify(Array(4100).fill(0)), "example"), /itens demais/);
	assert.throws(() => parseResponseContract({ mode: "example", schema: { type: "number", enum: [3] } }), /não suportada.*enum/);
	assert.throws(() => parseResponseContract({ mode: "example", schema: {}, source: "amostra particular" }), /inválido/);
});
