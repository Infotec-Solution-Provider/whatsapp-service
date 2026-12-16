import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { normalizeDatabaseTenant } from "../../utils/database-tenant-context";
import { downloadContactAvatar, downloadContactAvatarOriginal } from "./contact-avatar-image";
import { deleteOriginalAvatar, originalAvatarStorageEnabled } from "./contact-avatar-files";
import { MysqlContactAvatarStore, type ContactAvatarCacheRow, type ContactAvatarCompletion, type ContactAvatarJob, type ContactAvatarStore } from "./contact-avatar-store";
import { CONTACT_AVATAR_MAX_AGE_MS, CONTACT_AVATAR_PROVIDER_INTERVAL_MS, CONTACT_AVATAR_REFRESH_MS, contactAvatarKey, normalizeContactAvatarTarget,
	type ContactAvatarOriginal, type ContactAvatarProviderResult, type ContactAvatarRefreshCause, type ContactAvatarState, type ContactAvatarTarget,
	type ContactAvatarVariant } from "./contact-avatar-types";

export { canonicalContactAvatarJid, contactAvatarKey, CONTACT_AVATAR_MAX_AGE_MS, CONTACT_AVATAR_REFRESH_MS } from "./contact-avatar-types";
export type { ContactAvatarOriginal, ContactAvatarProviderResult, ContactAvatarState, ContactAvatarTarget, ContactAvatarVariant } from "./contact-avatar-types";

const MINUTE_MS = 60000;
const POLL_MS = 2000;
const PRUNE_MS = MINUTE_MS;
const MAX_JOBS = 2;
const MAX_REQUEST_TARGETS = 100;
const PROVIDER_TIMEOUT_MS = 6000;
const IMAGE_TIMEOUT_MS = 10000;
const ORIGINAL_ATTEMPT_TIMEOUT_MS = 12000;
// Keep space inside the 30-second lease for committing the result.
const JOB_TIMEOUT_MS = 26000;
const RETRY_DELAYS = [15000, 60000] as const;

type Metrics = {
	requested: number;
	cacheHits: number;
	cacheMisses: number;
	processed: number;
	photos: number;
	absent: number;
	unavailable: number;
	imageErrors: number;
	originalRemovalErrors: number;
	storeErrors: number;
	leaseLost: number;
	pruned: number;
	eventErrors: number;
};

export interface ContactAvatarServiceOptions {
	instances: readonly string[];
	readProfile(target: ContactAvatarTarget, signal: AbortSignal, variant: ContactAvatarVariant): Promise<ContactAvatarProviderResult>;
	onChanged?(target: ContactAvatarTarget): void | Promise<void>;
	logMetrics?(metrics: Readonly<Metrics>): void;
	store?: ContactAvatarStore;
	loadThumbnail?: typeof downloadContactAvatar;
	loadOriginal?: typeof downloadContactAvatarOriginal;
	deleteOriginal?: typeof deleteOriginalAvatar;
}

export class ContactAvatarService {
	private readonly instances: ReadonlySet<string>;
	private readonly store: ContactAvatarStore;
	private readonly loadThumbnail: typeof downloadContactAvatar;
	private readonly loadOriginal: typeof downloadContactAvatarOriginal;
	private readonly deleteOriginal: typeof deleteOriginalAvatar;
	private readonly metrics: Metrics = {
		requested: 0, cacheHits: 0, cacheMisses: 0, processed: 0, photos: 0,
		absent: 0, unavailable: 0, imageErrors: 0, originalRemovalErrors: 0, storeErrors: 0, leaseLost: 0, pruned: 0, eventErrors: 0
	};
	private readonly active = new Set<Promise<void>>();
	private readonly unavailableUntil = new Map<string, number>();
	private readonly nextPruneAt = new Map<string, number>();
	private poll: Promise<void> | undefined;
	private pollTimer: NodeJS.Timeout | undefined;
	private reportTimer: NodeJS.Timeout | undefined;
	private tenantOffset = 0;

