import { AsyncLocalStorage } from "node:async_hooks";
import { AsyncConcurrencyLimiter } from "../utils/async-concurrency-limiter";

const readLane = new AsyncLocalStorage<AsyncConcurrencyLimiter>();

/** A monitor request can read several independent sources from the same small tenant pool. */
export function withSerialTenantReads<T>(run: () => T): T {
	return readLane.run(new AsyncConcurrencyLimiter(1), run);
}

export function scheduleTenantRead<T>(read: () => Promise<T>): Promise<T> {
	return readLane.getStore()?.run(read) ?? read();
}
