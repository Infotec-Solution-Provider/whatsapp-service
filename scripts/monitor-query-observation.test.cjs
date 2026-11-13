const assert = require('node:assert/strict');
require('ts-node/register/transpile-only');
const { parseMonitorRequest } = require('../src/services/odim-modern-monitor/monitor-contract.ts');
const { observeMonitorRead, monitorQueryStage } = require('../src/services/odim-modern-monitor/monitor-query-observation.ts');
(async () => {
  const privateText = 'private-customer-telephone-123456';
  const { filters } = parseMonitorRequest({ filters: { searchText: privateText } }), entries = [];
  const value = await observeMonitorRead('odim', 'search', filters, async measure => {
    await measure('count', async () => [{ total: 2 }]); return measure('page', async () => [1, 2]);
  }, entry => entries.push(entry));
  assert.deepEqual(value, [1, 2]); assert.equal(entries[0].stages.count.calls, 1); assert.equal(entries[0].stages.page.rows, 2);
  const failure = Object.assign(new Error('SQL includes ' + privateText), { code: 'P2010' });
  await assert.rejects(observeMonitorRead('odim', 'search', filters, measure => measure('details', async () => { throw failure; }), entry => entries.push(entry)), error => error === failure);
  assert.equal(entries[1].code, 'P2010'); assert.equal(entries[1].stages.details.failed, 1);
  assert(!JSON.stringify(entries).includes(privateText)); assert(!JSON.stringify(entries).includes('SQL includes'));
  await observeMonitorRead('odim', 'summary', filters, async () => 1, () => { throw new Error('logger failed'); });
  for (const [marker, stage] of [['unread_chat_ids', 'closedUnread'], ['monitor_count', 'count'], ['page_details', 'details'], ['monitor_rows', 'page'], ['SELECT id', 'enrichment']]) assert.equal(monitorQueryStage(marker), stage);
  console.log(JSON.stringify({ passed: true, privateInputExcluded: true, failedReadPreserved: true, loggerFailureIsolated: true }));
})().catch(error => { console.error(error); process.exitCode = 1; });
