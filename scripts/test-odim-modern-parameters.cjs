const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const filename = path.join(__dirname, '../dist/controllers/parameters.controller.js');
let handler, currentParameters;
const exported = { exports: {} };
vm.runInNewContext(fs.readFileSync(filename, 'utf8'), {
  exports: exported.exports,
  require(name) {
    if (name === 'express') return { Router: () => ({ get(route, auth, fn) {
      assert.equal(route, '/api/whatsapp/session/parameters');
      assert.equal(typeof auth, 'function');
      handler = fn;
    } }) };
    if (name.includes('is-authenticated')) return () => {};
    if (name.includes('parameters.service')) return { getSessionParams: async () => currentParameters };
    throw Error('Unexpected dependency');
  }
}, { filename });
(async () => {
  for (const [instance, enabled, expectedPolicy] of [
    ['odim', 'true', true], ['odim', 'false', false],
    ['another-tenant', 'true', false], ['odim', undefined, false]
  ]) {
    currentParameters = { preserved: 'value', ...(enabled ? { feature_new_frontend_enabled: enabled } : {}) };
    let result;
    await handler({ session: { instance, userId: 6, sectorId: 138 } }, {
      status(code) { assert.equal(code, 200); return this; },
      send(body) { result = body; }
    });
    assert.equal(result.parameters, currentParameters);
    assert.equal(Object.hasOwn(result, 'tenantPolicy'), expectedPolicy);
    if (expectedPolicy) assert.equal(result.tenantPolicy, null);
  }
  console.log('PASS: modern Odim metadata and unchanged legacy/other-tenant responses (4 cases)');
})().catch(() => { console.error('PARAMETERS_CONTRACT_TEST_FAILED'); process.exitCode = 1; });
