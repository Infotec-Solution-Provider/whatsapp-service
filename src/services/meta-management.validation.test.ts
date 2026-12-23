import assert from "node:assert/strict";
import test from "node:test";
import {
	parseMetaPhoto,
	parseMetaProfilePatch,
	parseMetaTemplateFilters,
	parseMetaTemplateInput,
} from "./meta-management.validation";

const template = {
	name: "lembrete_agendamento",
	language: "pt_BR",
	category: "UTILITY",
	body: "Olá, {{1}}. Seu atendimento está marcado para {{2}}.",
	examples: ["Maria", "segunda-feira"],
};

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

test("accepts a utility template with sequential placeholders and examples", () => {
	assert.deepEqual(parseMetaTemplateInput(template), template);
	const plain = { ...template, body: "Seu pedido foi concluído.", examples: [] };
	assert.deepEqual(parseMetaTemplateInput(plain), plain);
});

test("aceita respostas e ações em dois grupos e normaliza telefone e texto", () => {
	const quick = { type: "QUICK_REPLY", text: "Quero cotação" };
	const link = { type: "URL", text: "Pedido", url: "https://loja.example/pedido/{{1}}", example: "123" };
	const phone = { type: "PHONE_NUMBER", text: "Ligar", phone_number: "+55 (11) 99999-9999" };
	const parse = (buttons: unknown[]) => parseMetaTemplateInput({ ...template, buttons }).buttons;
	assert.deepEqual(parse([{ ...quick, text: " Quero cotação ", index: 4 }, link, phone]), [
		quick, link, { ...phone, phone_number: "+5511999999999" }
	]);
	assert.deepEqual(parse([link, quick]), [link, quick]);
	assert.equal(parse(Array(10).fill(quick))?.length, 10);
});

test("rejeita grupos misturados, limites excedidos e destinos inseguros ou incompletos", () => {
	const quick = { type: "QUICK_REPLY", text: "Confirmar" };
	const link = { type: "URL", text: "Pedido", url: "https://loja.example/pedido" };
	const phone = { type: "PHONE_NUMBER", text: "Ligar", phone_number: "5511999999999" };
	for (const buttons of [
		{}, [null], [{ ...quick, type: "X" }], [{ ...quick, text: "x".repeat(26) }], Array(11).fill(quick),
		[quick, link, quick], [link, quick, phone], [link, link, link], [phone, phone],
		[{ ...phone, phone_number: "123" }], [{ ...link, url: "javascript:alert(1)" }],
		[{ ...link, url: "https://user:pass@loja.example" }], [{ ...link, url: "https://loja.example/{{1}}" }],
		[{ ...link, url: "https://loja.example{{1}}", example: "abc" }],
		[{ ...link, url: "https://loja.example/{{1}}/x", example: "abc" }],
		[{ ...link, url: "https://loja.example/{{2}}", example: "123" }],
		[{ ...link, url: "https://loja.example/{{1}}", example: "á".repeat(400) }]
	]) assert.throws(() => parseMetaTemplateInput({ ...template, buttons }), { code: "META_INVALID_INPUT" });
});

test("valida botão exclusivo de formulário e exige destino coerente com a ação", () => {
	const flow = { type: "FLOW", text: "Solicitar", flow_id: "123456789", flow_action: "navigate" };
	const parse = (...buttons: unknown[]) => parseMetaTemplateInput({ ...template, buttons }).buttons;
	assert.deepEqual(parse(flow), [flow]);
	assert.deepEqual(parse({ ...flow, flow_action: "data_exchange" }), [{ ...flow, flow_action: "data_exchange" }]);
	for (const buttons of [
		[flow, { type: "QUICK_REPLY", text: "Sim" }], [{ ...flow, flow_id: "" }], [{ ...flow, flow_action: "unknown" }],
		[{ ...flow, flow_id: 123 }], [{ ...flow, flow_action: "data_exchange", navigate_screen: "FIRST" }]
	]) assert.throws(() => parse(...buttons), { code: "META_INVALID_INPUT" });
});

