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
	let archived = false;
	let failArchiveRead = false;
	let paginate = false;
	let repeatCursor = false;
	let catalogRequests = 0;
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
			$queryRawUnsafe: async (_sql: string, instance: string, account: string) => {
				assert.equal(currentDatabaseTenant(), instance);
				if (failArchiveRead) throw new Error("database inaccessible");
				return archived && account === "200" && instance === "tenant" ? [{
					templateId: "300", name: "pedido_pronto", language: "pt_BR", archivedAt: new Date(), scope: "local"
				}] : [];
			},
			wppMessage: { findFirst: async () => ({ id: 1, type: "video", body: "Caption", fileId: 42 }) },
			metaTemplateVariableBinding: {
			findMany: async ({ where }: { where: object }) => {
				variableReads++;
				assert.equal(currentDatabaseTenant(), "tenant");
				if ("accountId" in where && where.accountId === "201") return [];
				assert.deepEqual(where, { instance: "tenant", accountId: "200", templateId: { in: ["300"] } });
				return [{ templateId: "300", bodyHash: createHash("sha256").update(templateBody).digest("hex"),
					variableSources: ["contato_primeiro_nome", "manual"] }];
			}
		} } });
		stub("@in.pulse-crm/utils", { Logger: { info: () => {}, error: (...data: unknown[]) => logs.push(data) } });
		stub("axios", { __esModule: true, default: {
			get: async (url: string, config?: { params?: { phone_number_id?: string } }) => {
				if (url.endsWith("/71") || url.endsWith("/72")) {
					assert.equal(config?.params?.phone_number_id, "100");
					return { data: { id: url.slice(-2), mime_type: "image/jpeg" } };
				}
				catalogRequests++;
				const page = new URL(url);
				assert.equal(page.origin, "https://graph.facebook.com");
				assert.match(page.pathname, /\/20[01]\/message_templates$/);
				assert.equal(page.searchParams.get("status"), "APPROVED");
				if (paginate) {
					const next = page.searchParams.get("after");
					if (!next || repeatCursor) return { data: {
						data: [{ ...catalog[0], id: "301", status: "ARCHIVED" }, { ...catalog[0], id: "302", status: "PENDING" }],
						paging: { next: "https://untrusted.test", cursors: { after: "p+/2" } }
					} };
					assert.equal(next, "p+/2");
					return { data: { data: [...catalog, ...catalog, { ...catalog[0], id: "303", language: "en", components: [] }] } };
				}
				return { data: { data: catalog } };
			},
			post: async (_url: string, body: unknown, options?: { maxRedirects?: number }) => {
				if (_url.endsWith("/media")) {
					assert.equal(_url, "https://graph.facebook.com/v26.0/100/media");
					assert.equal(options?.maxRedirects, 0);
					const form = (body as { getBuffer(): Buffer }).getBuffer().toString();
					assert.match(form, /name="messaging_product"\s+whatsapp/);
					assert.match(form, /name="file"; filename="cartao.png"/);
					return { data: await send() };
				}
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
		await assert.rejects(withDatabaseTenant("foreign", () => templateClient.getTemplates()), /empresa/);
		assert.equal(catalogRequests, 1, "cross-tenant calls cannot consult Meta");
		assert.equal(variableReads, 1);
		assert.ok(template);
		const sameAccount = new Client(7, "tenant", "Second", "551", "101", "200", "token");
		const otherAccount = new Client(8, "tenant", "Third", "552", "102", "201", "token");
		paginate = true;
		archived = true;
		await withDatabaseTenant("tenant", async () => {
			for (const linked of [templateClient, sameAccount]) {
				assert.deepEqual((await linked.getTemplates()).map(t => t.raw.id), ["303"]);
				await assert.rejects(linked.resolveManualTemplate(template), /arquivado/);
				await assert.rejects(linked.resolveManualTemplate({ ...template, raw: { id: "303" } }), /arquivado/);
			}
			assert.deepEqual((await otherAccount.getTemplates()).map(t => t.raw.id), ["300", "303"]);
			assert.deepEqual((await templateClient.getTemplates("automation")).map(t => t.raw.id), ["300", "303"]);
			failArchiveRead = true;
			await assert.rejects(templateClient.getTemplates(), /consultar/);
			await assert.rejects(templateClient.resolveManualTemplate(template), /consultar/);
			assert.equal((await templateClient.getTemplates("automation")).length, 2);
			failArchiveRead = archived = false;
			const restored = await sameAccount.resolveManualTemplate({ ...template, raw: { id: "300", components: [] } });
			assert.equal(restored.text, templateBody, "use original components from Meta, not the browser");
			await assert.rejects(templateClient.resolveManualTemplate({ ...template, raw: { id: "399" } }), /indisponível/);
			repeatCursor = true;
			await assert.rejects(templateClient.getTemplates(), /consultar/);
		});
		repeatCursor = paginate = false;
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
		await assert.rejects(client.sendTemplate({
			...templateOptions, templateVariables: { ...templateOptions.templateVariables, cliente_razao: "" }
		}, 1, 2), WabaTemplateBodyValuesError);
		assert.equal(bodies.length, 1, "a missing value cannot be replaced with a sample or placeholder");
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
		const interactive = (components: unknown[], extras: Partial<SendTemplateOptions> = {}): SendTemplateOptions => ({
			...templateOptions, ...extras,
			template: { ...templateOptions.template, raw: { components } }
		});
		const quick = { type: "QUICK_REPLY", text: "Quero cotação" };
		const dynamic = { type: "URL", text: "Pedido", url: "https://loja.com/pedido/{{1}}" };
		const buttons = [{ type: "BUTTONS", buttons: [
			{ type: "PHONE_NUMBER", text: "Ligar" }, { type: "URL", url: "https://loja.com" }, dynamic, quick,
		] }];
		const optionsWithButtons = interactive(buttons, {
			templateVariables: { ...templateOptions.templateVariables, urlValues: { "2": "Café/A+B" } },
			quickReplies: { 3: "ip:test:3" }
		});
		const waiting = await templateClient.sendTemplate(optionsWithButtons, null, 2);
		assert.equal(waiting.chatId, null);
		assert.deepEqual(bodies[0].template.components, [
			{ type: "button", sub_type: "url", index: "2", parameters: [{ type: "text", text: "Caf%C3%A9%2FA%2BB" }] },
			{ type: "button", sub_type: "quick_reply", index: "3", parameters: [{ type: "payload", payload: "ip:test:3" }] }
		]);
		await assert.rejects(templateClient.sendTemplate(interactive(buttons), 1, 2), /Falta o valor/);
		await templateClient.sendTemplate(interactive([{ type: "BUTTONS", buttons: [{ type: "FLOW", text: "Cadastro" }] }],
			{ flowToken: "ipf:unique" }), 1, 2);
		assert.deepEqual(bodies[1].template.components, [{ type: "button", sub_type: "flow", index: "0",
			parameters: [{ type: "action", action: { flow_token: "ipf:unique" } }] }]);
		const cards = ["71", "72"].map(mediaId => ({ mediaId, bodyValues: ["Oferta"], urlValues: { "1": mediaId } }));
		const card = { components: [{ type: "HEADER", format: "IMAGE", example: { header_handle: ["approval-id"] } },
			{ type: "BODY", text: "{{1}}" }, { type: "BUTTONS", buttons: [quick, dynamic] }] };
		const carousel = interactive([{ type: "CAROUSEL", cards: [card, card] }], {
			templateVariables: { ...templateOptions.templateVariables, cards },
			cardPayloads: { 0: { 0: "ip:test:0:0" }, 1: { 0: "ip:test:0:1" } }
		});
		await templateClient.validateTemplate(carousel.template.raw, carousel.templateVariables);
		await templateClient.sendTemplate(carousel, 1, 2);
		const sentCards = bodies[2].template.components[0].cards;
		assert.equal(sentCards[0].components[0].parameters[0].image.id, "71");
		assert.equal(sentCards[1].components[2].parameters[0].payload, "ip:test:0:1");
		assert.equal(sentCards[1].components[3].parameters[0].text, "72");
		assert.doesNotMatch(JSON.stringify(sentCards), /approval-id/);
		cards[0]!.mediaId = "4::approval-id";
		await assert.rejects(templateClient.validateTemplate(carousel.template.raw, carousel.templateVariables), /mídia de envio/);
		cards[0]!.mediaId = "73";
		await assert.rejects(templateClient.validateTemplate(carousel.template.raw, carousel.templateVariables), /indisponível/);
		assert.equal(bodies.length, 3);
		const media = { bytes: Buffer.from("data"), contentType: "image/png" } as const;
		const channel = { WABAPhoneId: "100", WABAAccountId: "200" };
		send = () => ({ id: "71" });
		assert.equal(await templateClient.uploadTemplateMedia(media, channel), "71");
		await assert.rejects(sameAccount.uploadTemplateMedia(media, channel), /canal oficial mudou/);
		send = () => ({ id: "4::approval-id" });
		await assert.rejects(templateClient.uploadTemplateMedia(media, channel), /não confirmou/);
		for (const outcome of ["timeout", "missing-id", "rejected"]) {
			bodies.length = 0;
			send = () => {
				if (outcome === "rejected") throw rejected;
				if (outcome === "timeout") throw { code: "ETIMEDOUT", config: rejected.config };
				return { messages: [{}] };
			};
			await assert.rejects(templateClient.sendTemplate(optionsWithButtons, null, 2), (err: unknown) =>
				err instanceof WabaDeliveryError && err.deliveryStatus === (outcome === "rejected" ? "FAILED" : "UNKNOWN"));
			assert.equal(bodies.length, 1, "template sends never retry");
		}
		assert.doesNotMatch(JSON.stringify(logs), /never-log-this-token|Authorization/);
		console.log("waba-whatsapp-client: replies, media renewal, reactions, positional and legacy templates passed");
	} finally {
		for (const [id, cached] of previous) { if (cached) require.cache[id] = cached; else delete require.cache[id]; }
	}
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
