import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deleteOriginalAvatar, readOriginalAvatarFile, uploadOriginalAvatar } from "./contact-avatar-files";

test("transfers original bytes above the thumbnail limit to private file storage", async () => {
	const directory = await mkdtemp(join(tmpdir(), "inpulse-avatar-file-test-"));
	const photo = Buffer.alloc(2 * 1024 * 1024 + 1, 73);
	const serviceKey = "fixture-profile-photo-authorization";
	let stored: Buffer | null = null;
	let storedPath: string | undefined;
	const server = createServer(async (req, res) => {
		if (req.headers.authorization !== `Bearer ${serviceKey}`) {
			res.writeHead(401).end();
			return;
		}
		if (req.method === "PUT") {
			assert.match(req.url ?? "", /^\/api\/internal\/whatsapp\/profile-photos\/fixture\/[a-f0-9]{64}$/);
			assert.equal(req.headers["content-type"], "image/png");
			storedPath = req.url;
			const chunks: Buffer[] = [];
			for await (const chunk of req) chunks.push(chunk);
			stored = Buffer.concat(chunks);
			res.writeHead(204).end();
		} else if (req.method === "GET" && req.url === storedPath && stored) {
			res.writeHead(200, { "Content-Type": "image/png", "Content-Length": stored.length }).end(stored);
		} else if (req.method === "DELETE" && req.url === storedPath) {
			stored = null;
			res.writeHead(204).end();
		} else {
			res.writeHead(404).end();
		}
	});
	const urlName = "FILES_WHATSAPP_PROFILE_PHOTO_URL";
	const tokenName = "FILES_WHATSAPP_PROFILE_PHOTO_TOKEN";
	const previousUrl = process.env[urlName];
	const previousToken = process.env[tokenName];
	server.listen(0, "127.0.0.1");
	await new Promise<void>(resolve => server.once("listening", resolve));
	try {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		process.env[urlName] = `http://127.0.0.1:${address.port}`;
		process.env[tokenName] = serviceKey;
		const path = join(directory, "fixture.png");
		await writeFile(path, photo);
		const signal = AbortSignal.timeout(10_000);
		const { key } = await uploadOriginalAvatar("fixture", path, photo.length, "image/png", signal);
		assert.deepEqual(stored, photo);
		assert.equal(await readOriginalAvatarFile("another", key, signal), null);
		const original = await readOriginalAvatarFile("fixture", key, signal);
		assert.ok(original);
		assert.equal(original.contentLength, String(photo.length));
		const chunks: Buffer[] = [];
		for await (const chunk of original.stream) chunks.push(chunk);
		assert.deepEqual(Buffer.concat(chunks), photo);
		await deleteOriginalAvatar("fixture", key);
		assert.equal(await readOriginalAvatarFile("fixture", key, signal), null);
	} finally {
		if (previousUrl === undefined) delete process.env[urlName]; else process.env[urlName] = previousUrl;
		if (previousToken === undefined) delete process.env[tokenName]; else process.env[tokenName] = previousToken;
		await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
		await rm(directory, { recursive: true, force: true });
	}
});
