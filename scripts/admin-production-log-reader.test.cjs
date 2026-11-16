'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const filename=path.resolve(process.argv[2]||'dist/admin/processing-log-reader.js'),code=fs.readFileSync(filename,'utf8');
function fixture(storage,url,failSql=false,missingIndex=false){
 const state={created:[],acquires:0,releases:0,closed:0,dataReads:0},pool={end:async()=>{state.closed++;}},connection={release:()=>{state.releases++;}};
 const context={exports:{},module:{exports:{}},process:{env:{WHATSAPP_DATABASE_URL:'mysql://fixture/central-test',PROCESS_LOG_STORAGE:storage,LOGS_DATABASE_URL:url}}};context.module.exports=context.exports;
 context.require=name=>{
  if(name==='../logs/config')return{readLogsConfig:env=>{assert.equal(env.PROCESS_LOG_STORAGE,storage);return{storage,url:env.LOGS_DATABASE_URL};}};
  if(name==='../database/managed-mysql')return{createManagedPool:(...args)=>{state.created.push(args);return pool;},acquire:async p=>{assert.equal(p,pool);state.acquires++;return connection;},sql:async(c,statement,bindings)=>{assert.equal(c,connection);if(statement.includes('information_schema.STATISTICS'))return missingIndex?[]:['instance','created_at','id'].map(columnName=>({indexName:'window',columnName}));state.dataReads++;assert.equal(statement,'SELECT projected');assert.deepEqual(bindings,['tenant-a']);if(failSql)throw Error('query unavailable');return[{id:1}];}};
  if(name==='./admin-protocol')return{AdminProtocolError:class extends Error{constructor(statusCode,message){super(message);this.statusCode=statusCode;}}};
  throw Error('Unexpected dependency '+name);
 };
 vm.runInNewContext(code,context,{filename});return{api:context.exports,state};
}
async function main(){
 for(const storage of ['legacy','dedicated']){
  const f=fixture(storage,'mysql://fixture/logs-test');
  await f.api.readAdminLogPage('SELECT projected',['tenant-a']);await f.api.readAdminLogPage('SELECT projected',['tenant-a']);
  assert.equal(f.state.created.length,1);assert.deepEqual(f.state.created[0],[storage==='legacy'?'mysql://fixture/central-test':'mysql://fixture/logs-test',1,1]);assert.equal(f.state.releases,2);
  await f.api.closeAdminLogReader();assert.equal(f.state.closed,1);await f.api.closeAdminLogReader();assert.equal(f.state.closed,1);
 }
 const missing=fixture('dedicated',undefined);await assert.rejects(missing.api.readAdminLogPage('SELECT projected',['tenant-a']),/configured storage URL/);assert.equal(missing.state.created.length,0);
 const failure=fixture('dedicated','mysql://fixture/logs-test',true);await assert.rejects(failure.api.readAdminLogPage('SELECT projected',['tenant-a']),/query unavailable/);assert.equal(failure.state.releases,1);assert.equal(failure.state.created.length,1);
 const noIndex=fixture('legacy',undefined,false,true);await assert.rejects(noIndex.api.readAdminLogPage('SELECT projected',['tenant-a']),error=>error.statusCode===503);assert.equal(noIndex.state.dataReads,0);assert.equal(noIndex.state.releases,1);
 console.log('Production admin log reader: owning database selection, required index before data reads, no fallback, finite pool, binding forwarding, release and shutdown passed; no database connection.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
