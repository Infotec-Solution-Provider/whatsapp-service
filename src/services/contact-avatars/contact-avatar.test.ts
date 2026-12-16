import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { contactAvatarCdnUrl, makeContactAvatarThumbnail } from "./contact-avatar-image";
import type { ContactAvatarCacheRow, ContactAvatarCompletion, ContactAvatarJob, ContactAvatarStore } from "./contact-avatar-store";
import { canonicalContactAvatarJid, CONTACT_AVATAR_MAX_AGE_MS, contactAvatarKey, ContactAvatarService,
	CONTACT_AVATAR_REFRESH_MS, type ContactAvatarOriginal, type ContactAvatarTarget, type ContactAvatarVariant } from "./contact-avatar.service";
import type { ContactAvatarRefreshCause } from "./contact-avatar-types";

const target: ContactAvatarTarget = {
	instance: "selected", clientId: 3, sessionKey: "a".repeat(64), contactId: 7, jid: "5511888888888@s.whatsapp.net"
};

class StubStore implements ContactAvatarStore {
	public enqueued: ContactAvatarTarget[] = [];
	public rows: ContactAvatarCacheRow[] = [];
	public jobs: ContactAvatarJob[] = [];
	public completions: ContactAvatarCompletion[] = [];
	public bytes: Buffer | null = null;
	public original: ContactAvatarOriginal | null = null;
	public cooldowns: number[] = [];
	public retiredOriginal: ContactAvatarOriginal | undefined;
	public leaseLost = false;
	public causes: ContactAvatarRefreshCause[] = [];
	public active = true;

	public async enqueue(_instance: string, targets: readonly ContactAvatarTarget[], cause: ContactAvatarRefreshCause = "due") {
		this.enqueued.push(...targets);
		this.causes.push(cause);
	}
	public async hasActiveConversation(_target: ContactAvatarTarget) { return this.active; }
	public async readStates(_instance: string, targets: readonly ContactAvatarTarget[]) {
		const keys = new Set(targets.map(contactAvatarKey));
		return this.rows.filter(row => keys.has(contactAvatarKey(row)));
	}
	public async readImage(_target: ContactAvatarTarget, _version: string) { return this.bytes; }
	public async readOriginal(_target: ContactAvatarTarget) { return this.original; }
	public async listDueSessions(_instance: string) { return [...new Set(this.jobs.map(job => job.clientId))]; }
	public async claim(_instance: string, _clientId: number) { return this.jobs.shift() ?? null; }
	public async complete(_job: ContactAvatarJob, completion: ContactAvatarCompletion, cooldownMs = 0) {
		this.completions.push(completion);
		this.cooldowns.push(cooldownMs);
		return this.leaseLost ? null : {
			changed: completion.status !== "unavailable",
			...(this.retiredOriginal ? { retiredOriginal: this.retiredOriginal } : {}),
		};
	}
	public async prune(_instance: string) { return 0; }
}

test("only enabled tenant targets are accepted, with canonical per-channel and per-session identity", async () => {
	const store = new StubStore();
	const worker = new ContactAvatarService({ instances: [target.instance], store, readProfile: async () => ({ status: "absent" }) });
	await worker.requestRefresh([
		target, { ...target, jid: "5511888888888:1@c.us" }, { ...target, jid: "5511888888888@lid" },
		{ ...target, clientId: 4 }, { ...target, sessionKey: "b".repeat(64) }, { ...target, instance: "other" },
		{ ...target, jid: "5511888888888@g.us" }, { ...target, jid: "5511888888888" }
	]);
	assert.equal(store.enqueued.length, 4);
	assert.equal(new Set(store.enqueued.map(contactAvatarKey)).size, 4);
	await worker.requestRefresh([target], "conversation-start");
	assert.deepEqual(store.causes, ["due", "conversation-start"]);
	assert.equal(canonicalContactAvatarJid("55555:8@LID"), "55555@lid");
	const version = "c".repeat(64);
	store.rows = [{ ...target, pending: 1, version, retryAfterMs: 0, hasOriginal: false }];
	assert.deepEqual(await worker.getState(target), { state: "pending", version, retryAfterMs: 2500, hasOriginal: false });
	assert.deepEqual(await worker.getState({ ...target, instance: "other" }), { state: "unavailable" });
	assert.deepEqual(await worker.getState({ ...target, sessionKey: "b".repeat(64) }), { state: "unavailable" });
	assert.deepEqual(await worker.listCached(target.instance, [target]),
		new Map([[contactAvatarKey(target), { version, hasOriginal: false }]]));
	store.rows = [{ ...target, pending: 0, version: null, retryAfterMs: 50123, hasOriginal: true }];
	assert.deepEqual(await worker.getState(target), { state: "available", hasOriginal: true });
	assert.deepEqual(await worker.listCached(target.instance, [target]),
		new Map([[contactAvatarKey(target), { version: null, hasOriginal: true }]]));
	assert.equal(await worker.readImage(target, "invalid"), null);
	assert.equal(await worker.readOriginal(target), null);
	store.original = { key: "a".repeat(64) };
	assert.deepEqual(await worker.readOriginal(target), store.original);
	assert.equal(await worker.readOriginal({ ...target, instance: "other" }), null);
	assert.equal(await worker.readOriginal({ ...target, jid: "5511888888888@g.us" }), null);
});

