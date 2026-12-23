import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import { MetaGraphError, MetaManagementGraph } from "./meta-management.graph";
import { buildFlow, MAX_TEMPLATE_MEDIA, parseTemplateMedia } from "./meta-flow-form";

const accountId = "101010";
const phoneId = "202020";
const token = "test-fixture-token-never-log";
const baseUrl = "https://graph.facebook.com";
const versionPath = "/v26.0";
const template = {
	name: "lembrete_agendamento",
	language: "pt_BR",
	category: "UTILITY" as const,
	body: "Olá, {{1}}. Seu atendimento está marcado para {{2}}.",
	examples: ["Maria", "segunda-feira"],
};

type GraphCall = { url: URL; init: RequestInit };
type Reply = (call: GraphCall) => Response | Promise<Response>;

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

function graphWithReplies(...replies: Reply[]) {
	const calls: GraphCall[] = [];
	const transport: typeof fetch = async (input, init = {}) => {
		const url = new URL(input instanceof Request ? input.url : input.toString());
		const call = { url, init };
		calls.push(call);
		assert.equal(url.origin, baseUrl);
		assert.equal(url.searchParams.has("access_token"), false);
		const reply = replies.shift();
		assert.ok(reply, `Unexpected Graph call to ${url}`);
		return reply(call);
	};
	return { graph: new MetaManagementGraph(token, transport), calls };
}

const field = { label: "Nome", key: "nome", kind: "text", required: true };
const form = {
	name: "Cotação", category: "LEAD_GENERATION", screens: [
		{ title: "Contato", fields: [field, { ...field, label: "Telefone", key: "fone", kind: "phone" }] },
		{ title: "Pedido", fields: [
			{ ...field, label: "Unidades", key: "unidades", kind: "number" },
			{ ...field, label: "E-mail", key: "email", kind: "email" },
			{ ...field, label: "Observações", key: "detalhes", kind: "textarea", required: false }
		] }
	]
};

test("construtor liga as telas e transmite campos de todas elas apenas na conclusão", () => {
	const flow = buildFlow(form);
	assert.equal(flow.name, form.name);
	assert.deepEqual(flow.categories, [form.category]);
	const { version, screens } = JSON.parse(flow.flow_json);
	assert.equal(version, "7.1");
	assert.equal(screens.length, 2);
	assert.equal(screens[0].terminal, false);
	assert.equal(screens[1].terminal, true);
	const contact = screens[0].layout.children[0].children;
	const order = screens[1].layout.children[0].children;
	assert.equal(contact[0]["input-type"], "text");
	assert.equal(contact[1]["input-type"], "phone");
	assert.equal(order[0]["input-type"], "number");
	assert.equal(order[1]["input-type"], "email");
	assert.deepEqual(order[2], { type: "TextArea", name: "detalhes", label: "Observações", required: false });
	assert.deepEqual(contact.at(-1)["on-click-action"], {
		name: "navigate", next: { type: "screen", name: screens[1].id }, payload: {}
	});
	assert.deepEqual(order.at(-1)["on-click-action"], {
		name: "complete", payload: {
			nome: "${screen.INICIO.form.nome}", fone: "${screen.INICIO.form.fone}",
			unidades: "${form.unidades}", email: "${form.email}", detalhes: "${form.detalhes}"
		}
	});
});

