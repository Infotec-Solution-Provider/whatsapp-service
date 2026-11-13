const assert = require('node:assert/strict');
const { performance } = require('node:perf_hooks');
const { spawnSync } = require('node:child_process');
const Module = require('node:module');
const path = require('node:path');
const fs = require('node:fs');
const fixture = require('./monitor-qa.cjs').createFixture('benchmark');
const { schema, sql } = fixture;
const output = process.argv[2];
assert(output, 'Pass a local JSON output path explicitly');
const soakOnly = process.argv.includes('--soak-only');
require('ts-node/register/transpile-only');
const stub = relative => { const id = require.resolve(relative); require.cache[id] = { id, filename: id, loaded: true, exports: { __esModule: true, default: {} } }; };
for (const file of ['prisma', 'parameters', 'instances']) stub('../src/services/' + file + '.service.ts');
const { parseMonitorRequest } = require('../src/services/odim-modern-monitor/monitor-contract.ts');
const candidateSearch = require('../src/services/odim-modern-monitor/monitor-search.ts').readOdimModernMonitorSearch;
const candidateSummary = require('../src/services/odim-modern-monitor/monitor-summary.ts').readOdimModernSummary;
function baseline(name) {
  const result = spawnSync('git', ['show', '6c89de2:src/services/odim-modern-monitor/' + name + '.ts'], { encoding: 'utf8', windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  const filename = path.resolve('src/services/odim-modern-monitor/' + name + '.baseline.ts');
  const mod = new Module(filename, module); mod.filename = filename; mod.paths = Module._nodeModulePaths(path.dirname(filename));
  mod._compile(require('typescript').transpile(result.stdout, { module: require('typescript').ModuleKind.CommonJS, target: require('typescript').ScriptTarget.ES2022, esModuleInterop: true }), filename);
  return mod.exports;
}
const baselineSearch = baseline('monitor-search').readOdimModernMonitorSearch;
const baselineSummary = baseline('monitor-summary').readOdimModernSummary;
const now = Date.parse('2026-11-13T15:00:00.000Z');
const session = { instance: 'odim', role: 'ADMIN', userId: 9, sectorId: 138 };
let real, created = false;
const report = { fixture: { chats: 100000, messages: 1000000, data: 'synthetic', mysql: '8.0.46', baseline: '6c89de2', schema }, scenarios: [] };
const percentile = (values, q) => values.toSorted((a,b) => a-b)[Math.min(values.length-1, Math.ceil(values.length*q)-1)];
const metrics = values => ({ p50: percentile(values,.5), p95: percentile(values,.95), p99: percentile(values,.99), max: Math.max(...values) });
async function main() {
  sql(`CREATE DATABASE ${schema} CHARACTER SET utf8mb4;`); created = true;
  // Match currently verified central indexes; do not add speculative status indexes.
  sql(`USE ${schema};
CREATE TABLE digits(n INT PRIMARY KEY); INSERT INTO digits VALUES(0),(1),(2),(3),(4),(5),(6),(7),(8),(9);
CREATE TABLE numbers AS SELECT a.n+10*b.n+100*c.n+1000*d.n+10000*e.n+1 AS id FROM digits a CROSS JOIN digits b CROSS JOIN digits c CROSS JOIN digits d CROSS JOIN digits e;
CREATE TABLE contacts(id INT PRIMARY KEY,instance VARCHAR(191),name VARCHAR(191),phone VARCHAR(191),customer_id INT);
CREATE TABLE chats(id INT PRIMARY KEY,instance VARCHAR(191),contact_id INT,user_id INT,sector_id INT,bot_id INT,type VARCHAR(30),avatar_url TEXT,is_finished TINYINT,is_schedule TINYINT,started_at DATETIME(3),finished_at DATETIME(3),finished_by INT,result_id INT,INDEX chats_instance_is_finished_finished_at_idx(instance,is_finished,finished_at),INDEX chats_instance_is_finished_user_id_sector_id_idx(instance,is_finished,user_id,sector_id),INDEX chats_instance_contact_id_is_finished_finished_at_idx(instance,contact_id,is_finished,finished_at));
CREATE TABLE messages(id INT PRIMARY KEY,instance VARCHAR(191),chat_id INT,contact_id INT,\`from\` VARCHAR(191),\`to\` VARCHAR(191),body TEXT,type VARCHAR(30),timestamp VARCHAR(30),sent_at DATETIME(3),status VARCHAR(30),client_id INT,INDEX messages_chat_id_fkey(chat_id),INDEX messages_instance_chat_id_sent_at_id_idx(instance,chat_id,sent_at,id),INDEX messages_instance_sent_at_chat_id_idx(instance,sent_at,chat_id));
CREATE TABLE schedules(id INT PRIMARY KEY,instance VARCHAR(191),chat_id INT,contact_id INT,description TEXT,scheduled_at DATETIME(3),schedule_date DATETIME(3),scheduled_by INT,scheduled_for INT,sector_id INT,INDEX(chat_id));
CREATE TABLE internalchats(id INT PRIMARY KEY,instance VARCHAR(191),user_id INT,sector_id INT,is_finished TINYINT,started_at DATETIME(3),finished_at DATETIME(3),finished_by INT,is_group TINYINT,group_name VARCHAR(191),group_description TEXT,group_image_file_id INT,wpp_group_id VARCHAR(191));
CREATE TABLE internalmessages(id INT PRIMARY KEY,instance VARCHAR(191),internalchat_id INT,\`from\` VARCHAR(191),type VARCHAR(30),body TEXT,timestamp VARCHAR(30),status VARCHAR(30),client_id INT);
CREATE TABLE internal_chat_members(internalchatId INT,internalcontactId INT,joined_at DATETIME(3),last_read_at DATETIME(3));
INSERT INTO contacts SELECT id,'odim',CONCAT('Synthetic ',id),CONCAT('550000',LPAD(id,7,'0')),IF(MOD(id,4)=0,NULL,id) FROM numbers;
INSERT INTO chats SELECT id,'odim',id,IF(MOD(id,10)=0,NULL,9),138,NULL,'DEFAULT',NULL,IF(id<=2000,0,1),0,DATE_SUB('2026-11-13 15:00:00',INTERVAL id MINUTE),IF(id<=2000,NULL,DATE_SUB('2026-11-13 15:00:00',INTERVAL (id-1) MINUTE)),NULL,NULL FROM numbers;
INSERT INTO messages SELECT (n.id-1)*10+d.n+1,'odim',n.id,n.id,IF(MOD(d.n,2)=0 OR MOD(n.id,10)=0,'synthetic-inbound','user:9'),'fixture',CONCAT('Synthetic message ',n.id,'/',d.n),'chat',CAST(1794579000000+n.id*1000+d.n AS CHAR),DATE_ADD('2026-11-13 14:10:00',INTERVAL (n.id*10+d.n) SECOND),IF((n.id<=2000 AND MOD(n.id,10)=0 OR MOD(n.id,1000)=0) AND d.n=8,'RECEIVED',IF(MOD(d.n,2)=0,'READ','SENT')),13 FROM numbers n CROSS JOIN digits d;
ANALYZE TABLE chats,messages,contacts;`);
  const { PrismaClient } = require('@prisma/client'); real = new PrismaClient({ datasources: { db: { url: fixture.url } } });
  const { monitorQueryStage } = require('../src/services/odim-modern-monitor/monitor-query-observation.ts');
  const scenarios = [
    { name: 'current-page', input: { pageSize: 20, filters: { showFinished: false } } },
    { name: 'current-unread', input: { pageSize: 20, filters: { showFinished: false, showUnreadOnly: true } } },
    { name: 'history-unread', input: { pageSize: 20, filters: { showOngoing: false, showUnreadOnly: true } } },
    { name: 'phone-search', input: { pageSize: 20, filters: { searchText: '5500000000010', searchColumn: 'phone' } } },
    { name: 'summary', summary: true, input: { filters: { showFinished: false } } }
  ];
  if (soakOnly) {
    const until = performance.now() + 15 * 60 * 1000, starts = performance.now(), sessions = [];
    await Promise.all([0,1,2].map(async actor => {
      const durations = [], sqlDurations = [], failures = []; let requests = 0;
      while (performance.now() < until) {
        const scenario = scenarios[requests % scenarios.length], request = parseMonitorRequest(scenario.input);
        const context = { session: {...session,userId:9+actor}, local:false, slaMinutes:30, now:new Date(now),customerIds:[],filters:request.filters };
        const execute = async(statement,...params) => {const start=performance.now();try{return await real.$queryRawUnsafe(statement,...params);}finally{sqlDurations.push(performance.now()-start);}};
        const start=performance.now();
        try { if(scenario.summary)await candidateSummary(context,execute);else await candidateSearch(context,request,execute); }
        catch(error){failures.push({request:requests,code:error.code??'UNKNOWN'});}
        durations.push(performance.now()-start);requests++;
        await new Promise(resolve=>setTimeout(resolve,5000));
      }
      sessions.push({actor,requests,applicationElapsedMs:metrics(durations),sqlElapsedMs:metrics(sqlDurations),failures});
    }));
    report.soak={durationMs:performance.now()-starts,concurrentSessions:3,refreshDelayMs:5000,sessions,http:false};
    fs.writeFileSync(output,JSON.stringify(report,null,2));console.log(JSON.stringify(report.soak)); return;
  }
  for (const scenario of scenarios) {
    const request = parseMonitorRequest(scenario.input), context = { session, local: false, slaMinutes: 30, now: new Date(now), customerIds: [], filters: request.filters };
    for (const version of ['baseline','candidate']) {
      const durations = [], queryDurations = [], stages = {}, failures = [];
      const execute = async (statement, ...params) => {
        const start = performance.now();
        try { return await real.$queryRawUnsafe(statement, ...params); }
        finally { const elapsed = performance.now()-start; queryDurations.push(elapsed); const stage=scenario.summary?'summary':monitorQueryStage(statement); (stages[stage]??=[]).push(elapsed); }
      };
      const read = scenario.summary ? version==='baseline'?baselineSummary:candidateSummary : version==='baseline'?baselineSearch:candidateSearch;
      const invoke = () => scenario.summary ? read(context, execute) : read(context, request, execute);
      let firstPassMs, signature;
      for (let i=0;i<101;i++) {
        const start = performance.now();
        try {
          const result=await invoke(); const key=scenario.summary?JSON.stringify(result):JSON.stringify({totalCount:result.totalCount,ids:result.rows.map(row=>row.category+':'+row.id)});
          if(signature===undefined)signature=key;else assert.equal(key,signature,'unstable results');
        } catch(error) { failures.push({ iteration:i,code:error.code??'UNKNOWN' }); if(failures.length>=3)break; }
        const elapsed=performance.now()-start; if(i===0)firstPassMs=elapsed;else durations.push(elapsed);
      }
      const result={name:scenario.name,version,firstPassMs,samples:durations.length,http:false,elapsedApplicationMs:metrics(durations),sqlElapsedMs:metrics(queryDurations),stages:Object.fromEntries(Object.entries(stages).map(([stage,values])=>[stage,metrics(values)])),failures,signature};
      report.scenarios.push(result); fs.writeFileSync(output,JSON.stringify(report,null,2)); console.log(JSON.stringify({...result,signature:undefined}));
    }
    const [old,newer]=report.scenarios.slice(-2); assert.equal(old.signature,newer.signature,'baseline/candidate differs for '+scenario.name);
  }
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{if(real)await real.$disconnect();if(created)sql('DROP DATABASE '+schema);});