test("the first provider lookup stores the original and the thumbnail separately", async () => {
	const store = new StubStore();
	const variantCalls: ContactAvatarVariant[] = [];
	const thumbnail = Buffer.from("thumbnail");
	const original: ContactAvatarOriginal = { key: "a".repeat(64) };
	store.retiredOriginal = { key: "b".repeat(64) };
	const removed: string[] = [];
	store.jobs = [{ ...target, leaseToken: "1", attempts: 0 }];
	const worker = new ContactAvatarService({
		instances: [target.instance], store,
		loadOriginal: async () => ({ thumbnail, original }),
		deleteOriginal: async (_instance, key) => { removed.push(key); },
		loadThumbnail: async () => { throw new Error("unexpected preview download"); },
		readProfile: async (_entry, _signal, variant) => {
			variantCalls.push(variant);
			return { status: "photo", url: "https://pps.whatsapp.net/fixture" };
		}
	});
	await worker.runCycle();
	await worker.stop();
	assert.deepEqual(variantCalls, ["image"]);
	assert.deepEqual(store.completions, [{
		status: "photo", version: createHash("sha256").update(thumbnail).digest("hex"), bytes: thumbnail,
		refreshAfterMs: CONTACT_AVATAR_REFRESH_MS, hardExpirationMs: CONTACT_AVATAR_MAX_AGE_MS,
		original
	}]);
	assert.deepEqual(store.cooldowns, [0]);
	assert.deepEqual(removed, [store.retiredOriginal.key]);
});

test("an uploaded original can be saved without a thumbnail and a lost lease cleans its upload", async () => {
	const store = new StubStore();
	const original = { key: "a".repeat(64) };
	const removed: string[] = [];
	const job = { ...target, leaseToken: "1", attempts: 0 };
	const worker = new ContactAvatarService({
		instances: [target.instance], store,
		loadOriginal: async () => ({ original, thumbnail: null }),
		deleteOriginal: async (_instance, key) => { removed.push(key); },
		readProfile: async (_entry, _signal, variant) => variant === "image"
			? { status: "photo", url: "https://pps.whatsapp.net/fixture" }
			: { status: "unavailable" },
	});
	store.jobs = [job];
	await worker.runCycle();
	await worker.stop();
	assert.deepEqual(store.completions, [{ status: "original", original, refreshAfterMs: CONTACT_AVATAR_REFRESH_MS }]);
	assert.deepEqual(removed, []);
	store.leaseLost = true;
	store.jobs = [job];
	await worker.runCycle();
	await worker.stop();
	assert.deepEqual(removed, [original.key]);
});

