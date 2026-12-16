import assert from "node:assert/strict";
import { currentDatabaseTenant } from "../utils/database-tenant-context";
import { Prisma, PrismaClient } from "@prisma/client";
import { createTenantSqlRouter } from "../tenant-sql/router";
import PrismaOperatorOutboundRepository from "./operator-outbound.repository";
import { OperatorOutboundService } from "./operator-outbound.service";
import { deliverOperatorMessage, type OperatorDeliveryClient } from "../utils/operator-send-delivery";
import { REMOTE_RECONCILIATION_DELAY_MS, REMOTE_RECONCILIATION_MAX_AGE_MS } from "./operator-outbound.service";
import {
	OperatorOutboundEnqueueInput,
	OperatorOutboundHandler,
	OperatorOutboundRequestError,
} from "./operator-outbound.types";

// This adapter exercises the REAL repository/worker with isolated transactions,
// uniqueness, rollback and controlled failures. It never connects to a database.
// It does not substitute for validating MySQL migrations and locking in a pilot.
type Row = Record<string, any>;
type State = { messages: Row[]; jobs: Row[]; nextMessageId: number };

function matches(row: Row, where: Row = {}): boolean {
	return Object.entries(where).every(([key, condition]) => {
		if (key === "OR") return (condition as Row[]).some((branch) => matches(row, branch));
		if (key === "AND") return (condition as Row[]).every((branch) => matches(row, branch));
		if (key === "instance_userId_idempotencyKey") {
			assert.deepEqual(Object.keys(condition).sort(), ["idempotencyKey", "instance", "userId"]);
			return matches(row, condition);
		}
		const actual = row[key];
		if (condition && typeof condition === "object" && !(condition instanceof Date)) {
			return Object.entries(condition).every(([operator, expected]: [string, any]) => {
				switch (operator) {
					case "lte": return actual !== null && actual <= expected;
					case "gte": return actual !== null && actual >= expected;
					case "gt": return actual !== null && actual > expected;
					case "not": return actual !== expected;
					case "in": return expected.includes(actual);
					case "notIn": return !expected.includes(actual);
					default: throw new Error(`Unsupported mock predicate ${operator}`);
				}
			});
		}
		return actual === condition;
	});
}

function applyData(row: Row, data: Row): void {
	for (const [key, value] of Object.entries(data)) {
		row[key] = value && typeof value === "object" && "increment" in value ? row[key] + value.increment : structuredClone(value);
	}
}

class IsolatedDatabase {
	state: State = { messages: [], jobs: [], nextMessageId: 1 };
	failReceipt = false;
	failTransactions = false;
	failJobCreate = false;
	beforeExpiredReadReturns: (() => Promise<void>) | null = null;
	jobQueries: Row[] = [];
	private tail = Promise.resolve();
	constructor(readonly now: () => Date) {}

	private async locked<T>(operation: () => Promise<T> | T): Promise<T> {
		let release!: () => void;
		const previous = this.tail;
		this.tail = new Promise<void>((resolve) => { release = resolve; });
		await previous;
		try { return await operation(); }
		finally { release(); }
	}

	client(): PrismaClient { return this.api() as unknown as PrismaClient; }

	private api(transactionState?: State): Row {
		const execute = async <T>(operation: (state: State) => T): Promise<T> => {
			if (transactionState) return operation(transactionState);
			return this.locked(() => operation(this.state));
		};
		const delegate = (table: "messages" | "jobs"): Row => {
			const read = (state: State, row: Row | undefined, args: Row): any => {
				if (!row) return null;
				const result = structuredClone(row);
				if (args["include"]?.message) result["message"] = structuredClone(state.messages.find((message) => message["id"] === row["messageId"]));
				return result;
			};
			return {
				findUnique: (args: Row) => execute((state) => read(state, state[table].find((row) => matches(row, args["where"])), args)),
				findUniqueOrThrow: (args: Row) => execute((state) => {
					const row = state[table].find((entry) => matches(entry, args["where"]));
					assert.ok(row, "Expected persisted row");
					return read(state, row, args);
				}),
				findMany: async (args: Row) => {
					if (table === "jobs") this.jobQueries.push(structuredClone(args));
					const result = await execute((state) => {
						const rows = state[table].filter((row) => matches(row, args["where"]));
						const orders = args["orderBy"] ? (Array.isArray(args["orderBy"]) ? args["orderBy"] : [args["orderBy"]]) : [];
						rows.sort((a, b) => {
							for (const order of orders) for (const [key, direction] of Object.entries(order)) {
								if (a[key] < b[key]) return direction === "asc" ? -1 : 1;
								if (a[key] > b[key]) return direction === "asc" ? 1 : -1;
							}
							return 0;
						});
						return rows.slice(0, args["take"] ?? 100).map((row) => read(state, row, args));
					});
					if (table === "jobs" && args["where"]?.status === "PROCESSING" && this.beforeExpiredReadReturns) {
						const hook = this.beforeExpiredReadReturns;
						this.beforeExpiredReadReturns = null;
						await hook();
					}
					return result;
				},
				create: async (args: Row): Promise<Row> => {
					if (table === "jobs" && args["data"].message?.create) {
						const nested = async (state: State) => {
							const snapshot = structuredClone(state);
							const tx = this.api(snapshot);
							const { message, ...data } = args["data"];
							const created = await tx["wppMessage"].create({ data: message.create });
							const job = await tx["operatorOutboundSend"].create({ ...args, data: { ...data, messageId: created.id } });
							Object.assign(state, snapshot);
							return job;
						};
						return transactionState ? nested(transactionState) : this.locked(() => nested(this.state));
					}
					return execute((state) => {
					const data = structuredClone(args["data"]);
					if (table === "jobs" && this.failJobCreate) throw new Error("Job insert failed");
					if (table === "jobs" && state.jobs.some((job) => job["instance"] === data.instance && job["userId"] === data.userId && job["idempotencyKey"] === data.idempotencyKey)) {
						throw new Prisma.PrismaClientKnownRequestError("Duplicate scope/key", { code: "P2002", clientVersion: "test" });
					}
					const row = table === "messages" ? {
						id: state.nextMessageId++, wwebjsId: null, wwebjsIdStanza: null, wabaId: null,
						gupshupId: null, gupshupRequestId: null, isForwarded: false, isEdited: false,
						quotedId: null, chatId: null, contactId: null, statusTimestamp: null, fileId: null,
						fileName: null, fileType: null, fileSize: null, agentId: null, billingCategory: null, ...data,
					} : {
						id: `job-${state.jobs.length + 1}`, status: "PENDING", remoteJobId: null, providerOutcome: null,
						attemptStartedAt: null, attemptCount: 0, nextAttemptAt: this.now(), lockedBy: null,
						lockedUntil: null, error: null, createdAt: this.now(), updatedAt: this.now(),
						completedAt: null, notificationPending: false, ...data,
					};
					state[table].push(row);
					return read(state, row, args);
					});
				},
				updateMany: (args: Row) => execute((state) => {
					if (this.failReceipt && args["data"]?.providerOutcome) throw new Error("Database unavailable after provider accepted");
					const rows = state[table].filter((row) => matches(row, args["where"]));
					rows.forEach((row) => applyData(row, args["data"]));
					return { count: rows.length };
				}),
				update: (args: Row) => execute((state) => {
					const row = state[table].find((entry) => matches(entry, args["where"]));
					assert.ok(row);
					applyData(row, args["data"]);
					return read(state, row, args);
				}),
			};
		};
		return {
			wppMessage: delegate("messages"), operatorOutboundSend: delegate("jobs"),
			$transaction: async (callback: (tx: Row) => Promise<unknown>) => this.locked(async () => {
				if (this.failTransactions) throw new Prisma.PrismaClientKnownRequestError("Transaction already closed: expired", { code: "P2028", clientVersion: "test" });
				const snapshot = structuredClone(this.state);
				const result = await callback(this.api(snapshot));
				this.state = snapshot;
				return result;
			}),
		};
	}
}