test("construtor aplica limites, valida chaves globais e rejeita campos reservados", () => {
	const screen = { title: "Contato", fields: [field] };
	const screens = Array.from({ length: 6 }, (_, index) => ({
		title: "Tela " + index,
		fields: Array.from({ length: 8 }, (_, position) => ({ ...field, key: "campo_" + index + "_" + position }))
	}));
	assert.equal(JSON.parse(buildFlow({ ...form, screens }).flow_json).screens.length, 6);
	for (const bad of [
		null, { ...form, category: "UNKNOWN" }, { ...form, name: " " }, { ...form, name: "x".repeat(101) },
		{ ...form, screens: [] }, { ...form, screens: [...screens, screen] }, { ...form, screens: [screen, screen] },
		{ ...form, screens: [{ ...screen, title: "x".repeat(31) }] },
		{ ...form, screens: [{ ...screen, fields: [] }] }, { ...form, screens: [{ ...screen, fields: Array(9).fill(field) }] }
	]) assert.throws(() => buildFlow(bad), { code: "META_INVALID_FLOW" });
	for (const overrides of [
		{ key: "flow_token" }, { key: "constructor" }, { key: "prototype" }, { key: "not ok" }, { key: "x".repeat(49) },
		{ label: "x".repeat(21) }, { required: "yes" }, { kind: "not_supported" }
	]) assert.throws(() => buildFlow({
		...form, screens: [{ ...screen, fields: [{ ...field, ...overrides }] }]
	}), { code: "META_INVALID_FLOW" });
});

test("lista somente formulários publicados da conta e recusa cursor circular", async () => {
	const published = { id: "12345678901234567890", name: "Pedido", status: "PUBLISHED" };
	const paging = { next: "https://wrong.example/?access_token=ignore", cursors: { after: "p+/2" } };
	const { graph, calls } = graphWithReplies(
		() => json({ data: [{ ...published, id: "232", status: "DRAFT" }, published], paging }),
		() => json({ data: [published, { ...published, id: "123", status: "DEPRECATED" }] }),
		() => json({ data: [], paging }), () => json({ data: [], paging })
	);
	assert.deepEqual(await graph.listPublishedFlows(accountId), [published]);
	assert.equal(calls[1]?.url.searchParams.get("after"), "p+/2");
	await assert.rejects(graph.listPublishedFlows(accountId), { code: "META_INVALID_RESPONSE" });
	for (const call of calls) {
		assert.equal(call.url.pathname, `${versionPath}/${accountId}/flows`);
		assert.equal(call.url.searchParams.get("fields"), "id,name,status");
	}
});

test("publicação exige leitura do mesmo ID publicado, não expõe validação bruta nem repete escrita após falha", async () => {
	const input = buildFlow(form);
	const id = "12345678901234567890";
	const { graph, calls } = graphWithReplies(
		() => json({ id, success: true, validation_errors: [] }), () => json({ id, status: "PUBLISHED" }),
		() => json({ id, success: true, validation_errors: [{ message: "private validation detail" }] }),
		() => json({ id }), () => json({ id, status: "DRAFT" }),
		() => json({ id }), () => json({ id: "777", status: "PUBLISHED" }),
		() => json({ id }), () => { throw Error("timeout"); },
		() => json({ id: "https://wrong.example/" }), () => json({ id, success: false })
	);
	const publish = () => graph.publishFlow(accountId, input);
	assert.deepEqual(await publish(), { id, status: "PUBLISHED" });
	assert.equal(calls[0]?.url.pathname, `${versionPath}/${accountId}/flows`);
	assert.deepEqual(JSON.parse(String(calls[0]?.init.body)), { ...input, publish: true });
	assert.equal(calls[1]?.url.pathname, `${versionPath}/${id}`);
	await assert.rejects(publish(), (error: unknown) => {
		assert.ok(error instanceof MetaGraphError);
		assert.equal(error.code, "META_FLOW_REJECTED");
		assert.doesNotMatch(String(error), /private validation detail/);
		return true;
	});
	for (let i = 0; i < 3; i++) await assert.rejects(publish(), { code: "META_REFRESH_REQUIRED" });
	for (let i = 0; i < 2; i++) await assert.rejects(publish(), { code: "META_WRITE_UNCERTAIN" });
	assert.equal(calls.filter(call => call.init.method === "POST").length, 7);
	assert.equal(calls.length, 11);
});

