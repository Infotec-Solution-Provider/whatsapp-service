import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { SendFileOptions, SendTemplateOptions } from "../types/whatsapp-instance.types";
import { currentDatabaseTenant, withDatabaseTenant } from "../utils/database-tenant-context";
import { WabaDeliveryError, WabaTemplateBodyValuesError } from "../utils/waba-send";

async function main() {
	const previous = new Map<string, NodeModule | undefined>();
	const stub = (path: string, exports: unknown) => {
		const id = require.resolve(path);
		previous.set(id, require.cache[id]);
		require.cache[id] = { id, filename: id, loaded: true, exports } as NodeModule;
	};
	const bodies: any[] = [];
	const uploads: Array<[number, string | undefined]> = [];
	const logs: unknown[] = [];
	const templateBody = "Olá, {{1}}. Seu pedido {{2}} está pronto.";
	const catalog = [{ id: "300", name: "pedido_pronto", language: "pt_BR", category: "UTILITY", status: "APPROVED",
		components: [{ type: "BODY", text: templateBody }] }];
	let variableReads = 0;
	let send: () => unknown = () => ({ messages: [{ id: "wamid.sent" }] });
	let upload: (rejected?: string) => string = (rejected) => rejected ? "222" : "111";
	try {
		stub("../services/files.service", { __esModule: true, default: {
			fetchFileMetadata: async (id: number) => ({ id, name: "video.mp4", mime_type: "video/mp4", size: 29_992_423, public_id: "42" }),
			getFileDownloadUrl: () => "http://files.test/42",
			getPublicFileUrl: () => "https://files.test/42",
			getWabaMedia: async (fileId: number, rejected?: string) => { uploads.push([fileId, rejected]); return upload(rejected); },
		} });
		stub("../services/prisma.service", { __esModule: true, default: {
			wppMessage: { findFirst: async () => ({ id: 1, type: "video", body: "Caption", fileId: 42 }) },
			metaTemplateVariableBinding: {
			findMany: async ({ where }: { where: object }) => {
				variableReads++;
				assert.equal(currentDatabaseTenant(), "tenant");
				assert.deepEqual(where, { instance: "tenant", accountId: "200", templateId: { in: ["300"] } });
				return [{ templateId: "300", bodyHash: createHash("sha256").update(templateBody).digest("hex"),
					variableSources: ["contato_primeiro_nome", "manual"] }];
			}
		} } });
		stub("@in.pulse-crm/utils", { Logger: { info: () => {}, error: (...data: unknown[]) => logs.push(data) } });
		stub("axios", { __esModule: true, default: {
			get: async (url: string) => {
				assert.match(url, /\/200\/message_templates\?/);
				return { data: { data: catalog } };
			},
			post: async (_url: string, body: unknown) => {
				bodies.push(structuredClone(body));
				return { data: await send() };
			}
		} });
		stub("../utils/processing-logger", { __esModule: true, default: class {
			log(...data: unknown[]) { logs.push(data); }
			success(data: unknown) { logs.push(data); }
			failed(data: unknown) { logs.push(data); }
		} });
		const path = require.resolve("./waba-whatsapp-client");
		previous.set(path, require.cache[path]);
		delete require.cache[path];
		const Client = (require("./waba-whatsapp-client") as typeof import("./waba-whatsapp-client")).default;
		const client = new Client(6, "tenant", "Official", "5500000000", "phone-id", "account-id", "never-log-this-token");
		const templateClient = new Client(6, "tenant", "Official", "5500000000", "100", "200", "never-log-this-token");
		const [template] = await withDatabaseTenant("tenant", () => templateClient.getTemplates());
		assert.equal(template?.id, "pedido_pronto");
		assert.equal(template?.raw.id, "300");
		assert.deepEqual(template?.variableSources, ["contato_primeiro_nome", "manual"]);
		const [foreignTemplate] = await withDatabaseTenant("foreign", () => templateClient.getTemplates());
		assert.equal(foreignTemplate?.variableSources, undefined);
		assert.equal(variableReads, 1);
		const options = {
			to: "5511999999999", text: "Caption", fileId: 42,
			file: { id: 42, name: "image.png", size: 52831, mime_type: "image/png" },
			localFileUrl: "http://files.test/42", publicFileUrl: "https://files.test/42", sendAsDocument: false,
		} as SendFileOptions;
		const quotedId = "wamid.original";
		const replyContext = { message_id: quotedId };
		const rejected = { response: { status: 400, data: { error: {
			code: 100, message: "Param image.id is not a valid whatsapp business account media attachment ID", fbtrace_id: "trace",
		} } }, config: { headers: { Authorization: "Bearer never-log-this-token" } } };
		send = () => { if (bodies.length === 1) throw rejected; return { messages: [{ id: "wamid.sent" }] }; };
		const result = await client.sendMessage({ ...options, quotedId });
		assert.equal(result.wabaId, "wamid.sent");
		assert.deepEqual(uploads, [[42, undefined], [42, "111"]]);
		assert.equal(bodies.length, 2);
		assert.deepEqual(bodies.map((body) => body.image), [{ id: "111", caption: "Caption" }, { id: "222", caption: "Caption" }]);
		assert.deepEqual(bodies.map((body) => body.context), [replyContext, replyContext]);
		assert.equal(result.type, "image");
		assert.doesNotMatch(JSON.stringify(logs), /never-log-this-token|Authorization/);
		assert.ok(JSON.stringify(logs).includes('"id":"111"'), "original failed payload must retain its original media ID in diagnostics");

		bodies.length = uploads.length = 0;
		upload = () => { throw new Error("file unavailable"); };
		await assert.rejects(() => client.sendMessage(options), (e: unknown) => e instanceof WabaDeliveryError && e.deliveryStatus === "FAILED");
		assert.equal(bodies.length, 0, "initial upload failure is safely unsent");

		bodies.length = uploads.length = 0;
		upload = () => "111";
		send = () => { throw { code: "ETIMEDOUT" }; };
		await assert.rejects(() => client.sendMessage(options), (e: unknown) => e instanceof WabaDeliveryError && e.deliveryStatus === "UNKNOWN");
		assert.equal(bodies.length, 1);
		assert.equal(uploads.length, 1, "timeout cannot renew media or send again");

		bodies.length = uploads.length = 0;
		send = () => ({ messages: [{ id: "wamid.text" }] });
		const text = await client.sendMessage({ to: options.to, text: "hello" });
		assert.equal(text.wabaId, "wamid.text");
		assert.equal(bodies[0].type, "text");
		assert.equal("context" in bodies[0], false);
		assert.equal("biz_opaque_callback_data" in bodies[0], false, "ordinary messages must remain unmarked");
		assert.equal(uploads.length, 0);
		await client.sendMessage({ to: options.to, text: "HEALTHPROBE:test", wabaCallbackData: "probe-callback" });
		assert.equal(bodies[1].biz_opaque_callback_data, "probe-callback");
		await client.sendMessage({ to: options.to, text: "reply", quotedId });
		assert.deepEqual(bodies[2].context, replyContext);
		bodies.length = uploads.length = 0;
		const video = { ...options, file: { ...options.file, name: "video.mp4", mime_type: "video/mp4", size: 29_992_423 } };
		const fallback = await client.sendMessage({ ...video, quotedId });
		assert.equal(fallback.body, "Caption\n\nhttps://files.test/42");
		assert.equal(fallback.type, "text");
		assert.equal(fallback.wabaId, "wamid.text");
		assert.equal(fallback.fileId, undefined);
		assert.equal(video.text, "Caption");
		assert.equal(bodies.length, 1);
		assert.deepEqual(bodies[0].text, { body: fallback.body });
		assert.deepEqual(bodies[0].context, replyContext);
		assert.equal(uploads.length, 0);
		await assert.rejects(client.sendMessage({ ...video, publicFileUrl: "" }), (error: unknown) =>
			error instanceof WabaDeliveryError && error.deliveryStatus === "FAILED");
		assert.equal(bodies.length, 1);
		const withoutCaption = await client.sendMessage({ ...video, text: null });
		assert.equal(withoutCaption.body, options.publicFileUrl);
		assert.deepEqual(bodies[1].text, { body: options.publicFileUrl });
		assert.equal(uploads.length, 0);

		await client.sendMessage({ ...video, file: { ...video.file, size: 16 * 1024 * 1024 } });
		assert.deepEqual(bodies[2].video, { id: "111", caption: "Caption" });
		await client.sendMessage({ ...video, file: { ...video.file, name: "arquivo.pdf", mime_type: "application/pdf" } });
		assert.deepEqual(bodies[3].document, { id: "111", caption: "Caption", filename: "arquivo.pdf" });
		assert.equal(uploads.length, 2);
		bodies.length = 0;
		const forwarded = await client.forwardMessage(options.to, "wamid.source");
		assert.deepEqual(forwarded, { wabaId: "wamid.text", body: "Caption\n\nhttps://files.test/42", type: "text",
			fileId: null, fileName: null, fileType: null, fileSize: null });
		assert.equal(bodies.length, 1);
		assert.deepEqual(bodies[0].text, { body: forwarded.body });
		assert.equal(uploads.length, 2);
		for (const emoji of ["👍", "❤️", ""]) {
			bodies.length = 0;
			send = () => ({ messages: [{ id: "wamid.reaction" }] });
			const receipt = await client.sendReaction({ to: options.to, messageId: "wamid.target", emoji, wabaCallbackData: "reaction-callback" });
			assert.equal(receipt.reactionId, "wamid.reaction");
			assert.equal(receipt.removed, emoji === "");
			assert.deepEqual(bodies, [{ messaging_product: "whatsapp", recipient_type: "individual", to: options.to,
				type: "reaction", reaction: { message_id: "wamid.target", emoji }, biz_opaque_callback_data: "reaction-callback" }]);
		}
		for (const response of [undefined, {}, { messages: [] }, { messages: [{ id: "local-uuid" }] }]) {
			bodies.length = 0; send = () => response;
			await assert.rejects(client.sendReaction({ to: options.to, messageId: "wamid.target", emoji: "👍" }),
				(error: any) => error.code === "REACTION_DELIVERY_UNKNOWN");
			assert.equal(bodies.length, 1);
		}
		for (const error of [{ code: "ETIMEDOUT" }, { response: { status: 503 } }, rejected]) {
			bodies.length = 0; send = () => { throw error; };
			await assert.rejects(client.sendReaction({ to: options.to, messageId: "wamid.target", emoji: "👍" }),
				(failure: any) => failure.code === (error === rejected ? "REACTION_REJECTED" : "REACTION_DELIVERY_UNKNOWN"));
			assert.equal(bodies.length, 1, "reaction failure must never dispatch twice");
		}
		bodies.length = 0;
		await assert.rejects(client.sendReaction({ to: "group@g.us", messageId: "wamid.target", emoji: "👍", isGroup: true }));
		assert.equal(bodies.length, 0);

		send = () => ({ messages: [{ id: "wamid.template" }] });
		const templateOptions: SendTemplateOptions = {
			to: options.to,
			components: [],
			templateVariables: {
				saudação_tempo: "Boa tarde", cliente_cnpj: "", cliente_razao: "Empresa C",
				contato_primeiro_nome: "Luiza", contato_nome_completo: "Luiza Martins",
				atendente_nome: "Bruno", atendente_nome_exibição: "Bruno"
			},
			template: {
				id: "legacy", name: "legacy", language: "pt_BR", category: "UTILITY", source: "waba", status: "APPROVED", text: "{{1}} da {{2}}",
				raw: { components: [
					{ type: "HEADER", format: "TEXT", text: "Olá {{1}}", example: { header_text: ["atendente_nome"] } },
					{ type: "BODY", text: "{{1}} da {{2}}", example: { body_text: [["contato_primeiro_nome", "cliente_razao"]] } }
				] }
			}
		};
		const legacyTemplate = await client.sendTemplate(templateOptions, 1, 2);
		assert.equal(legacyTemplate.body, "Olá Bruno\nLuiza da Empresa C");
		assert.deepEqual(bodies[0].template.components, [
			{ type: "header", parameters: [{ type: "text", text: "Bruno" }] },
			{ type: "body", parameters: [{ type: "text", text: "Luiza" }, { type: "text", text: "Empresa C" }] }
		]);

		const manualOptions: SendTemplateOptions = {
			...templateOptions,
			template: {
				...templateOptions.template,
				id: "aviso", name: "aviso", text: "Olá {{1}}. Valor {{2}} para {{1}}.",
				raw: { components: [
					{ type: "HEADER", format: "TEXT", text: "Comunicado" },
					{ type: "BODY", text: "Olá {{1}}. Valor {{2}} para {{1}}.", example: { body_text: [["Exemplo", "R$ 1"]] } }
				] }
			},
			templateVariables: { ...templateOptions.templateVariables, bodyValues: [" Luiza {{2}} ", "R$ 12,50 e $&"] }
		};
		const manualTemplate = await client.sendTemplate(manualOptions, 1, 2);
		assert.equal(manualTemplate.body, "Comunicado\nOlá  Luiza {{2}} . Valor R$ 12,50 e $& para  Luiza {{2}} .");
		assert.deepEqual(bodies[1].template.components, [{ type: "body", parameters: [
			{ type: "text", text: " Luiza {{2}} " }, { type: "text", text: "R$ 12,50 e $&" }
		] }]);

		bodies.length = 0;
		for (const invalid of [null, "texto", [], ["Luiza"], ["Luiza", "  "], ["Luiza", 4], ["Luiza", "12,50", "extra"], Array(2)]) {
			await assert.rejects(client.sendTemplate({
				...manualOptions, templateVariables: { ...manualOptions.templateVariables, bodyValues: invalid as string[] }
			}, 1, 2), WabaTemplateBodyValuesError);
		}
		assert.equal(bodies.length, 0, "invalid positional values must fail before dispatch");
		assert.doesNotMatch(JSON.stringify(logs), /never-log-this-token|Authorization/);
		console.log("waba-whatsapp-client: replies, media renewal, reactions, positional and legacy templates passed");
	} finally {
		for (const [id, cached] of previous) { if (cached) require.cache[id] = cached; else delete require.cache[id]; }
	}
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
