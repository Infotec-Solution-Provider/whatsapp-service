import type { Prisma } from "@prisma/client";
import { tenantSqlEnabled } from "../../tenant-sql/registry";
import { tenantSqlInstanceNames } from "../../tenant-sql/router";
import { withDatabaseTenant } from "../../utils/database-tenant-context";
import {
	WhatsAppControlError, requestManagedChannelHost, resolveManagedRemoteChannel, type RemoteChannelScope
} from "../whatsapp-control.service";
import {
	CONTACT_PAGE_SIZE, ContactImportFailure, hashSource, parseContactPage, type ContactImportRun
} from "./contact-import.contract";
import { MysqlContactImportRepository, missingContactImportTable, type ContactImportJob } from "./contact-import.repository";

const PAGE_INTERVAL_MS = 2_000;
const MAX_ATTEMPTS = 4;

export class ContactImportService {
	private timer: ReturnType<typeof setTimeout> | null = null;
	private running: Promise<void> | null = null;
	private stopped = true;

	constructor(
		private readonly jobs = new MysqlContactImportRepository(),
		private readonly dependencies = { resolveManagedRemoteChannel, requestManagedChannelHost, tenantSqlEnabled, tenantSqlInstanceNames }
	) {}

	private async supported(scope: RemoteChannelScope, clientId: number,
		target: Awaited<ReturnType<typeof resolveManagedRemoteChannel>>): Promise<boolean> {
		const payload = await this.dependencies.requestManagedChannelHost(target, scope, clientId, "get", "");
		return typeof payload === "object" && payload !== null && "contactImportSupported" in payload && payload.contactImportSupported === true;
	}

	public async status(scope: RemoteChannelScope, clientId: number): Promise<{ available: boolean; run: ContactImportRun | null }> {
		let target;
		try {
			target = await this.dependencies.resolveManagedRemoteChannel(scope, clientId);
		} catch (error) {
			if (error instanceof WhatsAppControlError && error.status === 503) return { available: false, run: await this.read(scope, clientId) };
			throw error;
		}
		let run: ContactImportRun | null;
		try {
			run = await this.jobs.read(scope.instance, clientId);
		} catch (error) {
			if (missingContactImportTable(error)) return { available: false, run: null };
			throw new WhatsAppControlError(503, "Não foi possível consultar a importação.");
		}
		try {
			return { available: await this.supported(scope, clientId, target), run };
		} catch (error) {
			if (error instanceof WhatsAppControlError) return { available: false, run };
			throw error;
		}
	}

	private async read(scope: RemoteChannelScope, clientId: number): Promise<ContactImportRun | null> {
		try {
			return await this.jobs.read(scope.instance, clientId);
		} catch (error) {
			if (missingContactImportTable(error)) return null;
			throw new WhatsAppControlError(503, "Não foi possível consultar a importação.");
		}
	}

	public async enqueue(scope: RemoteChannelScope, clientId: number): Promise<ContactImportRun> {
		const target = await this.dependencies.resolveManagedRemoteChannel(scope, clientId);
		try {
			if (!await this.supported(scope, clientId, target)) {
				throw new WhatsAppControlError(409, "Este canal não oferece importação de contatos.");
			}
		} catch (error) {
			if (error instanceof WhatsAppControlError && [404, 405].includes(error.status)) {
				throw new WhatsAppControlError(409, "Este canal não oferece importação de contatos.");
			}
			throw error;
		}
		try {
			return await this.jobs.enqueue(scope, clientId, hashSource(target.base));
		} catch {
			throw new WhatsAppControlError(503, "A fila de importação não está disponível.");
		}
	}

	private async scopedTarget(job: ContactImportJob, tx?: Prisma.TransactionClient) {
		try {
			const target = await this.dependencies.resolveManagedRemoteChannel(job.scope, job.clientId, tx);
			if (hashSource(target.base) !== job.hostKey) throw new ContactImportFailure("scope");
			return target;
		} catch (error) {
			if (error instanceof WhatsAppControlError) throw new ContactImportFailure("scope");
			throw error;
		}
	}

	public async processOne(instance: string): Promise<void> {
		const job = await this.jobs.claim(instance);
		if (!job) return;
		await withDatabaseTenant(instance, async () => {
			try {
				const target = await this.scopedTarget(job);
				const previous = job.sessionId && job.sourceAccount
					? { sessionId: job.sessionId, sourceAccount: job.sourceAccount } : null;
				if (job.cursor && !previous) throw new ContactImportFailure("storage");
				const params = { limit: CONTACT_PAGE_SIZE, ...(job.cursor && previous ? { cursor: job.cursor, ...previous } : {}) };
				let payload: unknown;
				try {
					payload = await this.dependencies.requestManagedChannelHost(target, job.scope, job.clientId, "get", "/contacts", undefined, params);
				} catch (error) {
					if (error instanceof WhatsAppControlError) {
						if (error.status === 409) throw new ContactImportFailure("source");
						if (error.status === 503 || error.status === 429) throw new ContactImportFailure("offline", true);
					}
					throw new ContactImportFailure("provider");
				}
				const page = parseContactPage(payload, previous, job.cursor);
				await this.jobs.writePage(job, page, async (tx) => {
					const current = await this.scopedTarget(job, tx);
					return job.scope.sectorId ? [job.scope.sectorId] : current.sectors.map((sector) => sector.id);
				});
			} catch (error) {
				const failure = error instanceof ContactImportFailure ? error : new ContactImportFailure("storage", true);
				await this.jobs.fail(job, failure.problem, failure.retry && job.attempts + 1 < MAX_ATTEMPTS);
			}
		});
	}

	private async tick() {
		const instances = this.dependencies.tenantSqlEnabled() ? this.dependencies.tenantSqlInstanceNames() : await this.jobs.dueCentralInstances();
		for (const instance of instances) {
			if (this.stopped) break;
			try {
				await this.processOne(instance);
			} catch (error) {
				if (!missingContactImportTable(error)) console.warn("[contact-import] Falha ao processar a fila de um tenant.");
			}
		}
	}

	private schedule() {
		if (this.stopped) return;
		this.timer = setTimeout(() => {
			this.timer = null;
			this.running = this.tick().catch((error) => {
				if (!missingContactImportTable(error)) console.warn("[contact-import] Falha ao consultar a fila.");
			}).finally(() => {
				this.running = null;
				this.schedule();
			});
		}, PAGE_INTERVAL_MS);
		this.timer.unref();
	}

	public start() {
		if (!this.stopped || !process.env["WWEBJS_CONTROL_HOSTS"]?.trim() ||
			Buffer.byteLength(process.env["WWEBJS_SESSION_MANAGEMENT_TOKEN"]?.trim() ?? "") < 32) return;
		this.stopped = false;
		this.schedule();
	}

	public async stop() {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		await this.running;
	}
}

export default new ContactImportService();
