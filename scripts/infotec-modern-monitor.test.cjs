const assert = require('node:assert/strict');
let flags = { feature_new_frontend_enabled: 'true', feature_odim_usable_copy_enabled: 'false' };
let flagReads = 0;
const reads = [];
const stub = (file, value) => {
  const id = require.resolve(file);
  require.cache[id] = { id, filename: id, loaded: true, exports: { __esModule: true, default: value } };
};
stub('../dist/services/parameters.service', { getSessionParams: async () => { flagReads++; return flags; } });
stub('../dist/services/instances.service', { executeQuery: async () => { throw Error('UNEXPECTED_CRM_READ'); } });
stub('../dist/services/message-presentation.service', { hydrate: async (instance, rows) => { assert.equal(instance, 'infotec'); return rows; } });
stub('../dist/services/prisma.service', {
  wppClient: {
    findMany: async query => { reads.push(query); assert.equal(query.where.instance, 'infotec'); return []; },
    count: async query => { reads.push(query); assert.equal(query.where.instance, 'infotec'); return 0; }
  },
  $queryRawUnsafe: async (sql, ...params) => {
    reads.push({ sql, params });
    assert(params.includes('infotec'), 'Every Infotec query must bind its tenant');
    if (/id FROM chats WHERE instance=\? AND id=\?/.test(sql)) return [{ id: 1 }];
    if (/COUNT\(DISTINCT id\) AS total/.test(sql)) return [{ total: 0 }];
    if (/ m\.\* FROM messages/.test(sql)) return [];
    return [{ inProgress: 0, waitingAgent: 0, waitingCustomer: 0, unread: 0, overdue: 0, scheduled: 0 }];
  }
});
const service = require('../dist/services/odim-modern-monitor.service');
const { searchOdimModernMonitor, readOdimModernMonitorSearch } = require('../dist/services/odim-modern-monitor/monitor-search');
const { readOdimModernSummary } = require('../dist/services/odim-modern-monitor/monitor-summary');
const { parseMonitorRequest } = require('../dist/services/odim-modern-monitor/monitor-contract');
const session = { instance: 'infotec', role: 'ADMIN', userId: 1, sectorId: 1 };
const request = parseMonitorRequest({ filters: { categories: { showCustomerChats: false, showInternalChats: false, showInternalGroups: false, showSchedules: false } } });
const context = { session, filters: request.filters, local: false, slaMinutes: null, now: new Date(), customerIds: [] };
const empty = { inProgress: 0, waitingAgent: 0, waitingCustomer: 0, unread: 0, overdue: 0, scheduled: 0, slaMinutes: null };
const methods = [
  s => service.getOdimModernMonitorChannels(s, {}),
  s => service.getOdimModernMonitorSummary(s, {}),
  s => service.getOdimModernMonitorHistory(s, { type: 'wpp', id: 1 }),
  s => searchOdimModernMonitor(s, {})
];
(async () => {
  assert.deepEqual(await methods[0](session), { items: [], totalCount: 0, page: 1, pageSize: 20 });
  assert.deepEqual(await methods[1](session), empty);
  assert.deepEqual(await methods[2](session), { messages: [], quotedMessages: [], nextCursor: null });
  const search = await methods[3](session);
  assert.deepEqual(search.items, []); assert.equal(search.totalCount, 0);
  const noRead = () => { throw Error('UNEXPECTED_SQL_READ'); };
  assert.deepEqual(await readOdimModernSummary(context, noRead), empty);
  assert.equal((await readOdimModernMonitorSearch(context, request, noRead)).totalCount, 0);
  const before = reads.length;
  for (const denied of [{ ...session, role: 'USER' }, { ...session, instance: 'foreign' }, { ...session, instance: 'infotec-archive-20261111' }]) {
    const priorFlags = flagReads;
    for (const invoke of methods) await assert.rejects(invoke(denied));
    assert.equal(flagReads, priorFlags, 'Scope denial must precede parameter reads');
    await assert.rejects(readOdimModernSummary({ ...context, session: denied }, noRead));
    await assert.rejects(readOdimModernMonitorSearch({ ...context, session: denied }, request, noRead));
  }
  for (const disabled of ['false', 'TRUE', undefined]) {
    flags = { feature_new_frontend_enabled: disabled };
    for (const invoke of methods) await assert.rejects(invoke(session));
  }
  flags = { feature_new_frontend_enabled: 'true' };
  for (const invoke of methods) await assert.rejects(invoke({ ...session, instance: 'odim' }));
  assert.equal(reads.length, before, 'Denied callers must not issue data reads');
  await assert.rejects(readOdimModernSummary({ ...context, local: true }, noRead));
  await assert.rejects(readOdimModernMonitorSearch({ ...context, local: true }, request, noRead));
  console.log(JSON.stringify({ passed: true, infotecEmptyState: true, channelsSummarySearchHistory: true, tenantBoundReads: true, nonAdminAndArchiveDenied: true, strictModernFlag: true, odimCopyGatePreserved: true, localModeDenied: true, externalReads: false }));
})().catch(error => { console.error(error); process.exitCode = 1; });