	constructor(private readonly options: ContactAvatarServiceOptions) {
		this.instances = new Set(options.instances.map(instance => normalizeDatabaseTenant(instance)).filter(instance => instance !== null));
		this.store = options.store ?? new MysqlContactAvatarStore();
		this.loadThumbnail = options.loadThumbnail ?? downloadContactAvatar;
		this.loadOriginal = options.loadOriginal ?? downloadContactAvatarOriginal;
		this.deleteOriginal = options.deleteOriginal ?? deleteOriginalAvatar;
	}

	public isEnabled(instance: string): boolean {
		return this.instances.has(instance);
	}

	public async requestRefresh(targets: readonly ContactAvatarTarget[], cause: ContactAvatarRefreshCause = "due"): Promise<void> {
		const byInstance = new Map<string, Map<string, ContactAvatarTarget>>();
		for (const target of targets.slice(0, MAX_REQUEST_TARGETS)) {
			const valid = this.normalize(target);
			if (!valid) continue;
			const group = byInstance.get(valid.instance) ?? new Map();
			group.set(contactAvatarKey(valid), valid);
			byInstance.set(valid.instance, group);
		}
		for (const [instance, group] of byInstance) {
			if ((this.unavailableUntil.get(instance) ?? 0) > Date.now()) continue;
			try {
				await this.store.enqueue(instance, [...group.values()], cause);
				this.metrics.requested += group.size;
			} catch {
				this.storeUnavailable(instance);
			}
		}
	}

	public async listCached(instance: string, targets: readonly ContactAvatarTarget[]): Promise<Map<string, { version: string | null; hasOriginal: boolean }>> {
		const result = new Map<string, { version: string | null; hasOriginal: boolean }>();
		if (!this.isEnabled(instance)) return result;
		const group = new Map<string, ContactAvatarTarget>();
		for (const target of targets) {
			const valid = target.instance === instance ? this.normalize(target) : null;
			if (valid) group.set(contactAvatarKey(valid), valid);
		}
		const rows = await this.readStates(instance, [...group.values()]);
		for (const row of rows) if (row.version || row.hasOriginal) {
			result.set(contactAvatarKey(row), { version: row.version, hasOriginal: row.hasOriginal });
		}
		this.metrics.cacheHits += result.size;
		this.metrics.cacheMisses += group.size - result.size;
		return result;
	}

	public async getState(target: ContactAvatarTarget): Promise<ContactAvatarState> {
		const valid = this.normalize(target);
		const row = valid ? (await this.readStates(valid.instance, [valid]))[0] : undefined;
		if (!row) return { state: "unavailable" };
		const picture = { ...(row.version ? { version: row.version } : {}), hasOriginal: row.hasOriginal };
		if (row.pending) {
			return { state: "pending", retryAfterMs: Math.max(2500, row.retryAfterMs), ...picture };
		}
		if (row.version || row.hasOriginal) return { state: "available", ...picture };
		return { state: "unavailable", ...picture, ...(row.retryAfterMs > 0 ? { retryAfterMs: row.retryAfterMs } : {}) };
	}

	public async readImage(target: ContactAvatarTarget, version: string): Promise<{ bytes: Buffer; contentType: "image/webp" } | null> {
		const valid = this.normalize(target);
		if (!valid || !/^[a-f0-9]{64}$/.test(version) || (this.unavailableUntil.get(valid.instance) ?? 0) > Date.now()) return null;
		try {
			const bytes = await this.store.readImage(valid, version);
			return bytes ? { bytes, contentType: "image/webp" } : null;
		} catch {
			this.storeUnavailable(valid.instance);
			return null;
		}
	}

	public async readOriginal(target: ContactAvatarTarget): Promise<ContactAvatarOriginal | null> {
		const valid = this.normalize(target);
		if (!valid || (this.unavailableUntil.get(valid.instance) ?? 0) > Date.now()) return null;
		try {
			return await this.store.readOriginal(valid);
		} catch {
			// The original is optional and unavailable while its migration is missing.
			return null;
		}
	}

	public snapshotMetrics(): Readonly<Metrics> {
		return { ...this.metrics };
	}

