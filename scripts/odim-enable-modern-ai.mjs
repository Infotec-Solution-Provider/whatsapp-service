// Narrow, user-authorized Odim parameter activation. Plan uses only the official read-only helper.
// Apply inserts the reviewed rows in one transaction; it cannot edit operators or enable agents.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { preparePrivateOutput, privateWrite, assertNoLinks } from 'file:///C:/Workspace/infotec/planejamento/cross-service/INF-20261109-001-odim-migracao-producao/integration/production-db-preparation/writer-crm-reviewed-v4.mjs';

const SCRIPT = fileURLToPath(import.meta.url);
const OFFICIAL = 'C:/Users/rgran/.agents/skills/investigar-producao/scripts';
const TARGET = { host: '82.25.64.46', port: 3306, database: 'inpulse-whatsapp', hostname: 'srv733293', uuid: 'fa36075c-fd89-11ef-b8d7-bc241123d405' };
const EXTEND_INFOTEC = process.argv.includes('--extend-infotec');
const VERSION = EXTEND_INFOTEC ? 'odim-infotec-ai-20261110-v1' : 'odim-modern-ai-20261110-v1';
const PARAMETER_SQL = "SELECT p.id,p.scope,p.instance,p.sectorId,p.userId,p.key,p.value FROM parameters p WHERE p.instance='odim' ORDER BY p.id";
const OPERATOR_SQL = EXTEND_INFOTEC
  ? "SELECT CODIGO,ATIVO,NIVEL,SETOR FROM operadores WHERE CODIGO=1 AND LOGIN='infotec' LIMIT 2"
  : 'SELECT CODIGO,ATIVO,NIVEL,SETOR FROM operadores WHERE CODIGO IN(6,9,32,534) ORDER BY CODIGO';
const EXPECTED_OPERATORS = EXTEND_INFOTEC ? [{ CODIGO: 1, ATIVO: 'SIM', NIVEL: 'ADMIN', SETOR: 138 }] : [
  { CODIGO: 6, ATIVO: 'SIM', NIVEL: 'ADMIN', SETOR: 138 },
  { CODIGO: 9, ATIVO: 'SIM', NIVEL: 'ADMIN', SETOR: 138 },
  { CODIGO: 32, ATIVO: 'NAO', NIVEL: 'ATIVO', SETOR: 138 },
  { CODIGO: 534, ATIVO: 'SIM', NIVEL: 'ATIVO', SETOR: 138 },
];
const row = (scope, userId, key) => ({ scope, instance: 'odim', sectorId: null, userId, key, value: 'true' });
const INTENT = EXTEND_INFOTEC
  ? ['feature_ai_enabled', 'feature_ai_supervisor_enabled', 'feature_ai_settings_enabled'].map(key => row('USER', 1, key))
  : [
  row('INSTANCE', null, 'feature_new_frontend_enabled'),
  { ...row('INSTANCE', null, 'feature_frontend_switch_enabled'), value: 'false' },
  ...[6, 9, 32, 534].flatMap(id => [row('USER', id, 'feature_ai_enabled'), row('USER', id, 'feature_ai_supervisor_enabled')]),
  ...[6, 9].map(id => row('USER', id, 'feature_ai_settings_enabled')),
];
const sha = value => crypto.createHash('sha256').update(value).digest('hex');
const canonical = value => JSON.stringify(value);
const hash = value => sha(canonical(value));
class GateError extends Error { constructor(code) { super(code); this.code = code; } }
const gate = (ok, code) => { if (!ok) throw new GateError(code); };

function readOfficial(alias, sql) {
  const result = spawnSync(process.execPath, [path.join(OFFICIAL, 'prod-sql.mjs'), alias, sql, '--json', '--max-rows', '200', '--timeout-ms', '15000'], { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024 });
  gate(result.status === 0, 'OFFICIAL_READER_FAILED');
  let parsed;
  try { parsed = JSON.parse(result.stdout); } catch { throw new GateError('OFFICIAL_READER_INVALID_OUTPUT'); }
  const destination = alias === 'whatsapp' ? `${TARGET.host}:${TARGET.port}/${TARGET.database}` : '172.22.139.22:3306/crm_sgr';
  gate(parsed.conexao === alias && parsed.destino === destination && !parsed.timeout && !parsed.truncado && Array.isArray(parsed.rows), 'OFFICIAL_READER_TARGET_OR_COMPLETENESS');
  return parsed.rows;
}