function input(overrides: Partial<OperatorOutboundEnqueueInput> = {}): OperatorOutboundEnqueueInput {
	return {
		instance: "tenant-a", userId: 7, clientId: 9, idempotencyKey: "attempt-1", payloadHash: "a".repeat(64),
		deliveryMode: "DIRECT", payload: { options: { text: "hello" } },
		message: { instance: "tenant-a", from: "551100000000", to: "551199999999", type: "chat", body: "hello", timestamp: "1788868800", sentAt: new Date(), status: "PENDING" },
		...overrides,
	};
}

function fixture(
	handler: Partial<OperatorOutboundHandler> = {},
	serviceOptions: NonNullable<ConstructorParameters<typeof OperatorOutboundService>[1]> = { retryMs: 100 },
) {
	let clock = Date.now() + 1_000;
	let sends = 0;
	let notifications = 0;
	const errors: unknown[] = [];
	const db = new IsolatedDatabase(() => new Date(clock));
	const repository = new PrismaOperatorOutboundRepository(db.client());
	const options = { now: () => new Date(clock), lockMs: 1_000, onError: (error: unknown) => errors.push(error), ...serviceOptions };
	const configured: OperatorOutboundHandler = {
		deliver: async () => { sends++; return { status: "SENT", result: { wwebjsId: "provider-message-1" } }; },
		onMessage: async () => { notifications++; },
		...handler,
	};
	const worker = () => { const service = new OperatorOutboundService(repository, options); service.setHandler(configured); return service; };
	return {
		db, repository, service: worker(), worker, configured, errors,
		advance: (milliseconds = 1_001) => { clock += milliseconds; },
		now: () => new Date(clock), sends: () => sends, notifications: () => notifications,
		job: () => db.state.jobs[0]!, message: () => db.state.messages[0]!,
	};
}

const tests: Array<[string, () => Promise<void>]> = [];
const test = (name: string, body: () => Promise<void>) => tests.push([name, body]);

test("tenant SQL outbound keeps healthy tenants moving while a peer database is unavailable", async () => {
	const now = () => new Date(Date.now() + 1_000);
	const first = new IsolatedDatabase(now);
	const second = new IsolatedDatabase(now);
	const down = new Error("missing tenant database");
	const errors: unknown[] = [];
	let releasePeer!: () => void;
	const unavailable = new Promise<void>((resolve) => { releasePeer = resolve; });
	const tenants = new Map<string, Record<string, any>>([
		["tenant-down", { operatorOutboundSend: { findMany: async () => { await unavailable; throw down; } } }],
		["tenant-a", first.client()],
		["tenant-b", second.client()],
	]);
	const repository = new PrismaOperatorOutboundRepository(createTenantSqlRouter(new Map(), tenants) as PrismaClient);
	const service = new OperatorOutboundService(repository, {
		now, concurrency: 1, workerTenants: () => [...tenants.keys()], onError: (error) => errors.push(error),
	});
	let active = 0;
	let maxActive = 0;
	let finished!: () => void;
	const notified = new Promise<void>((resolve) => { finished = resolve; });
	const delivered: string[] = [];
	const notifications: string[] = [];
	service.setHandler({
		deliver: async (job) => {
			assert.equal(currentDatabaseTenant(), job.instance);
			maxActive = Math.max(maxActive, ++active);
			await new Promise<void>((resolve) => setImmediate(resolve));
			active--;
			delivered.push(job.instance);
			return { status: "SENT" };
		},
		onMessage: async (message) => {
			assert.equal(currentDatabaseTenant(), message.instance);
			notifications.push(message.instance);
			if (notifications.length === 2) finished();
		},
	});
	await Promise.all(["tenant-a", "tenant-b"].map((instance) => service.enqueue(input({ instance, message: { ...input().message, instance } }))));

	const cycle = service.processOnce();
	let timeout: NodeJS.Timeout | undefined;
	try {
		await Promise.race([notified, new Promise<never>((_, reject) => {
			timeout = setTimeout(() => reject(new Error("Healthy tenant waited for unavailable peer")), 1_000);
		})]);
		assert.deepEqual(delivered.sort(), ["tenant-a", "tenant-b"]);
		assert.equal(maxActive, 1);
		assert.deepEqual(errors, []);
	} finally {
		clearTimeout(timeout);
		releasePeer();
		await cycle;
	}
	assert.deepEqual(errors, [down]);
	await service.processOnce();
	assert.deepEqual(errors, [down], "Unavailable tenant must back off between scans");
	assert.equal(first.state.jobs[0]?.["notificationPending"], false);
	assert.equal(second.state.jobs[0]?.["notificationPending"], false);
});

