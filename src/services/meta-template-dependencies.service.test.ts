import assert from "node:assert/strict";
import { test } from "node:test";
import axios from "axios";
import { classifyTemplateDependencies, findTemplateDependencies } from "./meta-template-dependencies.service";

const target = { id: "990", name: "lembrete", language: "pt_BR" };
const base = { id: 1, name: "Retorno", templateName: target.name, templateLanguage: target.language, channelIds: [2] };

test("um número da mesma conta confirma o uso; outros idiomas e contas são independentes", () => {
	const usage = classifyTemplateDependencies(target, [1, 2], new Set([3]), [
		base,
		{ ...base, id: 2, channelIds: [3] },
		{ ...base, id: 3, templateLanguage: "en_US" },
		{ ...base, id: 4, templateName: "outro" },
		{ ...base, id: 5, channelIds: [1, 3] }
	], [
		{ ...base, id: 6, channelIds: [1] },
		{ ...base, id: 7, channelIds: [3] }
	], "987");
	assert.deepEqual(usage.confirmed, ["Agente de IA #1 · Retorno", "Agente de IA #5 · Retorno", "Campanha #6 · Retorno"]);
	assert.deepEqual(usage.possible, ["Agente de IA #2 · Retorno"]);
});

test("nomes sem conta, idioma ausente e canais removidos apenas alertam", () => {
	const usage = classifyTemplateDependencies(target, [1, 2], new Set([3]), [
		{ ...base, channelIds: null },
		{ ...base, id: 2, templateLanguage: null },
		{ ...base, id: 3, channelIds: [3, 44] }
	], [{ ...base, id: 4, channelIds: [] }], "987");
	assert.deepEqual(usage.confirmed, []);
	assert.deepEqual(usage.possible, [
		"Agente de IA #1 · Retorno", "Agente de IA #2 · Retorno", "Agente de IA #3 · Retorno", "Campanha #4 · Retorno"
	]);
});

test("a versão selecionada prevalece sobre nomes iguais e regras de ativação", () => {
	const usage = classifyTemplateDependencies(target, [1, 2], new Set([3]), [
		{ ...base, accountId: "987", templateId: target.id, channelIds: [3] },
		{ ...base, id: 2, accountId: "987", templateId: "991" },
		{ ...base, id: 3, accountId: "988", templateId: target.id }
	], [], "987");
	assert.deepEqual(usage, { confirmed: ["Agente de IA #1 · Retorno"], possible: [] });
});

test("a consulta não interpreta erro, resposta de outra empresa ou falta de autenticação como lista vazia", async t => {
	const expected = { status: 503, code: "META_DEPENDENCIES_UNAVAILABLE" };
	await assert.rejects(findTemplateDependencies("abc", "987", [2], target), expected);
	const method = t.mock.method(axios, "get", async () => ({ data: { instance: "def", data: [] as unknown[] } }));
	const check = () => findTemplateDependencies("abc", "987", [2], target, "Bearer test");
	await assert.rejects(check(), expected);
	method.mock.mockImplementation(async () => ({ data: { instance: "abc", data: [{}] } }));
	await assert.rejects(check(), expected);
	method.mock.mockImplementation(async () => { throw new Error("unavailable"); });
	await assert.rejects(check(), expected);
	method.mock.mockImplementation(async () => ({ data: { instance: "abc", data: [{ ...base, channelIds: null }] } }));
	assert.deepEqual(await check(), { confirmed: [], possible: ["Agente de IA #1 · Retorno", "Campanha #1 · Retorno"] });
});
