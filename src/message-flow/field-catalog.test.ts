import assert from "node:assert/strict";
import { test } from "node:test";
import { Prisma } from "@prisma/client";
import { flowFieldCatalog } from "./field-catalog";

test("o catálogo mapeia os campos escalares e enums disponíveis no contexto do fluxo", () => {
	const modelPrefixes: Record<string, string> = { WppContact: "contact", WppMessage: "message" };
	const expected = Prisma.dmmf.datamodel.models.filter(model => Object.hasOwn(modelPrefixes, model.name))
		.flatMap(model => model.fields.filter(field => field.kind === "scalar" || field.kind === "enum")
			.map(field => `${modelPrefixes[model.name]}.${field.name}`));
	const paths = flowFieldCatalog.map(field => field.path);
	assert.deepEqual([...paths].sort(), expected.sort());
	assert.equal(new Set(paths).size, paths.length);
	assert.ok(flowFieldCatalog.every(field => field.label && field.type));
	assert.deepEqual(flowFieldCatalog.find(field => field.path === "contact.customerId"), {
		path: "contact.customerId", label: "Código do cliente vinculado", type: "integer", optional: true
	});
	assert.deepEqual(flowFieldCatalog.find(field => field.path === "message.type"), {
		path: "message.type", label: "Tipo da mensagem ou ligação", type: "string"
	});
	assert.equal(flowFieldCatalog.find(field => field.path === "message.status")?.type, "string");
	assert.equal(flowFieldCatalog.find(field => field.path === "message.sentAt")?.type, "date");
	assert.equal(flowFieldCatalog.find(field => field.path === "message.mentionMetadata")?.optional, true);
});