test("worker tenant context survives delivery and transactional finalization without leaking", async () => {
	const observed: string[] = [];
	const f = fixture({
		deliver: async (item) => {
			await Promise.resolve();
			assert.equal(currentDatabaseTenant(), item.instance);
			observed.push(`deliver:${item.instance}`);
			return { status: "SENT", result: { wwebjsId: `receipt-${item.instance}` } };
		},
		finalize: async (_tx, message) => {
			assert.equal(currentDatabaseTenant(), message.instance);
			observed.push(`finalize:${message.instance}`);
		},
		onMessage: async (message) => {
			await Promise.resolve();
			assert.equal(currentDatabaseTenant(), message.instance);
			observed.push(`notify:${message.instance}`);
		},
	});
	await Promise.all(["tenant-a", "tenant-b"].map((instance) => f.service.enqueue(input({ instance, message: { ...input().message, instance } }))));
	await f.service.processOnce();
	assert.deepEqual(f.errors, []);
	assert.deepEqual(observed.sort(), ["deliver:tenant-a", "deliver:tenant-b", "finalize:tenant-a", "finalize:tenant-b", "notify:tenant-a", "notify:tenant-b"]);
	assert.equal(currentDatabaseTenant(), null);
});

test("enqueue commits message and job without an interactive transaction", async () => {
	const f = fixture();
	f.db.failTransactions = true;
	const result = await f.service.enqueue(input());
	assert.equal(result.created, true);
	assert.equal(result.job.messageId, result.message.id);
	assert.equal(result.message.status, "PENDING");
	assert.equal(f.db.state.jobs.length, 1);
	assert.equal(f.db.state.messages.length, 1);
	assert.equal(f.sends(), 0);
});

test("approved send validation runs in the enqueue transaction and a replay never writes", async () => {
	const f = fixture();
	let allowed = false;
	let validations = 0;
	const checked = input({ validateBeforeEnqueue: async (tx) => {
		validations++;
		assert.equal(currentDatabaseTenant(), checked.instance);
		assert.equal(await tx.operatorOutboundSend.findUnique({ where: {
			instance_userId_idempotencyKey: { instance: checked.instance, userId: checked.userId, idempotencyKey: checked.idempotencyKey }
		} }), null);
		if (!allowed) throw new Error("Reviewed destination changed");
	} });
	await assert.rejects(f.service.enqueue(checked), /Reviewed destination changed/);
	assert.equal(f.db.state.messages.length, 0);
	assert.equal(f.db.state.jobs.length, 0);
	allowed = true;
	const accepted = await f.service.enqueue(checked);
	assert.equal(accepted.created, true);
	allowed = false;
	const replay = await f.service.enqueue(checked);
	assert.equal(replay.created, false);
	assert.equal(replay.message.id, accepted.message.id);
	assert.equal(validations, 2);
	assert.equal(f.db.state.messages.length, 1);
	assert.equal(f.sends(), 0);
});

test("a failed nested job insert leaves no orphan message and permits the same key", async () => {
	const f = fixture();
	f.db.failJobCreate = true;
	await assert.rejects(f.service.enqueue(input()), /Job insert failed/);
	assert.equal(f.db.state.messages.length, 0);
	assert.equal(f.db.state.jobs.length, 0);
	assert.equal(f.sends(), 0);
	f.db.failJobCreate = false;
	const result = await f.service.enqueue(input());
	assert.equal(result.created, true);
	assert.equal(result.job.messageId, result.message.id);
});

test("concurrent duplicate requests commit one message/job and replay a lost HTTP response", async () => {
	const f = fixture();
	const [first, second] = await Promise.all([f.service.enqueue(input()), f.service.enqueue(input())]);
	assert.equal(first.message.id, second.message.id);
	assert.equal(Number(first.created) + Number(second.created), 1);
	assert.equal(f.db.state.messages.length, 1);
	assert.equal(f.db.state.jobs.length, 1);
	const replay = await f.service.enqueue(input());
	assert.equal(replay.created, false);
	assert.equal(replay.message.id, first.message.id);
	assert.equal(f.sends(), 0, "enqueue must only persist");
	await Promise.all([f.service.processOnce(), f.worker().processOnce()]);
	assert.equal(f.sends(), 1);
	assert.equal(f.message()["status"], "SENT");
});

test("same key conflicts on content/channel and remains isolated by authenticated scope", async () => {
	const f = fixture();
	await f.service.enqueue(input());
	for (const override of [{ payloadHash: "b".repeat(64) }, { clientId: 10 }, { deliveryMode: "REMOTE" as const }]) {
		await assert.rejects(f.service.enqueue(input(override)), (error: unknown) => error instanceof OperatorOutboundRequestError && error.statusCode === 409);
	}
	assert.equal(await f.service.lookup({ instance: "tenant-b", userId: 7 }, "attempt-1"), null);
	assert.equal(await f.service.lookup({ instance: "tenant-a", userId: 8 }, "attempt-1"), null);
	assert.equal(f.db.state.messages.length, 1);
});

test("startup unavailability defers DIRECT before recording intent", async () => {
	let ready = false;
	const f = fixture({ preflight: async () => ready });
	await f.service.enqueue(input());
	await f.service.processOnce();
	assert.equal(f.job()["status"], "PENDING");
	assert.equal(f.job()["attemptStartedAt"], null);
	assert.equal(f.sends(), 0);
	ready = true;
	f.advance();
	await f.service.processOnce();
	assert.equal(f.sends(), 1);
});

test("restart before provider intent reclaims and sends once", async () => {
	const f = fixture();
	const { job } = await f.service.enqueue(input());
	await f.repository.claim(job.id, "crashed-before-intent", f.now(), new Date(f.now().getTime() + 1_000));
	f.advance();
	await f.worker().processOnce();
	assert.equal(f.sends(), 1);
	assert.equal(f.message()["status"], "SENT");
});

test("intent commits without an interactive transaction and preserves the first submission time", async () => {
	const f = fixture();
	const { job } = await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	await f.repository.claim(job.id, "owner", f.now(), new Date(f.now().getTime() + 1_000));
	f.db.failTransactions = true;
	const firstStartedAt = f.now();
	assert.equal(await f.repository.markAttemptStarted(job.id, "owner", firstStartedAt), true);
	assert.equal(f.job()["attemptCount"], 1);
	assert.deepEqual(f.job()["attemptStartedAt"], firstStartedAt);
	f.advance(100);
	assert.equal(await f.repository.markAttemptStarted(job.id, "owner", f.now()), true);
	assert.equal(f.job()["attemptCount"], 2);
	assert.deepEqual(f.job()["attemptStartedAt"], firstStartedAt);
});

