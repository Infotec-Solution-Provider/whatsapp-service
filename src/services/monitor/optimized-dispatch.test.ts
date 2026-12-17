import assert from "node:assert/strict";
import type { SessionData } from "../../sdk-local";
import { useOptimizedMonitor } from "./optimized-access";
import { parseMonitorRequest } from "./monitor-contract";
import { readOptimizedMonitorSearch } from "./optimized-search";
import { readOptimizedMonitorSummary } from "./optimized-summary";
import type { MonitorQueryContext } from "./monitor-query";

async function main() {
	const session: SessionData = { instance: "odim", role: "ADMIN", userId: 9, sectorId: 138, name: "Fixture" };
	const base: MonitorQueryContext = { session, filters: parseMonitorRequest({}).filters, local: false, slaMinutes: 30, criticalWaitMinutes: 1440, now: new Date(), customerMatches: [] };
	const nativeSession = { ...session, instance: "suprimaxxi" };
	const native = { ...base, session: nativeSession };
	assert.equal(useOptimizedMonitor(base, false), true);
	assert.equal(useOptimizedMonitor({ ...base, local: true }, false), false);
	assert.equal(useOptimizedMonitor(base, true), false);
	assert.equal(useOptimizedMonitor({ ...base, session: { ...session, instance: "nunes" } }, false), false);
	assert.equal(useOptimizedMonitor({ ...base, session: { ...session, role: "ATIVO" } }, false), false);
	assert.equal(useOptimizedMonitor(native, true), true);
	assert.equal(useOptimizedMonitor(native, false), false);
	assert.equal(useOptimizedMonitor({ ...native, local: true }, true), false);
	const operator = { ...native, session: { ...nativeSession, role: "ATIVO" as const } };
	assert.equal(useOptimizedMonitor(operator, true), false);

	const empty = parseMonitorRequest({ filters: { categories: {
		showCustomerChats: false, showInternalChats: false, showInternalGroups: false, showSchedules: false
	} } });
	const emptyNative = { ...native, filters: empty.filters };
	const doNotQuery = async () => { throw Error("unexpected optimized query"); };
	await readOptimizedMonitorSearch(emptyNative, empty, true, doNotQuery);
	await readOptimizedMonitorSummary(emptyNative, true, doNotQuery);
	await assert.rejects(readOptimizedMonitorSearch(emptyNative, empty, false, doNotQuery), /Modern monitor scope unavailable/);
	await assert.rejects(readOptimizedMonitorSummary(emptyNative, false, doNotQuery), /MODERN_SUMMARY_SCOPE_REQUIRED/);
	await assert.rejects(readOptimizedMonitorSearch(operator, empty, true, doNotQuery), /Modern monitor scope unavailable/);
	await assert.rejects(readOptimizedMonitorSummary(operator, true, doNotQuery), /MODERN_SUMMARY_SCOPE_REQUIRED/);
	const cache = new Map<string, NodeModule | undefined>();
	const stub = (relative: string, value: unknown, plain = false) => {
		const id = require.resolve(relative); cache.set(id, require.cache[id]);
		require.cache[id] = { id, filename: id, loaded: true, exports: plain ? value : { __esModule: true, default: value } } as NodeModule;
	};
	let tenantSql = false, local = false;
	const calls: string[] = [];
	const crmCalls: { instance: string; sql: string; values: string[] }[] = [];
	const optimizedContexts: MonitorQueryContext[] = [];
	const summary = { inProgress: 0, waitingAgent: 0, waitingCustomer: 0, unread: 0, overdue: 0, scheduled: 0, slaMinutes: 30 };
	try {
		stub("../../tenant-sql/registry", { tenantSqlEnabled: () => tenantSql }, true);
		for (const path of ["../chats.service", "../internal-chats.service", "../schedules.service", "../message-presentation.service", "../prisma.service"]) stub(path, {});
		stub("../instances.service", { executeQuery: async (instance: string, sql: string, values: string[]) => {
			crmCalls.push({ instance, sql, values });
			return [{ customer_id: 100, search_score: 1088 }];
		} });
		stub("../parameters.service", { getSessionParams: async () => ({
			"monitor:use_local_search": local ? "true" : "false", "monitor:sla_minutes": "30", "monitor:wait_critical_minutes": "90"
		}) });
		const originalReader = require("./monitor-reader") as typeof import("./monitor-reader");
		stub("./monitor-reader", { ...originalReader,
			monitorSources: () => [],
			monitorPage: async (_execute: unknown, _sources: unknown, request: { page: number; pageSize: number }) => { calls.push("generic-search"); return { rows: [], totalCount: 0, page: request.page, pageSize: request.pageSize }; },
			monitorSummary: async () => { calls.push("generic-summary"); return summary; }
		}, true);
		stub("./optimized-search", {
			readOptimizedMonitorSearch: async (context: MonitorQueryContext, request: { page: number; pageSize: number }, useTenantSql: boolean) => {
				assert.equal(useTenantSql, tenantSql);
				optimizedContexts.push(context);
				calls.push("optimized-search");
				return { rows: [], totalCount: 0, page: request.page, pageSize: request.pageSize };
			}
		}, true);
		stub("./optimized-summary", {
			readOptimizedMonitorSummary: async (context: MonitorQueryContext, useTenantSql: boolean) => {
				assert.equal(useTenantSql, tenantSql);
				optimizedContexts.push(context);
				calls.push("optimized-summary");
				return summary;
			}
		}, true);
		const serviceId = require.resolve("../monitor.service"); cache.set(serviceId, require.cache[serviceId]); delete require.cache[serviceId];
		const service = (require("../monitor.service") as typeof import("../monitor.service")).default;
		const run = async (actor: SessionData, expected: string) => {
			calls.length = 0;
			assert.deepEqual(await service.searchMonitorData(actor, { page: 2, pageSize: 5 }), { items: [], totalCount: 0, page: 2, pageSize: 5 });
			assert.deepEqual(await service.getMonitorSummary(actor, {}), summary);
			assert.deepEqual(calls, [`${expected}-search`, `${expected}-summary`]);
		};
		await run(session, "optimized");
		await run({ ...session, instance: "infotec" }, "optimized");
		await run({ ...session, instance: "nunes" }, "generic");
		await run(nativeSession, "generic");
		local = true; await run(session, "generic");
		tenantSql = true; await run(session, "generic");
		local = false; await run(session, "generic");
		await run({ ...session, instance: "infotec" }, "generic");
		await run(nativeSession, "optimized");
		await run(operator.session, "generic");
		assert.equal(crmCalls.length, 0);
		optimizedContexts.length = 0;
		for (const searchColumn of ["customer", "all"]) {
			const filters = { searchColumn, searchText: "ERP_109", criticalWaitOnly: true, sectorId: 2 };
			await service.searchMonitorData(nativeSession, { filters });
			await service.getMonitorSummary(nativeSession, { filters });
		}
		await service.searchMonitorData(nativeSession, { filters: { searchColumn: "message", searchText: "ERP_109" } });
		assert.equal(crmCalls.length, 4);
		for (const call of crmCalls) {
			assert.equal(call.instance, nativeSession.instance);
			assert.match(call.sql, /COD_ERP LIKE \? ESCAPE/);
			assert.ok(call.values.includes("ERP=_109"));
			assert.ok(call.values.includes("%ERP=_109%"));
		}
		for (const ctx of optimizedContexts.slice(0, 4)) {
			assert.deepEqual(ctx.customerMatches, [{ customer_id: 100, search_score: 1088 }]);
			assert.equal(ctx.criticalWaitMinutes, 90);
			assert.equal(ctx.filters.criticalWaitOnly, true);
			assert.equal(ctx.filters.sectorId, 2);
		}
		console.log("optimized monitor dispatch: central Odim/Infotec, tenant SQL Suprimaxxi ADMIN and CRM ERP prefilter");
	} finally { for (const [id, value] of cache) { if (value) require.cache[id] = value; else delete require.cache[id]; } }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