test("envia amostra MP4 de cartão para a sessão assinada e não altera foto de perfil", async () => {
	const bytes = Buffer.from([0, 0, 0, 16, ...Buffer.from("ftypisom"), 0, 0, 0, 0]);
	const media = parseTemplateMedia({ buffer: bytes, mimetype: "video/mp4" });
	const { graph, calls } = graphWithReplies(
		() => json({ id: "upload:video?sig=signature" }), () => json({ h: "4::media" }),
		() => json({ id: "upload:video" }), () => json({ h: "https://wrong.example/" })
	);
	assert.equal(await graph.uploadAsset(media, "template"), "4::media");
	assert.equal(calls.length, 2);
	const [session, upload] = calls;
	assert.ok(session && upload);
	assert.equal(session.url.searchParams.get("file_name"), "template.mp4");
	assert.equal(session.url.searchParams.get("file_type"), "video/mp4");
	assert.equal(session.url.searchParams.get("file_length"), String(bytes.length));
	assert.equal(upload.url.pathname, versionPath + "/upload:video");
	assert.equal(upload.url.searchParams.get("sig"), "signature");
	assert.equal(new Headers(upload.init.headers).get("file_offset"), "0");
	assert.ok(upload.init.body instanceof Uint8Array);
	assert.deepEqual(Buffer.from(upload.init.body), bytes);
	await assert.rejects(graph.uploadAsset(media, "template"), { code: "META_INVALID_RESPONSE" });
	assert.throws(() => parseTemplateMedia({ buffer: bytes, mimetype: "image/png" }));
	assert.throws(() => parseTemplateMedia({ buffer: Buffer.alloc(16), mimetype: "video/mp4" }));
	assert.throws(() => parseTemplateMedia({ buffer: Buffer.alloc(MAX_TEMPLATE_MEDIA + 1), mimetype: "video/mp4" }));
});

test("keeps the channel token private if the client is inspected or serialized", () => {
	const { graph } = graphWithReplies();
	assert.ok(!inspect(graph, { depth: 6 }).includes(token));
	assert.ok(!JSON.stringify(graph).includes(token));
});

test("serializa os botões em um único componente e codifica apenas o exemplo do sufixo", async () => {
	const { graph, calls } = graphWithReplies(() => json({ id: "51", status: "PENDING" }));
	const quick = { type: "QUICK_REPLY" as const, text: "Quero uma cotação" };
	const phone = { type: "PHONE_NUMBER" as const, text: "Ligar", phone_number: "5511999999999" };
	const link = { type: "URL" as const, text: "Pedido", url: "https://loja.example/?cliente={{1}}" };
	const fixed = { type: "URL" as const, text: "FAQ", url: "https://loja.example/faq" };
	const buttons = [{ ...quick, index: 4 }, { ...link, example: "João & Cia." }, fixed, phone];
	await graph.createTemplate(accountId, { ...template, buttons });
	assert.deepEqual(JSON.parse(String(calls[0]?.init.body)).components, [
		{ type: "BODY", text: template.body, example: { body_text: [template.examples] } },
		{ type: "BUTTONS", buttons: [quick, { ...link, example: ["Jo%C3%A3o%20%26%20Cia."] }, fixed, phone] }
	]);
});

test("mantém índices reais das respostas rápidas mesmo após um botão desconhecido", async () => {
	const quick = { type: "QUICK_REPLY", text: "Confirmar" };
	const url = { type: "URL", text: "Ver", url: "https://loja.example/{{1}}" };
	const buttons = [{ type: "UNSUPPORTED", text: "Teste" }, { ...url, example: ["123"] }, quick];
	const { graph } = graphWithReplies(() => json({ data: [{
		...template, id: "52", status: "APPROVED", components: [{ type: "BUTTONS", buttons }]
	}] }));
	const result = await graph.listTemplates(accountId, {});
	assert.deepEqual(result.templates[0]?.buttons, [{ ...url, index: 1, example: "123" }, { ...quick, index: 2 }]);
});