test("carrossel exige marketing, 2 a 10 cartões homogêneos e referências de aprovação", () => {
	const buttons = [{ type: "QUICK_REPLY", text: "Comprar" }];
	const first = { format: "VIDEO", handle: "4::abc", body: "Produto A", buttons };
	const last = { ...first, handle: "4::xyz", body: "Produto B" };
	const valid = { ...template, category: "MARKETING", cards: [first, last] };
	assert.deepEqual(parseMetaTemplateInput(valid).cards, valid.cards);
	assert.throws(() => parseMetaTemplateInput({ ...valid, buttons }));
	assert.throws(() => parseMetaTemplateInput({ ...valid, category: "UTILITY" }));
	for (const cards of [
		[], [first], Array(11).fill(first), [first, { ...last, body: "" }], [first, { ...last, format: "IMAGE" }],
		[first, { ...last, handle: "https://loja.example/media" }], [first, { ...last, buttons: [] }],
		[first, { ...last, body: "{{1}}" }], [first, { ...last, buttons: Array(3).fill(buttons[0]) }]
	]) assert.throws(() => parseMetaTemplateInput({ ...valid, cards }), { code: "META_INVALID_INPUT" });
});

test("rejects category, name, placeholders and examples outside the text template contract", () => {
	for (const input of [
		{ ...template, name: "Lembrete de agendamento" },
		{ ...template, category: "AUTHENTICATION" },
		{ ...template, body: "Olá, {{1}}. Atendimento previsto para {{3}}." },
		{ ...template, body: "Olá, {{nome}}. Confira seu atendimento.", examples: ["Maria"] },
		{ ...template, body: "Olá, {{ 1 }}. Confira seu atendimento.", examples: ["Maria"] },
		{ ...template, examples: ["Maria"] },
		{ ...template, examples: ["Maria", ""] },
		{ ...template, body: "x".repeat(1_025), examples: [] },
	]) {
		assert.throws(() => parseMetaTemplateInput(input));
	}
});

test("variable sources use positional order and known in.pulse keys or manual entry", () => {
	const configured = { ...template, variableSources: ["contato_primeiro_nome", "manual"] };
	assert.deepEqual(parseMetaTemplateInput(configured), configured);
	assert.deepEqual(parseMetaTemplateInput({ ...configured, body: "{{2}} recebeu aviso de {{1}} e {{2}}." }), {
		...configured, body: "{{2}} recebeu aviso de {{1}} e {{2}}."
	});
	for (const variableSources of [["manual"], ["manual", "unknown"], ["bodyValues", "manual"], ["manual", null], "manual", null]) {
		assert.throws(() => parseMetaTemplateInput({ ...template, variableSources }), { code: "META_INVALID_INPUT" });
	}
});

test("preserves opaque pagination cursors while validating request filter types", () => {
	const filters = { after: "Opaque+cursor==", language: "pt_BR", status: "APPROVED" };
	const parsed = parseMetaTemplateFilters(filters);
	assert.equal(parsed.after, filters.after);
	assert.equal(parsed.language, filters.language);
	assert.equal(parsed.status, filters.status);
	assert.throws(() => parseMetaTemplateFilters({ after: ["one", "two"] }));
	assert.throws(() => parseMetaTemplateFilters({ status: "pending review" }));
});

test("preserves a partial profile patch and normalizes clear operations", () => {
	assert.deepEqual(parseMetaProfilePatch({
		description: null, websites: [], about: "Atendimento oficial",
	}), { description: "", websites: [], about: "Atendimento oficial" });
	assert.deepEqual(parseMetaProfilePatch({ address: "Av. Paulista" }), { address: "Av. Paulista" });
});

test("rejects invalid public contact information and values outside profile field limits", () => {
	for (const input of [
		{ email: "malformed" },
		{ websites: ["ftp://example.com"] },
		{ websites: ["https://example.org", "https://example.net", "https://example.com"] },
		{ about: "a".repeat(140) },
		{ address: "a".repeat(257) },
		{ description: "a".repeat(257) },
		{ vertical: "NOT_A_BIZ" },
	]) {
		assert.throws(() => parseMetaProfilePatch(input));
	}
});

test("requires a supported image signature and limits profile photo uploads to five mebibytes", () => {
	const png = Buffer.concat([pngSignature, Buffer.alloc(20)]);
	const valid = parseMetaPhoto({ buffer: png, mimetype: "image/png" });
	assert.deepEqual(valid.bytes, png);
	assert.equal(valid.contentType, "image/png");
	assert.throws(() => parseMetaPhoto({ buffer: png, mimetype: "image/jpeg" }));
	assert.throws(() => parseMetaPhoto({ buffer: Buffer.from("profile-image.svg"), mimetype: "image/png" }));
	const tooLarge = Buffer.alloc(5 * 1_024 * 1_024 + 1);
	pngSignature.copy(tooLarge);
	assert.throws(() => parseMetaPhoto({ buffer: tooLarge, mimetype: "image/png" }));
});
