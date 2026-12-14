import assert from "node:assert/strict";
import type { WppChat } from "@prisma/client";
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
	let sends = 0;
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
		for (const path of ["./prisma.service", "./instances.service", "./internal-chats.service", "./contacts.service"])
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
		for (const provider of ["gupshup", "remote", "waba", "wwebjs"])
			stub(`../whatsapp-client/${provider}-whatsapp-client`, class {});
		stub("./messages.service", {
			insertMessage: async (data: Record<string, unknown>) => {
				inserted.push(data);
				return { id: 42, ...data };
			},
			updateMessage: async (id: number, data: { status: string; fileId?: unknown }) => {
				if (data.fileId !== undefined) assert.equal(typeof data.fileId, "number", "Prisma expects an integer fileId");
				updates.push({ id, status: data.status });
				return { id, ...inserted.at(-1), ...data };
			},
		});
		stub("./messages-distribution.service", {
			notifyMessage: async (_process: unknown, message: { status: string }) => { notified.push(message.status); },
		});
		const path = require.resolve("./whatsapp.service");
		previous.set(path, require.cache[path]);
		delete require.cache[path];
		const service: typeof WhatsappService = require(path).default;
		Object.defineProperty(service, "getClient", { value: () => ({ id: 6, instance: "tenant-test", _phone: "12025550101",
			sendMessage: async (options: SendMessageOptions) => {
				sends++;
				if (failure) throw failure;
				assert.ok("fileId" in options);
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
		console.log("waba-legacy-send-status: provider certainty and confirmation with a multipart attachment passed");
	} finally {
		globalThis.setTimeout = timer;
		for (const [path, cached] of previous) {
			if (cached) require.cache[path] = cached;
			else delete require.cache[path];
		}
	}
}

void run().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