function verifyIdentity(rows) {
  gate(rows.length === 1 && rows[0].host === TARGET.hostname && rows[0].uuid === TARGET.uuid && rows[0].databaseName === TARGET.database, 'SERVER_IDENTITY_MISMATCH');
}
function verifyOperators(rows) {
  gate(canonical(rows) === canonical(EXPECTED_OPERATORS), 'OPERATOR_STATE_CHANGED');
}
function verifyBaseline(rows) {
  gate(rows.length < 100, 'ODIM_PARAMETERS_NEED_REVIEW');
  const keys = new Set(INTENT.map(item => item.key));
  gate(!rows.some(item => keys.has(item.key) && (!EXTEND_INFOTEC || item.scope === 'USER' && item.userId === 1)), 'ACTIVATION_FLAG_ALREADY_PRESENT');
  const legacy = rows.filter(item => item.key === 'feature_legacy_history_enabled');
  gate(legacy.length === 1 && legacy[0].id === 63 && legacy[0].scope === 'INSTANCE' && legacy[0].sectorId === null && legacy[0].userId === null && legacy[0].value === 'false', 'LEGACY_HISTORY_BASELINE_CHANGED');
  gate(rows.every(item => item.instance === 'odim'), 'TENANT_MISMATCH');
}
function verifyAfter(before, after, inserted) {
  const oldIds = new Set(before.map(item => item.id));
  gate(canonical(after.filter(item => oldIds.has(item.id))) === canonical(before), 'EXISTING_PARAMETERS_CHANGED');
  gate(after.length === before.length + INTENT.length && inserted.length === INTENT.length, 'INSERT_COUNT_MISMATCH');
  gate(canonical(after.filter(item => !oldIds.has(item.id))) === canonical(inserted), 'INSERTED_PARAMETERS_DIFFER');
  for (let index = 0; index < inserted.length; index++) {
    const { id, ...values } = inserted[index];
    gate(Number.isSafeInteger(id) && id > 0 && canonical(values) === canonical(INTENT[index]), 'INTENT_POSTCHECK_FAILED');
  }
}

async function plan(out) {
  const identity = readOfficial('whatsapp', 'SELECT @@hostname host,@@server_uuid uuid,DATABASE() databaseName');
  verifyIdentity(identity);
  const tables = readOfficial('whatsapp', "SELECT ENGINE engine FROM information_schema.TABLES WHERE TABLE_SCHEMA='inpulse-whatsapp' AND TABLE_NAME='parameters'");
  gate(tables.length === 1 && tables[0].engine === 'InnoDB', 'TRANSACTIONAL_TABLE_REQUIRED');
  const before = readOfficial('whatsapp', PARAMETER_SQL);
  const operators = readOfficial('tenant-odim', OPERATOR_SQL);
  verifyBaseline(before);
  verifyOperators(operators);
  const result = { version: VERSION, mode: 'READ_ONLY_PLAN', at: new Date().toISOString(), target: TARGET, scriptSha256: sha(await fs.readFile(SCRIPT)), before, operators, beforeHash: hash({ before, operators }), intent: INTENT, intentHash: hash(INTENT), productionWritten: false, operatorRowsWritten: false };
  await privateWrite(out, 'plan.json', result);
  return { mode: result.mode, intendedInserts: INTENT.length, preservedParameterRows: before.length, productionWritten: false, planSha256: sha(await fs.readFile(path.join(out, 'plan.json'))) };
}