	public start(): void {
		if (this.pollTimer || this.instances.size === 0) return;
		this.pollTimer = setInterval(() => { void this.runCycle(); }, POLL_MS);
		this.pollTimer.unref();
		if (this.options.logMetrics) {
			let last = this.snapshotMetrics();
			this.reportTimer = setInterval(() => {
				const current = this.snapshotMetrics();
				if (Object.keys(current).some(key => current[key as keyof Metrics] !== last[key as keyof Metrics])) {
					try { this.options.logMetrics?.(current); } catch { this.metrics.eventErrors++; }
					last = current;
				}
			}, MINUTE_MS);
			this.reportTimer.unref();
		}
	}

	public async stop(): Promise<void> {
		clearInterval(this.pollTimer);
		clearInterval(this.reportTimer);
		this.pollTimer = undefined;
		this.reportTimer = undefined;
		await this.poll;
		await Promise.allSettled(this.active);
	}

	public runCycle(): Promise<void> {
		if (this.poll) return this.poll;
		this.poll = this.schedule().finally(() => { this.poll = undefined; });
		return this.poll;
	}

	private normalize(target: ContactAvatarTarget): ContactAvatarTarget | null {
		return this.isEnabled(target.instance) ? normalizeContactAvatarTarget(target) : null;
	}

	private async readStates(instance: string, targets: readonly ContactAvatarTarget[]): Promise<ContactAvatarCacheRow[]> {
		if (targets.length === 0 || (this.unavailableUntil.get(instance) ?? 0) > Date.now()) return [];
		try { return await this.store.readStates(instance, targets); }
		catch { this.storeUnavailable(instance); return []; }
	}

	private storeUnavailable(instance: string): void {
		this.metrics.storeErrors++;
		this.unavailableUntil.set(instance, Date.now() + 15000);
	}

	private async schedule(): Promise<void> {
		const instances = [...this.instances];
		if (instances.length === 0) return;
		const start = this.tenantOffset;
		this.tenantOffset = (start + 1) % instances.length;
		for (let offset = 0; offset < instances.length; offset++) {
			const instance = instances[(start + offset) % instances.length]!;
			if ((this.unavailableUntil.get(instance) ?? 0) > Date.now()) continue;
			try {
				if ((this.nextPruneAt.get(instance) ?? 0) <= Date.now()) {
					this.nextPruneAt.set(instance, Date.now() + PRUNE_MS);
					this.metrics.pruned += await this.store.prune(instance);
				}
				if (this.active.size >= MAX_JOBS) continue;
				for (const clientId of await this.store.listDueSessions(instance)) {
					if (this.active.size >= MAX_JOBS) break;
					const job = await this.store.claim(instance, clientId);
					if (!job) continue;
					const task = this.process(job).catch(() => { this.storeUnavailable(instance); });
					this.active.add(task);
					void task.then(() => { this.active.delete(task); });
				}
			} catch {
				this.storeUnavailable(instance);
			}
		}
	}

	private async readProvider(job: ContactAvatarJob, variant: ContactAvatarVariant, attempt: AbortSignal): Promise<ContactAvatarProviderResult> {
		const signal = AbortSignal.any([attempt, AbortSignal.timeout(PROVIDER_TIMEOUT_MS)]);
		if (signal.aborted) return { status: "unavailable" };
		let timeout: (() => void) | undefined;
		try {
			const expiry = new Promise<ContactAvatarProviderResult>(resolve => {
				timeout = () => resolve({ status: "unavailable" });
				signal.addEventListener("abort", timeout, { once: true });
			});
			return await Promise.race([this.options.readProfile(job, signal, variant), expiry]);
		} catch {
			return { status: "unavailable" };
		} finally {
			if (timeout) signal.removeEventListener("abort", timeout);
		}
	}