test("envia e lê FLOW com ID preservado como texto e tela de destino", async () => {
	const flow = { type: "FLOW" as const, text: "Solicitar", flow_id: "12990012345678901234", flow_action: "navigate" as const, navigate_screen: "FORM" };
	const { graph, calls } = graphWithReplies(
		() => json({ id: "53", status: "PENDING" }),
		() => json({ data: [{ ...template, id: "53", status: "PENDING", components: [{ type: "BUTTONS", buttons: [flow] }] }] })
	);
	await graph.createTemplate(accountId, { ...template, buttons: [flow] });
	assert.deepEqual(JSON.parse(String(calls[0]?.init.body)).components[1], { type: "BUTTONS", buttons: [flow] });
	assert.deepEqual((await graph.listTemplates(accountId, {})).templates[0]?.buttons, [{ ...flow, index: 0 }]);
});

test("cria carrossel com as amostras e preserva a ordem dos cartões sem expor referências de mídia", async () => {
	const quick = { type: "QUICK_REPLY" as const, text: "Solicitar" };
	const cards = ["Oferta A", "Oferta B"].map((body, i) => ({
		format: "IMAGE" as const, body, buttons: [quick], handle: "4::amostra-" + i
	}));
	const component = { type: "CAROUSEL", cards: cards.map(card => ({ components: [
		{ type: "HEADER", format: card.format, example: { header_handle: [card.handle] } },
		{ type: "BODY", text: card.body },
		{ type: "BUTTONS", buttons: card.buttons }
	] })) };
	const { graph, calls } = graphWithReplies(
		() => json({ id: "54", status: "PENDING" }),
		() => json({ data: [{ ...template, category: "MARKETING", id: "54", status: "APPROVED", components: [component] }] })
	);
	const created = await graph.createTemplate(accountId, { ...template, category: "MARKETING", cards });
	assert.deepEqual(JSON.parse(String(calls[0]?.init.body)).components[1], component);
	assert.doesNotMatch(JSON.stringify(created), /amostra/);
	const listed = await graph.listTemplates(accountId, {});
	assert.deepEqual(listed.templates[0]?.cards, cards.map(({ body, format }) => ({
		format, body, buttons: [{ ...quick, index: 0 }]
	})));
	assert.doesNotMatch(JSON.stringify(listed), /amostra/);
});

test("não confirma criação incerta com outro destino de link no template consultado", async () => {
	const link = { type: "URL" as const, text: "Ver", url: "https://loja.example/atual" };
	const { graph, calls } = graphWithReplies(() => json({}, 503), () => json({ data: [{
		...template, id: "53", status: "PENDING", components: [{ type: "BODY", text: template.body },
			{ type: "BUTTONS", buttons: [{ ...link, url: "https://loja.example/antigo" }] }]
	}] }));
	await assert.rejects(graph.createTemplate(accountId, { ...template, buttons: [link] }), { code: "META_TEMPLATE_EXISTS" });
	assert.equal(calls.filter(call => call.init.method === "POST").length, 1);
});

test("archive and recovery require confirmation of the exact ID, even on HTTP 200", async () => {
	const { graph, calls } = graphWithReplies(
		() => json({ archived_templates: ["900"], failed_templates: {} }),
		() => json({ unarchived_templates: ["900"], failed_templates: {} }),
		() => json({ archived_templates: [], failed_templates: { "900": "private error" } }),
		() => json({ archived_templates: ["901"] })
	);
	await graph.changeTemplateArchive(accountId, "900", true);
	await graph.changeTemplateArchive(accountId, "900", false);
	for (const [i, operation] of ["archive", "unarchive"].entries()) {
		const call = calls[i]!;
		assert.equal(call.url.pathname, `${versionPath}/${accountId}/message_templates/${operation}`);
		assert.equal(call.init.method, "POST");
		assert.deepEqual(JSON.parse(String(call.init.body)), { hsm_ids: ["900"] });
	}
	await assert.rejects(graph.changeTemplateArchive(accountId, "900", true), { code: "META_TEMPLATE_REFUSED" });
	await assert.rejects(graph.changeTemplateArchive(accountId, "900", true), { code: "META_WRITE_UNCERTAIN" });
});

