import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { test } from "node:test";
import express from "express";
import "express-async-errors";
import { handleRequestError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";
import type { ChatScope } from "../utils/chat-scope";

const saved = new Map<string, NodeModule | undefined>();
function stub(path: string, exports: object) {
	const filename = require.resolve(path);
	saved.set(filename, require.cache[filename]);
	require.cache[filename] = { filename, loaded: true, exports: { __esModule: true, ...exports } } as NodeModule;
}

const owner: SessionData = { instance: "fixture", userId: 7, sectorId: 3, role: "ATIVO", name: "Fixture" };
const sessions = new Map([
	["owner", owner],
	["other-operator", { ...owner, userId: 8 }],
	["other-tenant", { ...owner, instance: "other" }],
	["disabled", { ...owner, instance: "disabled" }],
]);
const photo = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0XkAAAAASUVORK5CYII=", "base64");
const reads: number[] = [];
const scopes: ChatScope[] = [];

for (const path of [
	"../services/prisma.service",
	"../services/chat-priority.service",
	"../services/chat-sector-transfer",
	"../services/session-changes/session-changes.service",
	"../services/chat-user-preferences.service",
	"../services/public-report-fields.service",
	"../services/transfer-history.service",
	"../services/parameters.service",
	"../services/crm-holiday-schedule.service",
	"../triage/runtime",
]) stub(path, {});
const pass: express.RequestHandler = (_req, _res, next) => next();
stub("../middlewares/only-local.middleware", { default: pass });
stub("../middlewares/public-bi-auth.middleware", { default: pass });
stub("../middlewares/public-bi-rate-limit.middleware", { default: pass });
stub("../middlewares/protected-read", { default: () => pass });
stub("../services/auth.service", {
	default: {
		fetchSessionData: async (authorization: string) => {
			const session = sessions.get(authorization);
			assert.ok(session);
			return session;
		},
	},
});
stub("../services/chats.service", {
	default: {
		getChatById: async (id: number, scope: ChatScope) => {
			scopes.push(scope);
			return scope.instance === owner.instance && [42, 43].includes(id)
				? { id, userId: owner.userId, walletId: null }
				: null;
		},
	},
});
stub("../services/contact-avatar-routing.service", {
	contactAvatarsEnabled: (instance: string) => instance !== "disabled",
	readOriginalContactAvatar: async (_session: SessionData, chat: { id: number }) => {
		reads.push(chat.id);
		return chat.id === 42 ? {
			stream: Readable.from(photo), contentType: "image/png", contentLength: String(photo.length),
		} : null;
	},
});
const controller = (require("./chats.controller") as typeof import("./chats.controller")).default;
for (const [filename, previous] of saved) {
	if (previous) require.cache[filename] = previous;
	else delete require.cache[filename];
}

test("the original photo requires an authenticated chat scope and returns private unmodified bytes", async () => {
	const app = express();
	app.use(controller.router);
	app.use(handleRequestError as unknown as express.ErrorRequestHandler);
	const server = app.listen(0, "127.0.0.1");
	await new Promise<void>(resolve => server.once("listening", resolve));
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const get = (id: number, authorization?: string) =>
			fetch(`http://127.0.0.1:${address.port}/api/whatsapp/chats/${id}/avatar/original`, {
				headers: authorization ? { Authorization: authorization } : {},
			});
		assert.equal((await get(42)).status, 401);
		assert.equal((await get(42, "other-operator")).status, 404);
		assert.equal((await get(42, "other-tenant")).status, 404);
		assert.equal((await get(42, "disabled")).status, 404);
		assert.deepEqual(reads, []);

		const missing = await get(43, "owner");
		assert.equal(missing.status, 404);
		assert.equal(missing.headers.get("cache-control"), "private, no-store");

		const response = await get(42, "owner");
		assert.equal(response.status, 200);
		assert.equal(response.headers.get("content-type"), "image/png");
		assert.equal(response.headers.get("content-length"), String(photo.length));
		assert.equal(response.headers.get("cache-control"), "private, no-store");
		assert.equal(response.headers.get("vary"), "Authorization");
		assert.equal(response.headers.get("x-content-type-options"), "nosniff");
		assert.deepEqual(Buffer.from(await response.arrayBuffer()), photo);
		assert.deepEqual(scopes.at(-1), { instance: owner.instance, actor: owner });
		assert.deepEqual(reads, [43, 42]);
	} finally {
		await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
	}
});