async function apply(out, planFile, approvedSha) {
  const approvedRoot = path.join(os.homedir(), '.inpulse', 'migrations', 'odim-20261109');
  const source = path.resolve(planFile || '');
  gate(path.dirname(path.dirname(source)) === approvedRoot && path.basename(source) === 'plan.json', 'PRIVATE_PLAN_REQUIRED');
  await assertNoLinks(source);
  const bytes = await fs.readFile(source);
  gate(/^[a-f0-9]{64}$/.test(approvedSha || '') && sha(bytes) === approvedSha, 'APPROVED_PLAN_HASH_MISMATCH');
  let saved;
  try { saved = JSON.parse(bytes); } catch { throw new GateError('INVALID_PLAN'); }
  gate(saved.version === VERSION && saved.mode === 'READ_ONLY_PLAN' && saved.productionWritten === false && canonical(saved.target) === canonical(TARGET), 'PLAN_TARGET_MISMATCH');
  gate(saved.scriptSha256 === sha(await fs.readFile(SCRIPT)) && saved.intentHash === hash(INTENT) && canonical(saved.intent) === canonical(INTENT), 'PLAN_CODE_OR_INTENT_CHANGED');
  gate(saved.beforeHash === hash({ before: saved.before, operators: saved.operators }), 'PLAN_SNAPSHOT_CORRUPTED');
  verifyBaseline(saved.before);
  verifyOperators(saved.operators);
  const operators = readOfficial('tenant-odim', OPERATOR_SQL);
  verifyOperators(operators);

  const { loadProdEnv } = await import(pathToFileURL(path.join(OFFICIAL, 'prod-env.mjs')).href);
  const configured = loadProdEnv();
  let url;
  try { url = new URL(configured.PROD_SQL_WHATSAPP_URL); } catch { throw new GateError('CONFIGURED_CONNECTION_INVALID'); }
  gate(url.protocol === 'mysql:' && url.hostname === TARGET.host && Number(url.port || 3306) === TARGET.port && decodeURIComponent(url.pathname.slice(1)) === TARGET.database && !configured.PROD_SQL_WHATSAPP_SSH, 'CONFIGURED_TARGET_MISMATCH');
  const mysql = createRequire(path.join(OFFICIAL, 'package.json'))('mysql2/promise');
  const db = await mysql.createConnection({ host: TARGET.host, port: TARGET.port, database: TARGET.database, user: decodeURIComponent(url.username), password: decodeURIComponent(url.password), multipleStatements: false, connectTimeout: 10000 });
  let locked = false, inTransaction = false, committed = false;
  try {
    const [identity] = await db.query('SELECT @@hostname host,@@server_uuid uuid,DATABASE() databaseName');
    verifyIdentity(identity);
    const [tables] = await db.query("SELECT ENGINE engine FROM information_schema.TABLES WHERE TABLE_SCHEMA='inpulse-whatsapp' AND TABLE_NAME='parameters'");
    gate(tables.length === 1 && tables[0].engine === 'InnoDB', 'TRANSACTIONAL_TABLE_REQUIRED');
    const [[lock]] = await db.execute('SELECT GET_LOCK(?,0) acquired', ['inpulse:odim:modern-ai:20261110']);
    gate(Number(lock.acquired) === 1, 'ACTIVATION_LOCK_UNAVAILABLE');
    locked = true;
    await db.query('SET SESSION innodb_lock_wait_timeout=5');
    await db.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE');
    await db.beginTransaction();
    inTransaction = true;
    const [before] = await db.query(PARAMETER_SQL + ' FOR UPDATE');
    verifyBaseline(before);
    gate(saved.beforeHash === hash({ before, operators }), 'PARAMETER_SNAPSHOT_CHANGED');
    await privateWrite(out, 'before-and-intent.json', { version: VERSION, at: new Date().toISOString(), approvedPlanSha256: approvedSha, target: TARGET, before, operators, intent: INTENT, operatorRowsWritten: false });
    const inserted = [];
    for (const desired of INTENT) {
      const [result] = await db.execute('INSERT INTO parameters (scope,instance,sectorId,userId,`key`,value) VALUES (?,?,?,?,?,?)', [desired.scope, desired.instance, desired.sectorId, desired.userId, desired.key, desired.value]);
      gate(result.affectedRows === 1, 'INSERT_COMPARE_AND_SET_FAILED');
      inserted.push({ id: result.insertId, ...desired });
    }
    const [after] = await db.query(PARAMETER_SQL + ' FOR UPDATE');
    verifyAfter(before, after, inserted);
    await privateWrite(out, 'transaction-verified.json', { version: VERSION, beforeHash: saved.beforeHash, after, inserted, operatorRowsWritten: false, committed: false });
    await db.commit();
    inTransaction = false;
    committed = true;
    const verified = readOfficial('whatsapp', PARAMETER_SQL);
    verifyAfter(before, verified, inserted);
    const afterOperators = readOfficial('tenant-odim', OPERATOR_SQL);
    verifyOperators(afterOperators);
    const receipt = { version: VERSION, state: 'APPLIED_VERIFIED', at: new Date().toISOString(), approvedPlanSha256: approvedSha, target: TARGET, inserted, after: verified, operatorStates: afterOperators, preservedParameterRows: before.length, productionWritten: true, operatorRowsWritten: false, ...(EXTEND_INFOTEC ? { operator1RolePreserved: true } : { operator32StillInactive: true, operator534RolePreserved: true }), legacyHistoryStillDisabled: true, aiAgentFlagsWritten: false };
    await privateWrite(out, 'receipt.json', receipt);
    return { state: receipt.state, insertedParameters: inserted.length, operatorRowsWritten: false, legacyHistoryStillDisabled: true };
  } catch (error) {
    let rolledBack = false;
    if (inTransaction) { try { await db.rollback(); rolledBack = true; } catch {} }
    await privateWrite(out, 'failure.json', { version: VERSION, code: error instanceof GateError ? error.code : 'DATABASE_OR_IO_FAILURE', productionCommitted: committed, transactionRolledBack: rolledBack, automaticRetry: false, at: new Date().toISOString() }).catch(() => {});
    throw new GateError(committed ? 'COMMITTED_INSPECT_PRIVATE_RECEIPTS' : error instanceof GateError ? error.code : 'ACTIVATION_FAILED_BEFORE_COMMIT');
  } finally {
    if (locked) await db.execute('SELECT RELEASE_LOCK(?) released', ['inpulse:odim:modern-ai:20261110']).catch(() => {});
    await db.end().catch(() => {});
  }
}

