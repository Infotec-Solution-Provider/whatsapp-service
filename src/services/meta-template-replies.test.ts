import test from "node:test";
import assert from "node:assert/strict";
import { validateReplyRules } from "./meta-template-replies.service";
import type { MetaTemplate } from "./meta-management.graph";

const template: MetaTemplate = {
	id: "102", name: "recompra", language: "pt_BR", category: "MARKETING", body: "Cotação",
	status: "APPROVED", rejectionReason: null, buttons: [
		{ type: "QUICK_REPLY", index: 0, text: "Quero" }, { type: "QUICK_REPLY", index: 1, text: "Agora não" },
		{ type: "URL", index: 2, text: "Loja", url: "https://example.org" }
	]
};
const catalog = { sectors: [{ id: 1, name: "Vendas" }], bots: [{ id: 105, name: "Cotação", sectorId: 1 }] };
const fallback = { type: "normal" };
test("Flow mappings require opted-in operator access, distinct CRM fields and safe bot keys", () => {
	const form = { ...template, buttons: [{ type: "FLOW", flow_id: "55", text: "Abrir" }] } as MetaTemplate;
	const field = { key: "email", label: "E-mail", operator: true, crm: "EMAIL" };
	const save = (fields: object[]) => validateReplyRules({ fallback, buttons: [], fields }, form, catalog);
	assert.equal(save([field]).fields?.[0]?.ai, false);
	for (const invalid of [{ operator: false }, { crm: "CODIGO" }, { key: "flow_token" }, { key: "nested.a", bot: true }]) {
		assert.throws(() => save([{ ...field, ...invalid }]), { status: 400 });
	}
	assert.throws(() => save([field, { ...field, key: "alternative" }]), { status: 400 });
});
const bot = { type: "bot", sectorId: 1, botId: 105 };
const buttons = [{ index: 0, target: bot }, { index: 1, target: { type: "record" } }];

test("the server binds reply actions to original provider positions and captions", () => {
	const rules = validateReplyRules({ fallback, buttons }, template, catalog);
	assert.deepEqual(rules.buttons.map(b => b.text), ["Quero", "Agora não"]);
	assert.deepEqual(rules.fallback, fallback);
	assert.equal(validateReplyRules({ fallback: { type: "origin" }, buttons: [] }, template, catalog).fallback.type, "origin");
});

test("rejects unknown destinations, inactive bots, invalid positions and links passed as quick replies", () => {
	for (const target of [{ type: "sector", sectorId: 4 }, { ...bot, botId: 22 }, { ...bot, sectorId: 5 }, { type: "invalid" }]) {
		assert.throws(() => validateReplyRules({ fallback: target, buttons }, template, catalog), { status: 400 });
	}
	for (const entries of [[...buttons, buttons[0]], [{ index: 2, target: bot }], [{ index: 0, target: { type: "origin" } }]]) {
		assert.throws(() => validateReplyRules({ fallback, buttons: entries }, template, catalog), { status: 400 });
	}
	assert.throws(() => validateReplyRules({ fallback: { type: "record" }, buttons }, template, catalog), { status: 400 });
});