test("expired or invalid ownership cannot record either a first or repeated intent", async () => {
	for (const started of [false, true]) {
		for (const invalid of ["expired", "token", "status", "missing"]) {
			const f = fixture();
			const { job } = await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
			await f.repository.claim(job.id, "owner", f.now(), new Date(f.now().getTime() + 1_000));
			if (started) await f.repository.markAttemptStarted(job.id, "owner", f.now());
			if (invalid === "expired") f.advance(1_000);
			if (invalid === "token") f.job()["lockedBy"] = "new-owner";
			if (invalid === "status") f.job()["status"] = "PENDING";
			const before = structuredClone(f.job());
			assert.equal(await f.repository.markAttemptStarted(invalid === "missing" ? "missing" : job.id, "owner", f.now()), false);
			assert.deepEqual(f.job(), before);
		}
	}
});

test("ownership changed between intent checks prevents a stale worker from incrementing", async () => {
	const f = fixture();
	const { job } = await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	await f.repository.claim(job.id, "owner", f.now(), new Date(f.now().getTime() + 1_000));
	await f.repository.markAttemptStarted(job.id, "owner", f.now());
	const firstStartedAt = f.job()["attemptStartedAt"];
	const client = f.db.client();
	const repository = new PrismaOperatorOutboundRepository({
		operatorOutboundSend: {
			updateMany: async (args: Prisma.OperatorOutboundSendUpdateManyArgs) => {
				const result = await client.operatorOutboundSend.updateMany(args);
				if (args.where?.attemptStartedAt === null) f.job()["lockedBy"] = "new-owner";
				return result;
			},
		},
	} as unknown as PrismaClient);
	assert.equal(await repository.markAttemptStarted(job.id, "owner", f.now()), false);
	assert.equal(f.job()["attemptCount"], 1);
	assert.deepEqual(f.job()["attemptStartedAt"], firstStartedAt);
	assert.equal(f.job()["lockedBy"], "new-owner");
});

test("database errors in either intent write propagate without trying another write", async () => {
	for (const started of [false, true]) {
		const f = fixture();
		const { job } = await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
		await f.repository.claim(job.id, "owner", f.now(), new Date(f.now().getTime() + 1_000));
		if (started) await f.repository.markAttemptStarted(job.id, "owner", f.now());
		const before = structuredClone(f.job());
		const client = f.db.client();
		const failure = new Error("Database connection lost during intent update");
		let writes = 0;
		const repository = new PrismaOperatorOutboundRepository({
			operatorOutboundSend: {
				updateMany: async (args: Prisma.OperatorOutboundSendUpdateManyArgs) => {
					writes++;
					if (writes === (started ? 2 : 1)) throw failure;
					return client.operatorOutboundSend.updateMany(args);
				},
			},
		} as unknown as PrismaClient);
		await assert.rejects(repository.markAttemptStarted(job.id, "owner", f.now()), (error: unknown) => error === failure);
		assert.equal(writes, started ? 2 : 1);
		assert.deepEqual(f.job(), before);
	}
});

test("a failed intent write never dispatches and a later recovery sends only once", async () => {
	const f = fixture();
	await f.service.enqueue(input());
	const mark = f.repository.markAttemptStarted.bind(f.repository);
	const failure = new Error("Database unavailable before intent was written");
	f.repository.markAttemptStarted = async () => { throw failure; };
	await f.service.processOnce();
	assert.equal(f.sends(), 0);
	assert.equal(f.job()["attemptStartedAt"], null);
	assert.equal(f.job()["attemptCount"], 0);
	assert.deepEqual(f.errors, [failure]);
	f.repository.markAttemptStarted = mark;
	f.advance();
	await f.worker().processOnce();
	assert.equal(f.sends(), 1);
	assert.equal(f.message()["status"], "SENT");
});

test("a lost response after persisting DIRECT intent blocks automatic dispatch on recovery", async () => {
	const f = fixture();
	await f.service.enqueue(input());
	const mark = f.repository.markAttemptStarted.bind(f.repository);
	const failure = new Error("Database response lost after intent committed");
	f.repository.markAttemptStarted = async (...args) => { await mark(...args); throw failure; };
	await f.service.processOnce();
	assert.equal(f.sends(), 0);
	assert.equal(f.job()["attemptCount"], 1);
	assert.ok(f.job()["attemptStartedAt"]);
	assert.deepEqual(f.errors, [failure]);
	f.repository.markAttemptStarted = mark;
	f.advance();
	await f.worker().processOnce();
	assert.equal(f.sends(), 0);
	assert.equal(f.message()["status"], "UNKNOWN");
});

test("restart after DIRECT intent produces UNKNOWN without invoking provider again", async () => {
	const f = fixture();
	const { job } = await f.service.enqueue(input());
	await f.repository.claim(job.id, "crashed-after-intent", f.now(), new Date(f.now().getTime() + 1_000));
	await f.repository.markAttemptStarted(job.id, "crashed-after-intent", f.now());
	f.advance();
	await f.worker().processOnce();
	assert.equal(f.sends(), 0);
	assert.equal(f.job()["status"], "UNKNOWN");
	assert.equal(f.message()["status"], "UNKNOWN");
	assert.equal((await f.service.enqueue(input())).message.status, "UNKNOWN");
	await f.worker().processOnce();
	assert.equal(f.sends(), 0);
});

test("ambiguous provider failure is UNKNOWN; explicit rejection is ERROR", async () => {
	const unknown = fixture({ deliver: async () => { throw new Error("response lost after dispatch"); } });
	await unknown.service.enqueue(input());
	await unknown.service.processOnce();
	assert.equal(unknown.message()["status"], "UNKNOWN");
	const rejected = fixture({ deliver: async () => ({ status: "FAILED", error: "invalid recipient before dispatch" }) });
	await rejected.service.enqueue(input());
	await rejected.service.processOnce();
	assert.equal(rejected.message()["status"], "ERROR");
});

test("database failure after provider acceptance cannot cause a second DIRECT send", async () => {
	const f = fixture();
	await f.service.enqueue(input());
	f.db.failReceipt = true;
	await f.service.processOnce();
	assert.equal(f.sends(), 1);
	assert.equal(f.job()["status"], "PROCESSING");
	f.db.failReceipt = false;
	f.advance();
	await f.worker().processOnce();
	assert.equal(f.sends(), 1);
	assert.equal(f.message()["status"], "UNKNOWN");
});