	private async readCompletion(job: ContactAvatarJob, variant: ContactAvatarVariant, attempt: AbortSignal):
		Promise<ContactAvatarCompletion | undefined> {
		const result = await this.readProvider(job, variant, attempt);
		if (result.status === "photo") {
			try {
				const full = variant === "image" ? await this.loadOriginal(result.url, job.instance, attempt) : undefined;
				if (full && !full.thumbnail) return { status: "original", original: full.original, refreshAfterMs: CONTACT_AVATAR_REFRESH_MS };
				const bytes = full?.thumbnail ?? await this.loadThumbnail(
					result.url, AbortSignal.any([attempt, AbortSignal.timeout(IMAGE_TIMEOUT_MS)])
				);
				return { status: "photo", bytes, version: createHash("sha256").update(bytes).digest("hex"),
					refreshAfterMs: CONTACT_AVATAR_REFRESH_MS, hardExpirationMs: CONTACT_AVATAR_MAX_AGE_MS,
					...(full ? { original: full.original } : {}) };
			} catch {
				this.metrics.imageErrors++;
			}
		} else if (result.status === "absent") {
			return { status: "absent", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS };
		}
		return undefined;
	}

	private async process(job: ContactAvatarJob): Promise<void> {
		const deadline = AbortSignal.timeout(JOB_TIMEOUT_MS);
		const retryDelay = RETRY_DELAYS[job.attempts];
		const defer = { status: "unavailable", refreshAfterMs: CONTACT_AVATAR_REFRESH_MS, retry: false } as const;
		let completion: ContactAvatarCompletion | undefined;
		let cooldownMs = 0;

		if (await this.store.hasActiveConversation(job)) {
			const startedAt = performance.now();
			const tryOriginal = this.options.loadOriginal !== undefined || originalAvatarStorageEnabled();
			if (tryOriginal) {
				const originalAttempt = AbortSignal.any([deadline, AbortSignal.timeout(ORIGINAL_ATTEMPT_TIMEOUT_MS)]);
				completion = await this.readCompletion(job, "image", originalAttempt);
			}
			if (completion?.status !== "photo") {
				const wait = tryOriginal ? CONTACT_AVATAR_PROVIDER_INTERVAL_MS - (performance.now() - startedAt) : 0;
				if (wait > 0) await delay(Math.ceil(wait));
				if (!tryOriginal || await this.store.hasActiveConversation(job)) {
					const previewStartedAt = performance.now();
					const preview = await this.readCompletion(job, "preview", deadline);
					completion = completion?.status === "original"
						? (preview?.status === "photo" ? { ...preview, original: completion.original } : completion)
						: preview;
					cooldownMs = Math.max(0, Math.ceil(CONTACT_AVATAR_PROVIDER_INTERVAL_MS - (performance.now() - previewStartedAt)));
				} else if (completion?.status !== "original") {
					completion = defer;
				}
			}
		} else {
			completion = defer;
		}
		completion ??= retryDelay === undefined ? defer : {
			status: "unavailable", refreshAfterMs: retryDelay + Math.floor(Math.random() * 5000), retry: true
		};
		const proposed = "original" in completion ? completion.original : undefined;
		const saved = await this.store.complete(job, completion, cooldownMs).catch(async error => {
			if (proposed) {
				const live = await this.store.readOriginal(job).catch(() => undefined);
				if (live !== undefined && live?.key !== proposed.key) await this.removeOriginal(job.instance, proposed);
			}
			throw error;
		});
		if (!saved) {
			this.metrics.leaseLost++;
			if (proposed) await this.removeOriginal(job.instance, proposed);
			return;
		}
		if (saved.retiredOriginal) await this.removeOriginal(job.instance, saved.retiredOriginal);
		this.metrics.processed++;
		if (completion.status === "photo" || completion.status === "original") this.metrics.photos++;
		else this.metrics[completion.status]++;
		if (saved.changed && this.options.onChanged) {
			void Promise.resolve().then(() => this.options.onChanged?.(job)).catch(() => { this.metrics.eventErrors++; });
		}
	}

	private async removeOriginal(instance: string, original: ContactAvatarOriginal) {
		try {
			await this.deleteOriginal(instance, original.key);
		} catch {
			this.metrics.originalRemovalErrors++;
		}
	}
}