test("worker renews a photo, erases a confirmed absence and backs off transient failures", async () => {
	const store = new StubStore();
	const changed: number[] = [];
	const image = Buffer.from("fixture-thumbnail");
	const worker = new ContactAvatarService({
		instances: [target.instance], store, loadThumbnail: async () => image,
		loadOriginal: async () => { throw new Error("CONTACT_AVATAR_FORMAT"); },
		readProfile: async (entry, _signal, variant) =>
			entry.clientId === 3 ? { status: "photo", url: "https://pps.whatsapp.net/fixture" } :
				(entry.clientId === 4 && variant === "preview") || (entry.clientId === 5 && variant === "image")
					? { status: "absent" } : { status: "unavailable" },
		onChanged: entry => { changed.push(entry.clientId); }
	});
	store.jobs = [
		{ ...target, leaseToken: "1", attempts: 0 },
		{ ...target, clientId: 4, leaseToken: "2", attempts: 0 },
		{ ...target, clientId: 5, leaseToken: "3", attempts: 0 },
		{ ...target, clientId: 6, leaseToken: "4", attempts: 2 }
	];
	await worker.runCycle();
	await worker.stop();
	await worker.runCycle();
	await worker.stop();
	const photo = store.completions.find(completion => completion.status === "photo");
	assert.deepEqual(photo, { status: "photo", version: createHash("sha256").update(image).digest("hex"), bytes: image,
		refreshAfterMs: CONTACT_AVATAR_REFRESH_MS, hardExpirationMs: CONTACT_AVATAR_MAX_AGE_MS });
	assert.deepEqual(store.completions.find(completion => completion.status === "absent"), { status: "absent", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS });
	const retry = store.completions.find(completion => completion.status === "unavailable" && completion.retry);
	assert.ok(retry && retry.refreshAfterMs >= 15000 && retry.refreshAfterMs < 20000,
		"missing originals do not erase photos when preview lookup is transiently unavailable");
	assert.deepEqual(store.completions.find(completion => completion.status === "unavailable" && !completion.retry),
		{ status: "unavailable", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS, retry: false });
	assert.deepEqual(changed.sort(), [3, 4]);
	assert.equal(worker.snapshotMetrics().processed, 4);
	assert.equal(worker.snapshotMetrics().imageErrors, 1);
	assert.equal(store.cooldowns.length, 4);
	assert.ok(store.cooldowns.every(cooldownMs => cooldownMs > 0 && cooldownMs <= 3000));
});

test("worker skips a closed contact before provider access and rechecks it before fallback", async () => {
	const store = new StubStore();
	const variants: ContactAvatarVariant[] = [];
	const worker = new ContactAvatarService({
		instances: [target.instance],
		store,
		loadOriginal: async () => { throw new Error("unexpected load"); },
		readProfile: async (_target, _signal, variant) => {
			variants.push(variant);
			store.active = false;
			return { status: "unavailable" };
		}
	});
	store.jobs = [{ ...target, leaseToken: "closed", attempts: 0 }];
	store.active = false;
	await worker.runCycle();
	await worker.stop();
	assert.deepEqual(variants, []);

	store.jobs = [{ ...target, leaseToken: "closes-after-image", attempts: 0 }];
	store.active = true;
	await worker.runCycle();
	await worker.stop();
	assert.deepEqual(variants, ["image"]);
	assert.deepEqual(store.completions, [
		{ status: "unavailable", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS, retry: false },
		{ status: "unavailable", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS, retry: false }
	]);
});

test("only HTTPS profile CDN names are accepted", () => {
	assert.equal(contactAvatarCdnUrl("https://pps.whatsapp.net/v/image?signature=secret")?.hostname, "pps.whatsapp.net");
	assert.equal(contactAvatarCdnUrl("https://media.example.cdn.whatsapp.net/v/image")?.hostname, "media.example.cdn.whatsapp.net");
	assert.equal(contactAvatarCdnUrl("https://scontent-iad3-1.fbcdn.net/v/image")?.hostname, "scontent-iad3-1.fbcdn.net");
	for (const unsafe of ["https://pps.whatsapp.net.attacker.example", "http://pps.whatsapp.net", "http://127.0.0.1",
		"https://pps.whatsapp.net@127.0.0.1", "https://user@pps.whatsapp.net", "https://pps.whatsapp.net:444/x",
		"https://pps.whatsapp.net/x#fragment", "https://pps.whatsapp.net\\sensitive", "https://facebook.com/"]) {
		assert.equal(contactAvatarCdnUrl(unsafe), null, unsafe);
	}
});

test("ffmpeg converts a PNG over pipes to bounded WebP and rejects non-images", {
	skip: spawnSync("ffmpeg", ["-version"], { windowsHide: true, stdio: "ignore" }).status !== 0
}, async () => {
	const fixture = spawnSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "color=c=red:s=320x160",
		"-frames:v", "1", "-threads", "1", "-c:v", "png", "-f", "image2pipe", "pipe:1"], { windowsHide: true });
	assert.equal(fixture.status, 0, fixture.stderr.toString());
	const result = await makeContactAvatarThumbnail(fixture.stdout);
	assert.equal(result.toString("ascii", 0, 4), "RIFF");
	assert.equal(result.toString("ascii", 8, 12), "WEBP");
	assert.ok(result.length < fixture.stdout.length);
	await assert.rejects(makeContactAvatarThumbnail(Buffer.from("<html>")), /CONTACT_AVATAR_FORMAT/);
});