test("durable provider receipt retries only transactional local finalization", async () => {
	let finalizeCalls = 0;
	const f = fixture({ finalize: async () => { if (++finalizeCalls === 1) throw new Error("pipeline database effect failed"); } });
	await f.service.enqueue(input());
	await f.service.processOnce();
	assert.equal(f.sends(), 1);
	assert.equal(f.message()["status"], "PENDING", "message and local effects must rollback together");
	assert.equal(f.job()["providerOutcome"].status, "SENT");
	f.advance();
	await f.worker().processOnce();
	assert.equal(f.sends(), 1);
	assert.equal(finalizeCalls, 2);
	assert.equal(f.message()["status"], "SENT");
	assert.equal(f.message()["wwebjsId"], "provider-message-1");
});

test("recovery re-reads a receipt saved after expired-candidate snapshot", async () => {
	const f = fixture();
	const { job } = await f.service.enqueue(input());
	await f.repository.claim(job.id, "slow-worker", f.now(), new Date(f.now().getTime() + 1_000));
	await f.repository.markAttemptStarted(job.id, "slow-worker", f.now());
	f.advance();
	f.db.beforeExpiredReadReturns = async () => { await f.repository.recordOutcome(job.id, "slow-worker", { status: "SENT", result: { wwebjsId: "late-confirmation" } }); };
	await f.worker().processOnce();
	assert.equal(f.sends(), 0);
	assert.equal(f.message()["status"], "SENT");
	assert.equal(f.message()["wwebjsId"], "late-confirmation");
});

test("stale lease tokens cannot dispatch or overwrite newer ownership", async () => {
	const f = fixture();
	const { job } = await f.service.enqueue(input());
	await f.repository.claim(job.id, "old", f.now(), new Date(f.now().getTime() + 1_000));
	f.advance();
	await f.repository.recoverExpired(f.now());
	await f.repository.claim(job.id, "new", f.now(), new Date(f.now().getTime() + 1_000));
	assert.equal(await f.repository.markAttemptStarted(job.id, "old", f.now()), false);
	assert.equal(await f.repository.recordOutcome(job.id, "old", { status: "SENT" }), false);
	assert.equal(f.job()["lockedBy"], "new");
});

test("notification failures retry local effects without resending or regressing receipt", async () => {
	let notifications = 0;
	const f = fixture({ onMessage: async () => { if (++notifications === 1) throw new Error("socket/local sync offline"); } });
	await f.service.enqueue(input());
	await f.service.processOnce();
	assert.equal(f.sends(), 1);
	assert.equal(f.job()["status"], "SENT");
	assert.equal(f.job()["notificationPending"], true);
	f.advance();
	await f.worker().processOnce();
	assert.equal(f.sends(), 1);
	assert.equal(notifications, 2);
	assert.equal(f.job()["notificationPending"], false);
});

test("delivery/read/download statuses never regress; provider cannot replace draft scope", async () => {
	for (const status of ["SENT", "RECEIVED", "READ", "DOWNLOADED"] as const) {
		const f = fixture({ deliver: async () => ({ status: "UNKNOWN", result: { instance: "attacker", userId: 90, body: "replacement", wwebjsId: "trusted-id" } }) });
		await f.service.enqueue(input());
		f.message()["status"] = status;
		await f.service.processOnce();
		assert.equal(f.message()["status"], status);
		assert.equal(f.message()["instance"], "tenant-a");
		assert.equal(f.message()["userId"], 7);
		assert.equal(f.message()["body"], "hello");
		assert.equal(f.message()["wwebjsId"], "trusted-id");
		assert.equal(f.job()["status"], "SENT");
	}
});

test("WABA download link is persisted exactly as sent and replaces the video preview", async () => {
	const publicFileUrl = "https://files.test/public/tenant-a/files/video";
	const body = `hello\n\n${publicFileUrl}`;
	const client: OperatorDeliveryClient = {
		instance: "tenant-a",
		sendMessage: async () => ({ instance: "tenant-a", from: "me:1", to: "2", body, type: "text", timestamp: "0",
			sentAt: new Date(0), status: "PENDING", clientId: 6, wabaId: "wamid.link" }),
	};
	const f = fixture({ deliver: (item) => deliverOperatorMessage(item, {
		to: "2", text: "hello", fileId: 42, localFileUrl: "http://files.test/42", publicFileUrl,
		file: { id: 42, name: "video.mp4", mime_type: "video/mp4", size: 29_992_423 } as import("../sdk-local").File,
	}, client) });
	const request = input({ deliveryMode: "DIRECT" });
	await f.service.enqueue({ ...request, message: { ...request.message, type: "video", fileId: 42,
		fileName: "video.mp4", fileType: "video/mp4", fileSize: "29992423" } });
	await f.service.processOnce();
	assert.equal(f.message()["body"], body);
	assert.equal(f.message()["type"], "text");
	assert.equal(f.message()["fileId"], null);
	assert.equal(f.message()["fileName"], null);
	assert.equal(f.message()["fileType"], null);
	assert.equal(f.message()["fileSize"], null);
	assert.equal(f.message()["wabaId"], "wamid.link");
	assert.equal(f.job()["status"], "SENT");
});

test("REMOTE lost submission response retries the same operation and then polls its saved job", async () => {
	const submitted: string[] = [];
	const remoteIds: Array<string | null> = [];
	let calls = 0;
	const f = fixture({ deliver: async (item) => {
		submitted.push(item.id);
		remoteIds.push(item.remoteJobId);
		if (++calls === 1) throw new Error("HTTP response lost after remote accepted");
		if (calls === 2) return { status: "PENDING", remoteJobId: "remote-job-1" };
		return { status: "SENT", remoteJobId: "remote-job-1", result: { wwebjsId: "remote-message-1" } };
	} });
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	await f.service.processOnce();
	const firstAttemptAt = f.job()["attemptStartedAt"].getTime();
	f.advance(); await f.worker().processOnce();
	f.advance(); await f.worker().processOnce();
	assert.equal(new Set(submitted).size, 1);
	assert.deepEqual(remoteIds, [null, null, "remote-job-1"]);
	assert.equal(f.job()["attemptStartedAt"].getTime(), firstAttemptAt);
	assert.equal(f.job()["attemptCount"], 3);
	assert.equal(f.message()["status"], "SENT");
});