async function main() {
  const args = process.argv.slice(2);
  const flags = new Set(['--plan', '--apply', '--enable-user-authorized-modern-ai', '--extend-infotec']);
  const values = new Set(['--out', '--plan-file', '--approved-plan-sha256']);
  const parsed = new Map();
  for (let index = 0; index < args.length; index++) {
    const name = args[index];
    gate((flags.has(name) || values.has(name)) && !parsed.has(name), 'INVALID_ARGUMENTS');
    if (flags.has(name)) parsed.set(name, true);
    else { gate(typeof args[index + 1] === 'string' && !args[index + 1].startsWith('--'), 'ARGUMENT_VALUE_REQUIRED'); parsed.set(name, args[++index]); }
  }
  gate(parsed.has('--plan') !== parsed.has('--apply') && parsed.has('--out'), 'PLAN_OR_APPLY_AND_PRIVATE_OUT_REQUIRED');
  if (parsed.has('--apply')) gate(parsed.has('--enable-user-authorized-modern-ai') && parsed.has('--plan-file') && parsed.has('--approved-plan-sha256'), 'EXPLICIT_REVIEW_ACK_REQUIRED');
  else gate(!parsed.has('--plan-file') && !parsed.has('--approved-plan-sha256') && !parsed.has('--enable-user-authorized-modern-ai'), 'INVALID_PLAN_ARGUMENTS');
  const out = path.resolve(parsed.get('--out'));
  await preparePrivateOutput(out);
  const result = parsed.has('--plan') ? await plan(out) : await apply(out, parsed.get('--plan-file'), parsed.get('--approved-plan-sha256'));
  console.log(JSON.stringify(result));
}
if (process.argv[1] && path.resolve(process.argv[1]) === SCRIPT) main().catch(error => { console.error(JSON.stringify({ ok: false, code: error instanceof GateError ? error.code : 'SAFE_FAILURE', automaticRetry: false, inspectPrivateReceipts: true })); process.exitCode = 1; });