test("deleting a translation requires its ID and name and never retries an uncertain DELETE", async () => {
	const { graph, calls } = graphWithReplies(() => json({ success: true }), () => { throw Error("timeout"); });
	await assert.rejects(graph.deleteTemplate(accountId, "", template.name), { code: "META_INVALID_RESPONSE" });
	await graph.deleteTemplate(accountId, "900", template.name);
	await assert.rejects(graph.deleteTemplate(accountId, "900", template.name), { code: "META_WRITE_UNCERTAIN" });
	assert.equal(calls.length, 2);
	for (const { url, init } of calls) {
		assert.equal(init.method, "DELETE");
		assert.equal(url.pathname, `${versionPath}/${accountId}/message_templates`);
		assert.deepEqual(Object.fromEntries(url.searchParams), { hsm_id: "900", name: template.name });
	}
});

test("authorizes an exact version under the account even if the default page omits archived templates", async () => {
	const item = { ...template, status: "ARCHIVED", id: "900" };
	const { graph, calls } = graphWithReplies(
		() => json({ data: [{ ...item, id: "901" }] }), () => json({ data: [item] }),
		() => json({ data: [item] }), () => json({ data: [item] }),
		() => json({ data: [], paging: { next: "unexpected" } })
	);
	assert.equal((await graph.findAccountTemplate(accountId, "900", template.name, template.language)).status, "ARCHIVED");
	assert.equal(calls[1]!.url.searchParams.get("status"), "ARCHIVED");
	await assert.rejects(graph.findAccountTemplate(accountId, "900", template.name, "es"), { code: "META_TEMPLATE_CHANGED" });
	await assert.rejects(graph.listTemplates(accountId, {}), { code: "META_INVALID_RESPONSE" });
});

test("loads templates with filters and cursors on the authorized account's pinned Graph endpoint", async () => {
	const { graph, calls } = graphWithReplies(() => json({
		data: [{ id: "7991", name: template.name, language: template.language, category: template.category, status: "PENDING" }],
		paging: { cursors: { after: "page-by-cursor" }, next: "https://wrong.example/relay?access_token=do-not-use" },
	}));
	const result = await graph.listTemplates(accountId, { after: "previous+cursor", language: "pt_BR", status: "PENDING" });
	assert.equal(calls.length, 1);
	const [request] = calls;
	assert.ok(request);
	assert.equal(request.url.pathname, `${versionPath}/${accountId}/message_templates`);
	assert.equal(request.url.searchParams.get("language"), "pt_BR");
	assert.equal(request.url.searchParams.get("status"), "PENDING");
	assert.equal(request.url.searchParams.get("after"), "previous+cursor");
	assert.equal(new Headers(request.init.headers).get("authorization"), `Bearer ${token}`);
	assert.equal(result.nextCursor, "page-by-cursor");
	assert.doesNotMatch(JSON.stringify(result), /wrong\.example|do-not-use/);
});

test("keeps paginated status and quality data on the authorized numbers endpoint", async () => {
	const { graph, calls } = graphWithReplies(() => json({
		data: [{ id: phoneId, display_phone_number: "+55 11 0000-0000", status: "CONNECTED", quality_rating: "GREEN" }],
		paging: { cursors: { after: "another-page" }, next: "https://wrong.example/" },
	}), () => json({ data: [{ id: "404040", verified_name: "Conta piloto", status: "PENDING" }] }));
	const numbers = await graph.listNumbers(accountId);
	assert.deepEqual(numbers, [
		{ id: phoneId, phone: "+55 11 0000-0000", verifiedName: null, status: "CONNECTED", qualityRating: "GREEN" },
		{ id: "404040", phone: null, verifiedName: "Conta piloto", status: "PENDING", qualityRating: null },
	]);
	assert.deepEqual(calls.map((call) => call.url.pathname), Array(2).fill(`${versionPath}/${accountId}/phone_numbers`));
	assert.equal(calls[1]?.url.searchParams.get("after"), "another-page");
});

