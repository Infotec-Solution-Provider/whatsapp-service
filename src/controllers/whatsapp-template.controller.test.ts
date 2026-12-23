import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import "express-async-errors";
import { handleRequestError } from "@rgranatodutra/http-errors";
import type { SessionData } from "../sdk-local";

test("manual catalog, card uploads and chat sends use the authenticated identity and ignore supplied routing", async () => {
	const previous = new Map<string, NodeModule | undefined>();
	function stub(path: string, value: unknown) {
		const id = require.resolve(path);
		previous.set(id, require.cache[id]);
		require.cache[id] = { id, filename: id, loaded: true, exports: { __esModule: true, default: value } } as NodeModule;
	}
	const actor: SessionData = { instance: "tenant", userId: 7, sectorId: 3, role: "ATIVO", name: "Operator" };
	const reads: unknown[][] = [];
	const uploads: unknown[][] = [];
	const sends: unknown[][] = [];
	stub("../services/auth.service", { fetchSessionData: async () => actor });
	stub("../services/parameters.service", {});
	stub("../services/sector-clients.service", { list: async () => [{ id: 12 }] });
	stub("../services/whatsapp.service", {
		getTemplates: async (...args: unknown[]) => { reads.push(args); return []; },
		uploadTemplateMedia: async (...args: unknown[]) => { uploads.push(args); return "89"; },
		sendTemplateInChat: async (...args: unknown[]) => { sends.push(args); },
	});
	const path = require.resolve("./whatsapp.controller");
	previous.set(path, require.cache[path]);
	delete require.cache[path];
	const app = express();
	app.use(express.json());
	app.use((require("./whatsapp.controller") as typeof import("./whatsapp.controller")).default.router);
	app.use(handleRequestError as unknown as express.ErrorRequestHandler);
	const server = app.listen(0, "127.0.0.1");
	await new Promise<void>(resolve => server.once("listening", resolve));
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		const url = (id = 12) => `http://127.0.0.1:${address.port}/api/whatsapp/${id}/templates`;
		const headers = { authorization: "session" };
		assert.equal((await fetch(url())).status, 401);
		assert.equal((await fetch(url(13), { headers })).status, 400);
		const catalog = await fetch(url() + "?purpose=automation&instance=foreign", { headers });
		assert.equal(catalog.headers.get("cache-control"), "no-store");
		assert.deepEqual(reads, [[12, actor.instance]]);

		const upload = (bytes: Uint8Array<ArrayBuffer>) => {
			const body = new FormData();
			body.append("media", new Blob([bytes], { type: "image/png" }), "cartao.png");
			return fetch(url() + "/media", { method: "POST", headers, body });
		};
		assert.equal((await fetch(url() + "/media", { method: "POST" })).status, 401);
		assert.equal((await upload(Uint8Array.of(0, 1))).status, 400);
		assert.equal(uploads.length, 0);
		const png = Uint8Array.from(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0XkAAAAASUVORK5CYII=", "base64"));
		assert.deepEqual(await (await upload(png)).json(), { mediaId: "89" });
		assert.deepEqual(uploads, [[actor, 12, { bytes: Buffer.from(png), contentType: "image/png" }]]);

		const send = (chatId: number | null) => fetch(url() + "/send", {
			method: "POST", headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify({ chatId, contactId: 20, to: "untrusted", agentId: 9, instance: "foreign", data: { expectedClientId: 12 } })
		});
		assert.equal((await send(null)).status, 400);
		assert.equal((await send(34)).status, 201);
		assert.deepEqual(sends, [[actor, 12, { expectedClientId: 12 }, 34, 20]]);
	} finally {
		await new Promise<void>(resolve => server.close(() => resolve()));
		for (const [id, cached] of previous) { if (cached) require.cache[id] = cached; else delete require.cache[id]; }
	}
});
