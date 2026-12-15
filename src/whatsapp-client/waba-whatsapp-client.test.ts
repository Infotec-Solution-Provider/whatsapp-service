import assert from "node:assert/strict";
import type { SendFileOptions } from "../types/whatsapp-instance.types";
import { WabaDeliveryError } from "../utils/waba-send";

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
		} });
		stub("../adapters/template.adapter", { __esModule: true, default: {} });
		stub("@in.pulse-crm/utils", { Logger: { info: () => {}, error: (...data: unknown[]) => logs.push(data) } });
		stub("axios", { __esModule: true, default: { post: async (_url: string, body: unknown) => {
			bodies.push(structuredClone(body));
			return { data: await send() };
		} } });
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
		const options = {
			to: "5511999999999", text: "Caption", fileId: 42,
			file: { id: 42, name: "image.png", size: 52831, mime_type: "image/png" },
			localFileUrl: "http://files.test/42", publicFileUrl: "https://files.test/42", sendAsDocument: false,
		} as SendFileOptions;
		const rejected = { response: { status: 400, data: { error: {
			code: 100, message: "Param image.id is not a valid whatsapp business account media attachment ID", fbtrace_id: "trace",
		} } }, config: { headers: { Authorization: "Bearer never-log-this-token" } } };
		send = () => { if (bodies.length === 1) throw rejected; return { messages: [{ id: "wamid.sent" }] }; };
		const result = await client.sendMessage(options);
		assert.equal(result.wabaId, "wamid.sent");
		assert.deepEqual(uploads, [[42, undefined], [42, "111"]]);
		assert.equal(bodies.length, 2);
		assert.deepEqual(bodies.map((body) => body.image), [{ id: "111", caption: "Caption" }, { id: "222", caption: "Caption" }]);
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
		assert.equal("biz_opaque_callback_data" in bodies[0], false, "ordinary messages must remain unmarked");
		assert.equal(uploads.length, 0);
		await client.sendMessage({ to: options.to, text: "HEALTHPROBE:test", wabaCallbackData: "probe-callback" });
		assert.equal(bodies[1].biz_opaque_callback_data, "probe-callback");
		bodies.length = uploads.length = 0;
		const video = { ...options, file: { ...options.file, name: "video.mp4", mime_type: "video/mp4", size: 29_992_423 } };
		const fallback = await client.sendMessage(video);
		assert.equal(fallback.body, "Caption\n\nhttps://files.test/42");
		assert.equal(fallback.type, "text");
		assert.equal(fallback.wabaId, "wamid.text");
		assert.equal(fallback.fileId, undefined);
		assert.equal(video.text, "Caption");
		assert.equal(bodies.length, 1);
		assert.deepEqual(bodies[0].text, { body: fallback.body });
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
		for (const [mime_type, kind, limit] of [
			["image/png", "image", 5], ["audio/mpeg", "audio", 16],
			["video/mp4", "video", 16], ["application/pdf", "document", 100],
		] as const) {
			bodies.length = uploads.length = 0;
			const size = limit * 1024 * 1024;
			const file = { ...options.file, mime_type, size };
			const native = await client.sendMessage({ ...options, file });
			assert.equal(native.type, kind);
			assert.equal(bodies[0].type, kind);
			assert.equal(bodies[0][kind].caption, kind === "audio" ? undefined : options.text);
			const converted = await client.sendMessage({ ...options, file: { ...file, size: size + 1 } });
			assert.equal(converted.body, fallback.body);
			assert.equal(bodies[1].type, "text");
			assert.equal(uploads.length, 1, "only the native attachment should be uploaded");
		}
		bodies.length = uploads.length = 0;
		await assert.rejects(client.sendMessage({ ...video, file: { ...video.file, size: NaN } }),
			(error: unknown) => error instanceof WabaDeliveryError && error.deliveryStatus === "FAILED");
		assert.equal(bodies.length, 0);
		for (const scenario of ["timeout", "missing receipt", "rejection"]) {
			bodies.length = 0;
			send = () => {
				if (scenario === "timeout") throw { code: "ETIMEDOUT" };
				if (scenario === "rejection") throw rejected;
				return { messages: [{ id: " " }] };
			};
			const expected = scenario === "rejection" ? "FAILED" : "UNKNOWN";
			await assert.rejects(client.sendMessage(video), (error: unknown) =>
				error instanceof WabaDeliveryError && error.deliveryStatus === expected);
			assert.equal(bodies.length, 1, "never dispatch the download link twice");
			assert.equal(uploads.length, 0, "a link cannot renew media");
			assert.equal(video.text, "Caption");
		}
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
		console.log("waba-whatsapp-client: real client media renewal, caption/type, upload failure, timeout and credential-free logs passed");
	} finally {
		for (const [id, cached] of previous) { if (cached) require.cache[id] = cached; else delete require.cache[id]; }
	}
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