const pricingFrom = new Date("2026-11-01T03:00:00Z");
const pricingTo = new Date("2026-12-01T03:00:00Z");
const pricingPhone = "551100000000";
const marketingPoint = {
	phone_number: pricingPhone, pricing_category: "MARKETING", pricing_type: "REGULAR", volume: 2, cost: 0.1
};

test("queries costs and billing currency for the selected number and aggregates all safe pages", async () => {
	const { graph, calls } = graphWithReplies(() => json({ currency: "BRL" }), () => json({
		data: [{ data_points: [marketingPoint] }],
		paging: { cursors: { after: "next-pricing-page" }, next: "https://wrong.example/?access_token=ignore" }
	}), () => json({
		data: [{ data_points: [
			{ ...marketingPoint, cost: 0.2 },
			{ ...marketingPoint, pricing_category: "SERVICE", pricing_type: "FREE_CUSTOMER_SERVICE", volume: 3, cost: 0 }
		] }]
	}));
	const result = await graph.getPricingAnalytics(accountId, "+55 (11) 0000-0000", pricingFrom, pricingTo);
	assert.deepEqual(result, {
		currency: "BRL", totalCost: 0.3, totalVolume: 7,
		buckets: [
			{ category: "MARKETING", pricingType: "REGULAR", volume: 4, cost: 0.3 },
			{ category: "SERVICE", pricingType: "FREE_CUSTOMER_SERVICE", volume: 3, cost: 0 },
		]
	});
	assert.deepEqual(calls.map(({ url }) => url.pathname), [
		`${versionPath}/${accountId}`, `${versionPath}/${accountId}/pricing_analytics`, `${versionPath}/${accountId}/pricing_analytics`
	]);
	assert.equal(calls[0]?.url.searchParams.get("fields"), "currency");
	for (const call of calls.slice(1)) {
		assert.equal(call.url.searchParams.get("start"), String(pricingFrom.getTime() / 1000));
		assert.equal(call.url.searchParams.get("end"), String(pricingTo.getTime() / 1000));
		assert.equal(call.url.searchParams.get("phone_numbers"), JSON.stringify([pricingPhone]));
		assert.equal(call.url.searchParams.get("metric_types"), '["COST","VOLUME"]');
		assert.equal(call.url.searchParams.get("dimensions"), '["PHONE","PRICING_CATEGORY","PRICING_TYPE"]');
		assert.equal(new Headers(call.init.headers).get("authorization"), `Bearer ${token}`);
	}
	assert.equal(calls[2]?.url.searchParams.get("after"), "next-pricing-page");
});

test("retains zero and missing costs distinctly, including incomplete buckets", async () => {
	const { graph } = graphWithReplies(() => json({ currency: "USD" }), () => json({
		data: [{ data_points: [
			marketingPoint,
			{ ...marketingPoint, cost: undefined },
			{ ...marketingPoint, pricing_category: "UTILITY", cost: null },
			{ ...marketingPoint, pricing_category: "SERVICE", pricing_type: "FREE_CUSTOMER_SERVICE", cost: 0 }
		] }]
	}));
	const result = await graph.getPricingAnalytics(accountId, pricingPhone, pricingFrom, pricingTo);
	assert.deepEqual(result, {
		currency: "USD", totalCost: null, totalVolume: 8,
		buckets: [
			{ category: "MARKETING", pricingType: "REGULAR", volume: 4, cost: null },
			{ category: "UTILITY", pricingType: "REGULAR", volume: 2, cost: null },
			{ category: "SERVICE", pricingType: "FREE_CUSTOMER_SERVICE", volume: 2, cost: 0 },
		]
	});
});