test("REMOTE unknown submission stops before retention expires; unattempted old jobs may start", async () => {
	let submissions = 0;
	const f = fixture({ deliver: async () => { submissions++; throw new Error("no remote response"); } }, { retryMs: 100, maxRemotePendingAgeMs: 48 * 60 * 60 * 1_000 });
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	f.advance(48 * 60 * 60 * 1_000);
	await f.service.processOnce();
	assert.equal(submissions, 1, "queue age alone must not discard an unattempted operation");
	f.advance(23 * 60 * 60 * 1_000);
	await f.service.processOnce();
	assert.equal(submissions, 1);
	assert.equal(f.message()["status"], "UNKNOWN");
});

test("REMOTE pending submissions and polling stop on the tenth call across worker restarts", async () => {
	for (const acknowledgement of ["none", "first", "last"]) {
		const operations: string[] = [];
		const remoteIds: Array<string | null> = [];
		const f = fixture({ deliver: async (item) => {
			operations.push(item.id);
			remoteIds.push(item.remoteJobId);
			const acknowledged = acknowledgement === "first" || (acknowledgement === "last" && operations.length === 10);
			return { status: "PENDING", ...(acknowledged ? { remoteJobId: "remote-pending" } : {}), error: "provider still processing" };
		} });
		await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
		const firstAttemptAt = f.now();
		for (let attempt = 1; attempt <= 10; attempt++) {
			await f.worker().processOnce();
			assert.equal(operations.length, attempt);
			assert.equal(f.job()["attemptCount"], attempt);
			assert.deepEqual(f.job()["attemptStartedAt"], firstAttemptAt);
			if (attempt < 10) {
				assert.equal(f.job()["status"], "PENDING");
				f.advance(f.job()["nextAttemptAt"].getTime() - f.now().getTime());
			}
		}
		assert.equal(new Set(operations).size, 1, "all submissions/polls must use the original operation");
		assert.deepEqual(remoteIds, [null, ...Array(9).fill(acknowledgement === "first" ? "remote-pending" : null)]);
		assert.equal(f.job()["status"], "UNKNOWN");
		assert.equal(f.message()["status"], "UNKNOWN");
		assert.equal(f.job()["remoteJobId"], acknowledgement === "none" ? null : "remote-pending");
		assert.match(f.job()["error"], /provider still processing/);
		f.advance(24 * 60 * 60 * 1_000);
		await f.worker().processOnce();
		assert.equal(operations.length, 10, "terminal attempts must never return to delivery after restart");
	}
});

