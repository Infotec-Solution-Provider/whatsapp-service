const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const output = process.argv[2];
if (!output || !path.isAbsolute(output)) throw Error('ABSOLUTE_OUTPUT_REQUIRED');
const before = {
  'controllers/monitor.controller.js': 'cc011ba34deb465957eb85336d48c40cc54098f48700dcc2e386e7cc8251a0cb',
  'controllers/parameters.controller.js': '9508fcb72edc3e4ebacf9ddb139508ff4a4c8a2341c780c1734766b57ddfb401',
  'services/odim-modern-monitor.service.js': 'c358da4b8f1cfc88610898d1e6a0b7dcfcd185fac0003d4b3a5e4b7f3ff34bc7',
  'services/odim-modern-monitor/monitor-search.js': 'e06436f80ec038ab2771913c28b629854bd4bd933fffba5f29717fc1f05f5f05',
  'services/odim-modern-monitor/monitor-summary.js': '92fdf46642c1861a14ccbea516772ee57f1273010ade947e6fb6dbdc58257e96',
  'services/odim-modern-monitor/monitor-access.js': null
};
const sha = data => crypto.createHash('sha256').update(data).digest('hex');
if (fs.existsSync(output)) throw Error('PRESERVE_EXISTING_PACKAGE');
fs.mkdirSync(output, { recursive: true });
const files = {};
for (const [name, previous] of Object.entries(before)) {
  const source = path.join(__dirname, '../dist', name);
  const data = fs.readFileSync(source);
  const target = path.join(output, 'payload', name);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data, { flag: 'wx' });
  files[name] = { before: previous, after: sha(data) };
}
const manifest = {
  operation: 'INF-20261111-003-infotec-production-modern-monitor',
  sourceCommit: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: path.join(__dirname, '..'), encoding: 'utf8' }).trim(),
  baselineSourceCommit: '780b136',
  files
};
const raw = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
fs.writeFileSync(path.join(output, 'manifest.json'), raw, { flag: 'wx' });
fs.copyFileSync(path.join(__dirname, 'deploy-infotec-modern-monitor.py'), path.join(output, 'deploy-infotec-modern-monitor.py'), fs.constants.COPYFILE_EXCL);
console.log(JSON.stringify({ output, manifestSha256: sha(raw), sourceCommit: manifest.sourceCommit, artifacts: Object.keys(files).length, published: false }));