test("distinguishes an empty period with a known currency from a missing currency", async () => {
	const empty = graphWithReplies(() => json({ currency: "BRL" }), () => json({ data: [] })).graph;
	assert.deepEqual(await empty.getPricingAnalytics(accountId, pricingPhone, pricingFrom, pricingTo), {
		currency: "BRL", totalCost: 0, totalVolume: 0, buckets: []
	});
	const missing = graphWithReplies(() => json({}), () => json({ data: [{ data_points: [marketingPoint] }] })).graph;
	assert.deepEqual(await missing.getPricingAnalytics(accountId, pricingPhone, pricingFrom, pricingTo), {
		currency: null, totalCost: null, totalVolume: 2,
		buckets: [{ category: "MARKETING", pricingType: "REGULAR", volume: 2, cost: null }]
	});
});

test("rejects unscoped, mismatched or denied pricing requests without exposing upstream credentials", async () => {
	const unused = graphWithReplies();
	await assert.rejects(unused.graph.getPricingAnalytics(accountId, "", pricingFrom, pricingTo), { code: "META_PRICING_PHONE_UNAVAILABLE" });
	assert.equal(unused.calls.length, 0);

	const mismatched = graphWithReplies(() => json({ currency: "BRL" }), () => json({
		data: [{ data_points: [{ ...marketingPoint, phone_number: "551100000001" }] }]
	})).graph;
	await assert.rejects(mismatched.getPricingAnalytics(accountId, pricingPhone, pricingFrom, pricingTo), { code: "META_INVALID_RESPONSE" });

	const denied = graphWithReplies(() => json({ currency: "BRL" }), () => json({
		error: { code: 200, message: `Raw upstream error: ${token}` }
	}, 403)).graph;
	await assert.rejects(denied.getPricingAnalytics(accountId, pricingPhone, pricingFrom, pricingTo), (error: unknown) => {
		assert.ok(error instanceof MetaGraphError);
		assert.equal(error.code, "META_PERMISSION_DENIED");
		assert.doesNotMatch(inspect(error, { depth: 6 }), /Raw upstream error|test-fixture-token-never-log/);
		return true;
	});
});

test("submits positional examples once and never repeats a create whose response was lost", async () => {
	const { graph, calls } = graphWithReplies(() => {
		throw new Error(`Transport disconnected with fixture ${token}`);
	}, () => json({ data: [] }));
	await assert.rejects(graph.createTemplate(accountId, template), (error: unknown) => {
		assert.ok(error instanceof MetaGraphError);
		assert.equal(error.code, "META_WRITE_UNCERTAIN");
		assert.doesNotMatch(inspect(error, { depth: 6 }), new RegExp(token));
		return true;
	});
	assert.equal(calls.length, 2);
	const writes = calls.filter((call) => call.init.method === "POST");
	assert.equal(writes.length, 1);
	const [write] = writes;
	assert.ok(write);
	assert.equal(write.url.pathname, `${versionPath}/${accountId}/message_templates`);
	assert.equal(typeof write.init.body, "string");
	const input = JSON.parse(String(write.init.body));
	assert.equal(input.name, template.name);
	assert.equal(input.language, template.language);
	assert.equal(input.category, template.category);
	assert.deepEqual(input.components, [
		{ type: "BODY", text: template.body, example: { body_text: [template.examples] } },
	]);
});

test("reconciles a lost template submission from an exact match without posting again", async () => {
	const { graph, calls } = graphWithReplies(() => json({}, 503), () => json({
		data: [{
			id: "7991", name: template.name, language: template.language, category: template.category,
			status: "PENDING", components: [{ type: "BODY", text: template.body }],
		}],
	}));
	const result = await graph.createTemplate(accountId, template);
	assert.equal(result.id, "7991");
	assert.equal(result.status, "PENDING");
	assert.equal(calls.filter((call) => call.init.method === "POST").length, 1);
	assert.equal(calls[1]?.url.searchParams.get("name"), template.name);
	assert.equal(calls[1]?.url.searchParams.get("language"), template.language);
});