test("REMOTE uses the default exponential backoff capped at thirty seconds", async () => {
	let calls = 0;
	const f = fixture({ deliver: async () => { calls++; return { status: "PENDING", remoteJobId: "remote-backoff" }; } }, {});
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	for (const delay of [2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
		await f.worker().processOnce();
		assert.equal(f.job()["nextAttemptAt"].getTime() - f.now().getTime(), delay);
		const before = calls;
		f.advance(delay - 1);
		await f.worker().processOnce();
		assert.equal(calls, before, "a restarted worker must respect the persisted retry time");
		f.advance(1);
	}
	assert.equal(calls, 6);
});

test("REMOTE already at its attempt limit stops without another provider call", async () => {
	for (const attemptCount of [10, 24_973]) {
		const f = fixture();
		await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
		Object.assign(f.job(), { attemptCount, attemptStartedAt: f.now(), remoteJobId: "remote-existing", error: "saved provider timeout" });
		await f.worker().processOnce();
		assert.equal(f.sends(), 0);
		assert.equal(f.job()["attemptCount"], attemptCount);
		assert.equal(f.job()["status"], "UNKNOWN");
		assert.equal(f.message()["status"], "UNKNOWN");
		assert.equal(f.job()["remoteJobId"], "remote-existing");
		assert.match(f.job()["error"], /saved provider timeout/);
	}
});

test("REMOTE expires five minutes after first intent even with a saved job and unavailable preflight", async () => {
	for (const remoteJobId of [null, "remote-existing"]) {
		let preflights = 0;
		const f = fixture({ preflight: async () => { preflights++; return false; } });
		await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
		Object.assign(f.job(), { attemptCount: 1, attemptStartedAt: f.now(), remoteJobId });
		f.advance(5 * 60 * 1_000);
		await f.worker().processOnce();
		assert.equal(f.sends(), 0);
		assert.equal(preflights, 0, "expired attempts must not remain pending behind readiness checks");
		assert.equal(f.job()["attemptCount"], 1);
		assert.equal(f.job()["status"], "UNKNOWN");
		assert.equal(f.job()["remoteJobId"], remoteJobId);
		assert.equal(f.message()["status"], "UNKNOWN");
	}
});

test("a slow REMOTE pending response expires immediately and retains its receipt details", async () => {
	let calls = 0;
	const f = fixture({ deliver: async () => {
		calls++;
		f.advance(5 * 60 * 1_000);
		return { status: "PENDING", remoteJobId: "remote-late", error: "still awaiting remote processing" };
	} });
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	await f.service.processOnce();
	assert.equal(calls, 1);
	assert.equal(f.job()["attemptCount"], 1);
	assert.equal(f.job()["status"], "UNKNOWN");
	assert.equal(f.job()["remoteJobId"], "remote-late");
	assert.equal(f.job()["providerOutcome"].remoteJobId, "remote-late");
	assert.match(f.job()["error"], /still awaiting remote processing/);
	f.advance();
	await f.worker().processOnce();
	assert.equal(calls, 1);
});

test("REMOTE confirmed responses on the last call and beyond the time window remain SENT", async () => {
	for (const crossesTimeLimit of [false, true]) {
		let calls = 0;
		const f = fixture({ deliver: async () => {
			calls++;
			if (crossesTimeLimit) f.advance(2);
			return { status: "SENT", remoteJobId: "remote-confirmed", result: { wwebjsId: "confirmed-on-last-call" } };
		} });
		await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
		Object.assign(f.job(), { attemptCount: 9, attemptStartedAt: f.now(), remoteJobId: "remote-confirmed" });
		if (crossesTimeLimit) f.advance(5 * 60 * 1_000 - 1);
		await f.service.processOnce();
		assert.equal(calls, 1);
		assert.equal(f.job()["attemptCount"], 10);
		assert.equal(f.job()["status"], "SENT");
		assert.equal(f.message()["status"], "SENT");
		assert.equal(f.message()["wwebjsId"], "confirmed-on-last-call");
	}
});

test("REMOTE stopping at its limit preserves an already READ message", async () => {
	const f = fixture();
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	Object.assign(f.job(), { attemptCount: 10, attemptStartedAt: f.now(), remoteJobId: "remote-read" });
	f.message()["status"] = "READ";
	await f.worker().processOnce();
	assert.equal(f.sends(), 0);
	assert.equal(f.job()["providerOutcome"].status, "UNKNOWN");
	assert.equal(f.job()["status"], "SENT");
	assert.equal(f.message()["status"], "READ");
});

test("saved REMOTE outcomes finalize despite expired attempt count and age", async () => {
	for (const status of ["SENT", "FAILED"] as const) {
		let preflights = 0;
		const f = fixture({ preflight: async () => { preflights++; return false; } });
		const { job } = await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
		await f.repository.claim(job.id, "worker-before-restart", f.now(), new Date(f.now().getTime() + 1_000));
		Object.assign(f.job(), { attemptCount: 24_973, attemptStartedAt: f.now(), remoteJobId: "remote-receipt" });
		await f.repository.recordOutcome(job.id, "worker-before-restart", { status, result: { wwebjsId: "durable-receipt" }, ...(status === "FAILED" ? { error: "explicit rejection" } : {}) });
		f.advance(24 * 60 * 60 * 1_000);
		await f.worker().processOnce();
		assert.equal(f.sends(), 0);
		assert.equal(preflights, 0);
		assert.equal(f.job()["attemptCount"], 24_973);
		assert.equal(f.job()["status"], status);
		assert.equal(f.message()["status"], status === "FAILED" ? "ERROR" : "SENT");
		assert.equal(f.message()["wwebjsId"], "durable-receipt");
	}
});

test("failure to persist the terminal REMOTE outcome cannot permit another call after restart", async () => {
	let calls = 0;
	const f = fixture({ deliver: async () => { calls++; return { status: "PENDING", remoteJobId: "remote-existing" }; } });
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	Object.assign(f.job(), { attemptCount: 9, attemptStartedAt: f.now(), remoteJobId: "remote-existing" });
	f.db.failReceipt = true;
	await f.service.processOnce();
	assert.equal(calls, 1);
	assert.equal(f.job()["attemptCount"], 10);
	assert.equal(f.job()["status"], "PROCESSING");
	assert.equal(f.job()["providerOutcome"], null);
	assert.equal(f.errors.length, 1);
	f.db.failReceipt = false;
	f.advance();
	await f.worker().processOnce();
	assert.equal(calls, 1, "the persisted attempt budget must survive a missing terminal receipt");
	assert.equal(f.job()["attemptCount"], 10);
	assert.equal(f.job()["status"], "UNKNOWN");
	assert.equal(f.message()["status"], "UNKNOWN");
});

test("real delivery adapter terminates HTTP 404 immediately and persistent HTTP 503 within its attempt budget", async () => {
	for (const status of [404, 503]) {
		for (const remoteJobId of [null, "remote-existing"]) {
			let submissions = 0;
			let lookups = 0;
			const keys = new Set<string>();
			const client: OperatorDeliveryClient = {
				instance: "tenant-a",
				sendMessage: async () => assert.fail("remote reconciliation must not fall back to direct sending"),
				submitMessageJob: async (_options, _isGroup, key) => { submissions++; keys.add(key); throw { response: { status } }; },
				getMessageJob: async (id) => { lookups++; assert.equal(id, remoteJobId); throw { response: { status } }; },
			};
			const f = fixture({ deliver: (item) => deliverOperatorMessage(item, { to: "551199999999", text: "hello" }, client) });
			const { job } = await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
			f.job()["remoteJobId"] = remoteJobId;
			const maximumCalls = status === 404 ? 1 : 10;
			for (let attempt = 1; attempt <= maximumCalls; attempt++) {
				await f.worker().processOnce();
				assert.equal(submissions + lookups, attempt);
				if (attempt < maximumCalls) f.advance(f.job()["nextAttemptAt"].getTime() - f.now().getTime());
			}
			assert.equal(f.job()["status"], "UNKNOWN");
			assert.equal(f.message()["status"], "UNKNOWN");
			assert.match(f.job()["error"], new RegExp(`HTTP ${status}`));
			assert.equal(remoteJobId ? submissions : lookups, 0);
			if (!remoteJobId) assert.deepEqual([...keys], [`operator-outbound:v1:${job.id}`]);
			f.advance(24 * 60 * 60 * 1_000);
			await f.worker().processOnce();
			assert.equal(submissions + lookups, maximumCalls);
		}
	}
});

test("missing/oversized idempotency keys fail before persistence", async () => {
	const f = fixture();
	for (const idempotencyKey of ["", " ", "x".repeat(192)]) {
		await assert.rejects(f.service.enqueue(input({ idempotencyKey })), (error: unknown) => error instanceof OperatorOutboundRequestError && error.statusCode === 400);
	}
	assert.equal(f.db.state.messages.length, 0);
});

test("late UNKNOWN reconciliation finalizes once, notifies again and never enters delivery/preflight", async () => {
	let finalized = 0;
	let reconciled = 0;
	let preflights = 0;
	const f = fixture({
		preflight: async () => { preflights++; return true; },
		deliver: async () => ({ status: "UNKNOWN", remoteJobId: "late-job" }),
		reconcile: async (item) => {
			reconciled++;
			assert.equal(currentDatabaseTenant(), item.instance);
			return { status: "SENT", remoteJobId: "late-job", result: { wwebjsIdStanza: "late-stanza" } };
		},
		finalize: async (_tx, message) => { finalized++; assert.equal(message.status, "SENT"); },
	});
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	await f.service.processOnce();
	assert.equal(f.job()["status"], "UNKNOWN");
	assert.equal(f.notifications(), 1);
	f.advance(101);
	await f.service.reconcileOnce();
	assert.equal(f.job()["status"], "SENT");
	assert.equal(f.message()["wwebjsIdStanza"], "late-stanza");
	assert.equal(finalized, 1);
	assert.equal(f.job()["notificationPending"], true);
	await f.worker().reconcileOnce();
	await f.service.processOnce();
	assert.equal(f.notifications(), 2);
	assert.equal(reconciled, 1);
	assert.equal(preflights, 1, "reconciliation does not call preflight or deliver");
	assert.equal(f.job()["attemptCount"], 1, "read-only lookup does not create a send attempt");
});

test("unresolved lookups retain durable cadence and original age across restart", async () => {
	let lookups = 0;
	const f = fixture({
		deliver: async () => ({ status: "UNKNOWN", remoteJobId: "late-job", error: "original uncertainty" }),
		reconcile: async () => { lookups++; return { status: "UNKNOWN" }; },
	});
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	await f.service.processOnce();
	f.advance(101);
	const originalCompletedAt = f.job()["completedAt"];
	await f.service.reconcileOnce();
	assert.equal(f.job()["status"], "UNKNOWN");
	assert.equal(f.job()["error"], "original uncertainty");
	assert.deepEqual(f.job()["completedAt"], originalCompletedAt);
	assert.equal(f.job()["nextAttemptAt"].getTime(), f.now().getTime() + REMOTE_RECONCILIATION_DELAY_MS);
	await f.worker().reconcileOnce();
	assert.equal(lookups, 1);
	f.advance(REMOTE_RECONCILIATION_DELAY_MS);
	await f.worker().reconcileOnce();
	assert.equal(lookups, 2);
	f.advance(REMOTE_RECONCILIATION_MAX_AGE_MS);
	await f.worker().reconcileOnce();
	assert.equal(lookups, 2, "expired uncertainty does not poll forever");
});

test("reconciliation candidates are bounded, ordered and exclude DIRECT, no job, old rows and pending notifications", async () => {
	const f = fixture({ reconcile: async () => ({ status: "UNKNOWN" }) });
	for (let i = 0; i < 12; i++) await f.service.enqueue(input({ idempotencyKey: `candidate-${i}`, deliveryMode: "REMOTE" }));
	for (const row of f.db.state.jobs) Object.assign(row, { status: "UNKNOWN", remoteJobId: `remote-${row["id"]}`, completedAt: f.now() });
	f.db.state.jobs[0]!["deliveryMode"] = "DIRECT";
	f.db.state.jobs[1]!["remoteJobId"] = null;
	f.db.state.jobs[2]!["completedAt"] = new Date(f.now().getTime() - REMOTE_RECONCILIATION_MAX_AGE_MS - 1);
	f.db.state.jobs[3]!["notificationPending"] = true;
	await f.service.reconcileOnce();
	const query = f.db.jobQueries.find((q) => q["where"].status === "UNKNOWN")!;
	assert.equal(query["take"], 4);
	assert.deepEqual(query["orderBy"], [{ nextAttemptAt: "asc" }, { id: "asc" }]);
	assert.deepEqual(Object.keys(query["where"].nextAttemptAt).sort(), ["gte", "lte"]);
	const advanced = f.db.state.jobs.filter((row) => row["nextAttemptAt"] > f.now());
	assert.equal(advanced.length, 4);
	assert.ok(advanced.every((row) => Number(row["id"].slice(4)) > 4));
});

test("concurrent receipt wins over remote failure; job/finalizer/notifications converge without status regression", async () => {
	let finalized = 0;
	const f = fixture({
		deliver: async () => ({ status: "UNKNOWN", remoteJobId: "late-job" }),
		reconcile: async () => {
			f.message()["status"] = "READ";
			return { status: "FAILED", remoteJobId: "late-job", error: "transport failed" };
		},
		finalize: async (_tx, message) => { finalized++; assert.equal(message.status, "READ"); },
	});
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	await f.service.processOnce();
	f.advance(101);
	await f.service.reconcileOnce();
	assert.equal(f.message()["status"], "READ");
	assert.equal(f.job()["status"], "SENT");
	assert.equal(f.job()["error"], null);
	await f.service.processOnce();
	assert.equal(finalized, 1);
	assert.equal(f.notifications(), 2);
});

test("reconciliation lease excludes a second worker and an old notification cannot clear it", async () => {
	let release!: () => void;
	let started!: () => void;
	const entered = new Promise<void>((resolve) => { started = resolve; });
	const waiting = new Promise<void>((resolve) => { release = resolve; });
	let lookups = 0;
	const f = fixture({
		deliver: async () => ({ status: "UNKNOWN", remoteJobId: "late-job" }),
		reconcile: async () => { lookups++; started(); await waiting; return { status: "SENT", remoteJobId: "late-job", result: { wwebjsId: "late-id" } }; },
	});
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	await f.service.processOnce();
	f.advance(101);
	const first = f.service.reconcileOnce();
	await entered;
	const token = f.job()["lockedBy"];
	await f.repository.finishNotification(f.job()["id"], "expired-notification", true, f.now());
	assert.equal(f.job()["lockedBy"], token);
	await f.worker().reconcileOnce();
	assert.equal(lookups, 1);
	release();
	await first;
	assert.equal(f.job()["status"], "SENT");
});

test("finalization failure rolls reconciliation back; next scheduled lookup can retry without dispatch", async () => {
	let finalized = 0;
	let shouldFail = true;
	const f = fixture({
		deliver: async () => ({ status: "UNKNOWN", remoteJobId: "late-job" }),
		reconcile: async () => ({ status: "SENT", remoteJobId: "late-job", result: { wwebjsId: "late-id" } }),
		finalize: async () => { if (shouldFail) throw new Error("finalize interrupted"); finalized++; },
	});
	await f.service.enqueue(input({ deliveryMode: "REMOTE" }));
	await f.service.processOnce();
	f.advance(101);
	await f.service.reconcileOnce();
	assert.equal(f.job()["status"], "UNKNOWN");
	assert.equal(f.message()["status"], "UNKNOWN");
	assert.equal(f.job()["notificationPending"], false);
	assert.equal(f.job()["lockedBy"], null);
	shouldFail = false;
	f.advance(REMOTE_RECONCILIATION_DELAY_MS);
	await f.worker().reconcileOnce();
	assert.equal(f.job()["status"], "SENT");
	assert.equal(finalized, 1);
	assert.equal(f.job()["attemptCount"], 1);
});

async function run(): Promise<void> {
	for (const [name, body] of tests) {
		await body();
		console.log(`PASS ${name}`);
	}
	console.log(`${tests.length} operator outbound tests passed (isolated; no live database/provider).`);
}

void run().catch((error) => { console.error(error); process.exitCode = 1; });
