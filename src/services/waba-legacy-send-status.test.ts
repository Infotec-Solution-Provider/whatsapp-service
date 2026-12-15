import assert from "node:assert/strict";
import type { WppChat, WppSector } from "@prisma/client";
import type { SessionData } from "../sdk-local";
import type { SendMessageOptions } from "../types/whatsapp-instance.types";
import type WhatsappService from "./whatsapp.service";
import { WabaDeliveryError } from "../utils/waba-send";

async function run(): Promise<void> {
	const previous = new Map<string, NodeModule | undefined>();
	const isolate = (path: string, exports: unknown) => {
		const resolved = require.resolve(path);
		previous.set(resolved, require.cache[resolved]);
		require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports } as NodeModule;
	};
	const stub = (path: string, value: unknown) => isolate(path, { __esModule: true, default: value });
	const timer = globalThis.setTimeout;
	const inserted: Array<Record<string, unknown>> = [];
	const updates: Array<{ id: number; status: string }> = [];
	const notified: string[] = [];
	const forwarded: Array<Record<string, unknown>> = [];
	let sends = 0;
	let asLink = false;
	let failHistory = false;
	let sourceId: string | null = "wamid.source";
	let failure: WabaDeliveryError | null = new WabaDeliveryError("FAILED", "A Meta recusou a mídia.");
	const attachment = { id: 123, public_id: "test-pdf", name: "arquivo.pdf", mime_type: "application/pdf", size: 1000 };
	const session = { instance: "tenant-test", name: "Operator", userId: 22 } as SessionData;
	class SilentProcess { log() {} success() {} failed() {} }
	try {
		isolate("@in.pulse-crm/utils", {
			Logger: { info() {}, debug() {}, error() {} },
			sanitizeErrorMessage: (error: unknown) => error instanceof Error ? error.message : String(error),
		});
		stub("../utils/processing-logger", SilentProcess);
		stub("./contacts.service", { findContactByAddress: async () => ({ id: 32 }) });
		stub("./prisma.service", {
			wppChat: { findFirst: async () => ({ id: 43 }) },
			wppMessage: { findMany: async () => [{ id: 88, wabaId: sourceId, type: "video", body: "Teste",
				fileId: attachment.id, fileName: attachment.name, fileType: attachment.mime_type, fileSize: String(attachment.size) }] },
		});
		for (const path of ["./instances.service", "./internal-chats.service"])
			stub(path, new Proxy({}, { get() { throw new Error(`Unexpected external dependency: ${path}`); } }));
		stub("./ready-messages.service", {
			getReadyMessageForSend: async (_session: SessionData, id: number) => {
				assert.equal(id, 51);
				return { id, fileId: attachment.id };
			},
		});
		stub("./files.service", {
			fetchFileMetadata: async (id: number) => { assert.equal(id, 123); return attachment; },
			getFileDownloadUrl: () => "http://files.test/document",
			getPublicFileUrl: () => "https://files.test/document",
		});
		class WabaStub {}
		stub("../whatsapp-client/waba-whatsapp-client", WabaStub);
		for (const provider of ["gupshup", "remote", "wwebjs"])
			stub(`../whatsapp-client/${provider}-whatsapp-client`, class {});
		stub("./messages.service", {
			insertMessage: async (data: Record<string, unknown>) => {
				if (failHistory && data["status"] === "SENT") throw new Error("Cannot save history");
				inserted.push(data);
				return { id: 42, ...data };
			},
			updateMessage: async (id: number, data: { status: string; fileId?: unknown }) => {
				if (asLink && data.status === "SENT") assert.equal(data.fileId, null);
				else if (data.fileId !== undefined) assert.equal(typeof data.fileId, "number", "Prisma expects an integer fileId");
				if (failHistory && data.status === "SENT") throw new Error("Cannot save history");
				updates.push({ id, status: data.status });
				return { id, ...inserted.at(-1), ...data };
			},
		});
		stub("./messages-distribution.service", {
			notifyMessage: async (_process: unknown, message: { status: string; isForwarded?: boolean }) => {
				notified.push(message.status);
				if (message.isForwarded) forwarded.push(message);
			},
		});
		const path = require.resolve("./whatsapp.service");
		previous.set(path, require.cache[path]);
		delete require.cache[path];
		const service: typeof WhatsappService = require(path).default;
		Object.defineProperty(service, "getClient", { value: () => Object.assign(new WabaStub(), { id: 6, instance: "tenant-test", _phone: "12025550101",
			forwardMessage: async (to: string, id: string) => {
				assert.ok(["12025550102", "12025550103"].includes(to));
				assert.equal(id, "wamid.source");
				sends++;
				if (failure) throw failure;
				if (!asLink) return;
				return { wabaId: "wamid.forward", type: "text", body: "Teste\n\nhttps://files.test/document",
					fileId: null, fileName: null, fileType: null, fileSize: null };
			},
			sendMessage: async (options: SendMessageOptions) => {
				sends++;
				if (failure) throw failure;
				assert.ok("fileId" in options);
				if (asLink) return {
					wabaId: "wamid.link", type: "text",
					body: [options.text, options.publicFileUrl].filter(Boolean).join("\n\n"),
				};
				return { fileId: options.fileId, wabaId: "wamid.attachment" };
			},
		}) });
		// Only the artificial bot typing delay runs on a timer in this isolated harness.
		globalThis.setTimeout = ((callback: () => void) => { queueMicrotask(callback); return 0; }) as unknown as typeof setTimeout;
		for (const method of ["operator", "bot"] as const) {
			for (const deliveryStatus of ["FAILED", "UNKNOWN"] as const) {
				inserted.length = updates.length = notified.length = sends = 0;
				failure = new WabaDeliveryError(deliveryStatus, `Provider outcome ${deliveryStatus}`);
				const promise = method === "operator"
					? service.sendMessage(session, 6,
						"12025550102", { contactId: 32, chatId: 43, text: "Teste" })
					: service.sendBotMessage("12025550102", 6, {
						chat: { id: 43, instance: "tenant-test", contactId: 32, sectorId: 1 } as WppChat, text: "Teste",
					});
				await assert.rejects(promise);
				const expected = deliveryStatus === "FAILED" ? "ERROR" : "UNKNOWN";
				assert.equal(inserted.length, 1);
				assert.equal(inserted[0]!["status"], "PENDING");
				assert.deepEqual(updates, [{ id: 42, status: expected }], `${method} must preserve provider certainty`);
				assert.deepEqual(notified, method === "operator" ? ["PENDING", expected] : [expected]);
				assert.equal(sends, 1, `${method} must never retry a failed or uncertain dispatch`);
			}
		}
		inserted.length = updates.length = notified.length = sends = 0;
		failure = null;
		const saved = await service.sendMessage(session, 6, "12025550102", {
			contactId: 32,
			chatId: 43,
			text: "Teste",
			readyMessageId: "51",
			fileId: "123",
		});
		assert.equal(saved.fileId, attachment.id);
		assert.equal(saved.wabaId, "wamid.attachment");
		assert.deepEqual(updates, [{ id: 42, status: "SENT" }]);
		assert.deepEqual(notified, ["PENDING", "SENT"]);
		assert.equal(sends, 1);
		asLink = true;
		Object.assign(attachment, { name: "video.mp4", mime_type: "video/mp4", size: 29_992_423 });
		for (const method of ["operator", "bot"] as const) {
			inserted.length = updates.length = notified.length = sends = 0;
			const sendLink = () => method === "operator"
				? service.sendMessage(session, 6, "12025550102", {
					contactId: 32, chatId: 43, text: "Teste", fileId: "123",
				})
				: service.sendBotMessage("12025550102", 6, {
					chat: { id: 43, instance: "tenant-test", contactId: 32, sectorId: 1 } as WppChat,
					text: "", fileId: 123,
				});
			const linked = await sendLink();
			assert.equal(inserted[0]?.["fileId"], attachment.id);
			assert.equal(linked.wabaId, "wamid.link");
			assert.equal(linked.body, method === "operator" ? "*Operator*: Teste\n\nhttps://files.test/document" : "https://files.test/document");
			assert.equal(linked.type, "text");
			for (const key of ["fileId", "fileName", "fileType", "fileSize"] as const) assert.equal(linked[key], null);
			assert.deepEqual(updates, [{ id: 42, status: "SENT" }]);
			assert.deepEqual(notified, method === "operator" ? ["PENDING", "SENT"] : ["SENT"]);
			assert.equal(sends, 1);

			// A local write failure cannot turn an accepted link into a failed dispatch.
			failHistory = true;
			inserted.length = updates.length = notified.length = sends = 0;
			await assert.rejects(sendLink(), /link.*aceito.*não reenvie/i);
			assert.deepEqual(updates, []);
			assert.deepEqual(notified, method === "operator" ? ["PENDING"] : []);
			assert.equal(sends, 1);
			failHistory = false;
		}
		inserted.length = updates.length = notified.length = sends = 0;
		const auto = await service.sendAutoReplyMessage("tenant-test", { defaultClientId: 6 } as WppSector, "12025550102", "Teste", 123);
		assert.equal(auto?.body, "Teste\n\nhttps://files.test/document");
		assert.equal(auto?.wabaId, "wamid.link");
		assert.equal(auto?.type, "text");
		for (const key of ["fileId", "fileName", "fileType", "fileSize"]) assert.equal(inserted[0]?.[key], null);
		assert.deepEqual(notified, ["SENT"]);
		assert.equal(sends, 1);
		failHistory = true;
		inserted.length = updates.length = notified.length = sends = 0;
		assert.equal(await service.sendAutoReplyMessage("tenant-test", { defaultClientId: 6 } as WppSector, "12025550102", "Teste", 123), undefined);
		assert.equal(sends, 1);
		assert.equal(inserted.length, 0);
		assert.deepEqual(notified, []);
		sends = 0;
		await service.forwardMessages(session, 6, [88], "whatsapp", [{ id: "12025550102", isGroup: false }]);
		assert.equal(sends, 1);
		assert.equal(inserted[0]?.["status"], "PENDING");
		assert.deepEqual(updates, []);
		assert.deepEqual(notified, []);
		failHistory = false;
		for (const link of [true, false]) {
			asLink = link;
			inserted.length = updates.length = notified.length = forwarded.length = sends = 0;
			await service.forwardMessages(session, 6, [88], "whatsapp", [{ id: "12025550102", isGroup: false }]);
			assert.equal(sends, 1);
			assert.equal(inserted.length, 1);
			assert.deepEqual(notified, ["SENT"]);
			assert.equal(forwarded[0]?.["id"], 42);
			assert.equal(forwarded[0]?.["body"], link ? "Teste\n\nhttps://files.test/document" : "Teste");
			assert.equal(forwarded[0]?.["type"], link ? "text" : "video");
			assert.equal(forwarded[0]?.["fileId"], link ? null : attachment.id);
			assert.equal(forwarded[0]?.["wabaId"], link ? "wamid.forward" : undefined);
			assert.equal(inserted[0]?.["status"], "PENDING");
			assert.deepEqual(updates, [{ id: 42, status: "SENT" }]);
		}
		for (const status of ["FAILED", "UNKNOWN"] as const) {
			asLink = true;
			failure = new WabaDeliveryError(status, "No link confirmation");
			inserted.length = updates.length = notified.length = forwarded.length = sends = 0;
			await service.forwardMessages(session, 6, [88], "whatsapp", [{ id: "12025550102", isGroup: false }]);
			assert.equal(sends, 1);
			assert.deepEqual(notified, [status === "FAILED" ? "ERROR" : "UNKNOWN"]);
			assert.equal(forwarded[0]?.["fileId"], attachment.id);
			assert.equal(forwarded[0]?.["body"], "Teste");
			inserted.length = updates.length = notified.length = sends = 0;
			const rejected = await service.sendAutoReplyMessage("tenant-test", { defaultClientId: 6 } as WppSector, "12025550102", "Teste", 123);
			assert.equal(rejected, undefined);
			assert.equal(sends, 1);
			assert.equal(inserted.length, 0);
			assert.deepEqual(notified, []);
		}
		failure = null;
		inserted.length = updates.length = notified.length = forwarded.length = sends = 0;
		await service.forwardMessages(session, 6, [88], "whatsapp", [
			{ id: "12025550102", isGroup: false }, { id: "12025550103", isGroup: false },
		]);
		assert.equal(sends, 2);
		assert.deepEqual(notified, ["SENT", "SENT"]);
		assert.deepEqual(forwarded.map(m => m["to"]), ["12025550102", "12025550103"]);
		assert.ok(forwarded.every(m => m["fileId"] === null));

		sourceId = null;
		inserted.length = updates.length = notified.length = forwarded.length = sends = 0;
		await service.forwardMessages(session, 6, [88], "whatsapp", [{ id: "12025550102", isGroup: false }]);
		assert.equal(sends, 0);
		assert.deepEqual(notified, ["ERROR"]);
		assert.equal(forwarded[0]?.["fileId"], attachment.id);
		console.log("waba-legacy-send-status: provider outcomes, multipart and download links for operators, bots, auto replies and forwards passed");
	} finally {
		globalThis.setTimeout = timer;
		for (const [path, cached] of previous) {
			if (cached) require.cache[path] = cached;
			else delete require.cache[path];
		}
	}
}

void run().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