test("retains structured Graph identifiers without leaking raw provider errors or credentials", async () => {
	const { graph } = graphWithReplies(() => json({
		error: { code: 190, fbtrace_id: "GraphTraceFixture", message: `Raw upstream OAuth error ${token}` },
	}, 400));
	await assert.rejects(graph.listTemplates(accountId, {}), (error: unknown) => {
		assert.ok(error instanceof MetaGraphError);
		assert.equal(error.status, 502);
		assert.equal(error.code, "META_PERMISSION_DENIED");
		assert.equal(error.traceId, "GraphTraceFixture");
		assert.doesNotMatch(inspect(error, { depth: 6 }), /Raw upstream OAuth error|test-fixture-token-never-log/);
		return true;
	});
});

test("updates only the fields supplied for the selected phone and preserves the explicit clearing values", async () => {
	const { graph, calls } = graphWithReplies(() => json({ success: true }), () => json({ data: [{ about: "Novo" }] }));
	await graph.updateProfile(phoneId, { about: "Novo", description: "", websites: [] });
	const [write] = calls;
	assert.ok(write);
	assert.equal(write.url.pathname, `${versionPath}/${phoneId}/whatsapp_business_profile`);
	assert.equal(write.init.method, "POST");
	assert.deepEqual(JSON.parse(String(write.init.body)), {
		messaging_product: "whatsapp",
		about: "Novo",
		description: "",
		websites: [],
	});
});

test("uploads the photo's bytes against the signed upload ID, then attaches the returned handle to the phone", async () => {
	const photo = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0xff, 0xd9]);
	const handle = "4::fake-graph-photo-handle";
	const signedSession = "upload:localfixture=?sig=graph-sig";
	const { graph, calls } = graphWithReplies(
		() => json({ id: signedSession }),
		() => json({ h: handle }),
		() => json({ success: true }),
		() => json({ data: [{ profile_picture_url: "https://pps.whatsapp.net/localfixture" }] }),
	);
	await graph.updatePhoto(phoneId, { bytes: photo, contentType: "image/jpeg" });
	const [session, upload, attach, readBack] = calls;
	assert.ok(session && upload && attach && readBack);
	assert.equal(session.url.pathname, `${versionPath}/app/uploads/`);
	assert.equal(new Headers(session.init.headers).get("authorization"), `OAuth ${token}`);
	for (const request of [attach, readBack]) {
		assert.equal(new Headers(request.init.headers).get("authorization"), `Bearer ${token}`);
	}
	assert.equal(session.url.searchParams.get("file_length"), String(photo.length));
	assert.equal(session.url.searchParams.get("file_type"), "image/jpeg");
	assert.equal(upload.url.pathname, `${versionPath}/upload:localfixture=`);
	assert.equal(upload.url.searchParams.get("sig"), "graph-sig");
	const uploadHeaders = new Headers(upload.init.headers);
	assert.equal(uploadHeaders.get("authorization"), `OAuth ${token}`);
	assert.equal(uploadHeaders.get("file_offset"), "0");
	assert.equal(uploadHeaders.get("content-type"), "image/jpeg");
	assert.ok(upload.init.body instanceof Uint8Array);
	assert.deepEqual(Buffer.from(upload.init.body), photo);
	assert.equal(attach.url.pathname, `${versionPath}/${phoneId}/whatsapp_business_profile`);
	assert.deepEqual(JSON.parse(String(attach.init.body)), {
		messaging_product: "whatsapp", profile_picture_handle: handle,
	});
});

test("rejects unexpected upload session URLs before sending image bytes or changing the profile", async () => {
	const { graph, calls } = graphWithReplies(() => json({ id: "https://wrong.example/receipt" }));
	await assert.rejects(graph.updatePhoto(phoneId, { bytes: Buffer.alloc(10), contentType: "image/png" }));
	assert.equal(calls.length, 1);
});
