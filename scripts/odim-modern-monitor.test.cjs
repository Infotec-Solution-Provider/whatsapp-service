const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const {spawnSync}=require('node:child_process');
const schema='odim_modern_monitor_fixture_'+crypto.randomBytes(4).toString('hex');
const sql=statement=>{const result=spawnSync('docker',['exec','-i','homolog-odim-mysql8-20261109','mysql','-uroot','--batch'],{input:statement,encoding:'utf8',windowsHide:true});assert.equal(result.status,0,result.stderr);};
const literal=value=>value===null?'NULL':typeof value==='number'?String(value):"'"+String(value).replace(/\\/g,'\\\\').replace(/'/g,"''")+"'";
const insert=(table,value)=>`INSERT INTO ${table} (${Object.keys(value).map(x=>'`'+x+'`').join(',')}) VALUES (${Object.values(value).map(literal).join(',')});`;
const now=Date.now(),at=minutes=>new Date(now+minutes*60000).toISOString().slice(0,23).replace('T',' ');
let fixtureCreated=false,real;
const queries=[],channelQueries=[],crmQueries=[];
let flagReads=0;
let flags={feature_new_frontend_enabled:'true',feature_odim_usable_copy_enabled:'true','monitor:sla_minutes':'30'};
const channels=Array.from({length:25},(_,index)=>({id:index+1,instance:'odim',name:'Canal '+String(index+1).padStart(2,'0'),phone:String(1000+index),isActive:true,wabaToken:'fixture-private-never-return',remoteClientUrl:'fixture-private-url'}));
channels.push({id:999,instance:'foreign',name:'Canal estrangeiro',phone:'foreign',isActive:true,wabaToken:'foreign-private-never-return'});
function matching(where){assert.equal(where.instance,'odim');return channels.filter(row=>row.instance===where.instance&&(!where.OR||where.OR.some(condition=>Object.entries(condition).some(([key,value])=>row[key].includes(value.contains)))));}
const fake={
 $queryRawUnsafe:async(query,...values)=>{if(query.includes('MAX_EXECUTION_TIME(10000)')){assert.match(query,/AS unread FROM chats c /);assert(query.includes('c.is_finished=1')&&query.includes('EXISTS('));}else assert.match(query,/MAX_EXECUTION_TIME\(5000\)/);assert(values.includes('odim'));queries.push({query,values});return real.$queryRawUnsafe(query,...values);},
 wppClient:{
  findMany:async query=>{channelQueries.push(query);assert.deepEqual(query.select,{id:true,name:true,phone:true,isActive:true});assert.deepEqual(query.orderBy,[{name:'asc'},{id:'asc'}]);assert.equal(query.take,20);return matching(query.where).sort((a,b)=>a.name.localeCompare(b.name)||a.id-b.id).slice(query.skip,query.skip+query.take).map(row=>Object.fromEntries(Object.keys(query.select).map(key=>[key,row[key]])));},
  count:async({where})=>matching(where).length,
 }
};
function stub(relative,value){const filename=require.resolve(relative);require.cache[filename]={id:filename,filename,loaded:true,exports:{__esModule:true,default:value}};}
const empty={inProgress:0,waitingAgent:0,waitingCustomer:0,unread:0,overdue:0,scheduled:0,slaMinutes:30};
async function main(){
 sql(`CREATE DATABASE ${schema} CHARACTER SET utf8mb4;`);fixtureCreated=true;
 let setup=`USE ${schema};
 CREATE TABLE contacts(id INT PRIMARY KEY,instance VARCHAR(191),name VARCHAR(191),phone VARCHAR(191),customer_id INT);
 CREATE TABLE chats(id INT PRIMARY KEY,instance VARCHAR(191),contact_id INT,user_id INT,sector_id INT,bot_id INT,type VARCHAR(30),avatar_url TEXT,is_finished TINYINT,is_schedule TINYINT,started_at DATETIME(3),finished_at DATETIME(3),finished_by INT,result_id INT);
 CREATE TABLE messages(id INT PRIMARY KEY,instance VARCHAR(191),chat_id INT,contact_id INT,\`from\` VARCHAR(191),\`to\` VARCHAR(191),body TEXT,type VARCHAR(30),timestamp VARCHAR(30),sent_at DATETIME(3),status VARCHAR(30),client_id INT);
 CREATE TABLE schedules(id INT PRIMARY KEY,instance VARCHAR(191),chat_id INT,contact_id INT,description TEXT,scheduled_at DATETIME(3),schedule_date DATETIME(3),scheduled_by INT,scheduled_for INT,sector_id INT);
 CREATE TABLE internalchats(id INT PRIMARY KEY,instance VARCHAR(191),user_id INT,sector_id INT,is_finished TINYINT,started_at DATETIME(3),finished_at DATETIME(3),finished_by INT,is_group TINYINT,group_name VARCHAR(191),group_description TEXT,group_image_file_id INT,wpp_group_id VARCHAR(191));
 CREATE TABLE internalmessages(id INT PRIMARY KEY,instance VARCHAR(191),internalchat_id INT,\`from\` VARCHAR(191),type VARCHAR(30),body TEXT,timestamp VARCHAR(30),status VARCHAR(30),client_id INT);
 CREATE TABLE internal_chat_members(internalchatId INT,internalcontactId INT,joined_at DATETIME(3),last_read_at DATETIME(3));`;
 for(const row of [{id:1,instance:'odim',name:'Alfa',phone:'fixture-a',customer_id:100},{id:2,instance:'odim',name:'Beta',phone:'fixture-b',customer_id:200},{id:3,instance:'foreign',name:'Alfa',phone:'foreign',customer_id:100}])setup+=insert('contacts',row);
 for(const id of [1,2,3,4,5,6,7])setup+=insert('chats',{id,instance:id===5?'foreign':'odim',contact_id:id===5?3:id===2?2:1,user_id:id===6?null:id===2?534:9,sector_id:138,bot_id:id===4?88:null,type:'DEFAULT',is_finished:id===3?1:0,is_schedule:0,started_at:at(id===1?-120:-2),finished_at:id===3?at(-1):null});
 const message=(id,chat,from,minutes,status='RECEIVED',client=13,instance='odim')=>insert('messages',{id,instance,chat_id:chat,contact_id:chat===2?2:1,from,to:'fixture',body:'Fixture mensagem '+id,type:'chat',timestamp:String(now+minutes*60000),sent_at:at(minutes),status,client_id:client});
 setup+=message(11,1,'fixture-inbound',-60)+message(12,2,'user:534',-5,'SENT',14)+message(13,3,'fixture-inbound',-1,'READ')+message(14,4,'fixture-inbound',-1)+message(15,5,'fixture-inbound',-60,'RECEIVED',13,'foreign');
 for(const row of [{id:21,instance:'odim',chat_id:null,schedule_date:at(60)},{id:22,instance:'odim',chat_id:null,schedule_date:at(72*60)},{id:23,instance:'odim',chat_id:1,schedule_date:at(30)},{id:24,instance:'foreign',chat_id:null,schedule_date:at(30)}])setup+=insert('schedules',{...row,contact_id:1,description:'Fixture retorno',scheduled_at:at(-5),scheduled_by:9,scheduled_for:534,sector_id:138});
 for(const id of [31,32])setup+=insert('internalchats',{id,instance:id===31?'odim':'foreign',user_id:9,sector_id:138,is_finished:0,started_at:at(-60),is_group:1,group_name:'Fixture grupo'});
 setup+=insert('internal_chat_members',{internalchatId:31,internalcontactId:9,joined_at:at(-60),last_read_at:at(-30)});
 setup+=insert('internalmessages',{id:41,instance:'odim',internalchat_id:31,from:'user:32',body:'Fixture interno',timestamp:String(now-10*60000),type:'chat',status:'READ',client_id:13});
 sql(setup);
 const {PrismaClient}=require('@prisma/client');real=new PrismaClient({datasources:{db:{url:`mysql://root@127.0.0.1:13318/${schema}`}}});
 stub('../dist/services/prisma.service',fake);
 stub('../dist/services/parameters.service',{getSessionParams:async()=>{flagReads++;return flags;}});
 stub('../dist/services/instances.service',{executeQuery:async(instance,query,values)=>{assert.equal(instance,'odim');assert.match(query,/^SELECT CODIGO FROM clientes/);crmQueries.push({query,values});return [];}});
 const {getOdimModernMonitorSummary:summary,getOdimModernMonitorChannels:catalog}=require('../dist/services/odim-modern-monitor.service');
 const session={instance:'odim',role:'ADMIN',userId:9,sectorId:138};
 const all=await summary(session,{filters:{}});
 assert.deepEqual(all,{inProgress:5,waitingAgent:2,waitingCustomer:1,unread:2,overdue:1,scheduled:1,slaMinutes:30});
 const {readOdimModernSummary}=require('../dist/services/odim-modern-monitor/monitor-summary');
 const {parseMonitorRequest}=require('../dist/services/odim-modern-monitor/monitor-contract');
 const {buildMonitorQuery}=require('../dist/services/odim-modern-monitor/monitor-query');
 const oracle=async context=>{
  const current={...context,filters:{...context.filters,operationalStatus:'all'}},f=current.filters,result={...empty,slaMinutes:context.slaMinutes};
  const categories=[...(f.categories.showCustomerChats?['wpp']:[]),...(f.categories.showInternalChats||f.categories.showInternalGroups?['internal']:[]),...(f.categories.showSchedules?['schedule']:[])];
  for(const category of categories){const query=buildMonitorQuery(category,current);const [row]=await fake.$queryRawUnsafe("SELECT /*+ MAX_EXECUTION_TIME(5000) */ SUM(operational_status IN ('in_progress','waiting_agent','waiting_customer')) AS inProgress,SUM(operational_status='waiting_agent') AS waitingAgent,SUM(operational_status='waiting_customer') AS waitingCustomer,SUM(unread_count>0) AS unread,SUM(sla_breached=1) AS overdue,SUM(upcoming=1) AS scheduled FROM ("+query.sql+") candidate_summary",...query.params);for(const key of ['inProgress','waitingAgent','waitingCustomer','unread','overdue','scheduled'])result[key]+=Number(row?.[key]??0);}
  return result;
 };
 for(const filter of [{},{operationalStatus:'overdue'},{showFinished:false},{showOngoing:false},{showBots:true},{showUnreadOnly:true},{showPendingResponseOnly:true},{lastMessageChannelId:13},{user:534},{searchText:'Beta',searchColumn:'name'},{searchText:'fixture',searchColumn:'phone'},{searchText:'Fixture',searchColumn:'message'},{startedAt:{from:new Date(now-10*60000).toISOString(),to:new Date(now).toISOString()}},{finishedAt:{from:new Date(now-10*60000).toISOString()}},{scheduledAt:{from:new Date(now-10*60000).toISOString()}},{scheduledTo:{to:new Date(now+60*60000).toISOString()}},{scheduledBy:9},{scheduledFor:534},{showOnlyScheduled:true},{categories:{showCustomerChats:true,showInternalChats:false,showInternalGroups:false,showSchedules:false}}]){
  const context={session,local:false,slaMinutes:30,now:new Date(now),customerIds:[],filters:parseMonitorRequest({filters:filter}).filters};
  const expected=await oracle(context);
  const actual=await readOdimModernSummary(context,(query,...values)=>fake.$queryRawUnsafe(query,...values));
  assert.deepEqual(actual,expected,'Aggregated summary diverges for '+JSON.stringify(filter));
 }
 const input={filters:{operationalStatus:'overdue'}};
 assert.deepEqual(await summary(session,input),all);assert.equal(input.filters.operationalStatus,'overdue');
 assert.deepEqual(await summary(session,{filters:{searchText:'Beta',searchColumn:'name'}}),{...empty,inProgress:1,waitingCustomer:1});
 assert.deepEqual(await summary(session,{filters:{user:534}}),{...empty,inProgress:1,waitingCustomer:1,scheduled:1});
 assert.deepEqual(await summary(session,{filters:{lastMessageChannelId:13}}),{...empty,inProgress:1,waitingAgent:1,unread:1,overdue:1});
 assert.deepEqual(await summary(session,{filters:{categories:{showCustomerChats:false,showInternalChats:true,showInternalGroups:true,showSchedules:false}}}),{...empty,inProgress:1,unread:1});
 const countBeforeEmpty=queries.length;
 assert.deepEqual(await summary(session,{filters:{categories:{showCustomerChats:false,showInternalChats:false,showInternalGroups:false,showSchedules:false}}}),empty);
 assert.equal(queries.length,countBeforeEmpty);
 const attack="%' OR 1=1 --_=";
 assert.deepEqual(await summary(session,{filters:{searchText:attack,searchColumn:'all'}}),empty);
 assert(queries.some(call=>call.values.includes("%=%' OR 1==1 --=_==%")));assert(queries.every(call=>!call.query.includes(attack)));
 assert.equal(crmQueries.length,1);assert.deepEqual(crmQueries[0].values,["%=%' OR 1==1 --=_==%","%=%' OR 1==1 --=_==%"]);assert(!crmQueries[0].query.includes(attack));
 const second=await catalog(session,{page:2,search:' Canal '});assert.equal(second.totalCount,25);assert.equal(second.items.length,5);assert.equal(second.pageSize,20);assert.equal(second.page,2);assert.equal(channelQueries.at(-1).skip,20);assert.equal(channelQueries.at(-1).where.OR[0].name.contains,'Canal');
 assert(second.items.every(row=>Object.keys(row).sort().join(',')==='id,isActive,name,phone'&&row.id!==999));assert(!JSON.stringify(second).includes('fixture-private'));
 const maliciousCatalog=await catalog(session,{search:attack});assert.equal(maliciousCatalog.totalCount,0);assert.deepEqual(maliciousCatalog.items,[]);
 const beforeValidation=queries.length,channelCount=channelQueries.length;
 for(const invalid of [{page:0},{page:1.5},{page:{}},{search:'x'.repeat(101)},{search:[]}])await assert.rejects(catalog(session,invalid));
 await assert.rejects(summary(session,{filters:{user:"1 OR 1=1"}}));assert.equal(queries.length,beforeValidation);assert.equal(channelQueries.length,channelCount);
 const readsBeforeDenial=flagReads;
 for(const denied of [{...session,instance:'foreign'},{...session,role:'USER'}]){await assert.rejects(summary(denied,{}));await assert.rejects(catalog(denied,{}));}
 assert.equal(flagReads,readsBeforeDenial);
 for(const key of ['feature_new_frontend_enabled','feature_odim_usable_copy_enabled']){const previous=flags[key];for(const disabled of ['false','TRUE',undefined]){flags={...flags,[key]:disabled};await assert.rejects(summary(session,{}));await assert.rejects(catalog(session,{}));}flags={...flags,[key]:previous};}
 assert.equal(queries.length,beforeValidation);assert.equal(channelQueries.length,channelCount);
 // Exercise closed unread, pending-after-response, latest date/id ties, NULL message dates and prepared re-execution.
 sql(`USE ${schema};`+message(101,1,'user:9',-30,'SENT')+message(102,1,'fixture-inbound',-10)+message(103,3,'fixture-inbound',-1)+message(104,2,'fixture-inbound',-5)+message(105,2,'user:534',-5,'SENT')+insert('messages',{id:106,instance:'odim',chat_id:2,contact_id:2,from:'fixture-inbound',body:'Null date',type:'chat',timestamp:String(now),sent_at:null,status:'RECEIVED',client_id:14}));
 for(const slaMinutes of [null,30])for(const filter of [{},{showFinished:false},{showOngoing:false},{showUnreadOnly:true},{lastMessageChannelId:14},{searchText:'Fixture',searchColumn:'message'}]){
  const context={session,local:false,slaMinutes,now:new Date(now),customerIds:[],filters:parseMonitorRequest({filters:filter}).filters};
  const expected=await oracle(context);for(let repeat=0;repeat<2;repeat++)assert.deepEqual(await readOdimModernSummary(context,(query,...values)=>fake.$queryRawUnsafe(query,...values)),expected,'Repeated aggregate diverges for '+JSON.stringify({slaMinutes,filter,repeat}));
 }
 const infotecContext={session:{...session,instance:'infotec',sectorId:1},local:false,slaMinutes:30,now:new Date(now),customerIds:[],filters:parseMonitorRequest({}).filters};
 assert.deepEqual(await readOdimModernSummary(infotecContext,(query,...values)=>{assert(values.includes('infotec'));return real.$queryRawUnsafe(query,...values);}),empty,'Empty Infotec summary must not count populated Odim/foreign fixtures');
 assert(queries.some(call=>call.query.includes('MAX_EXECUTION_TIME(10000)')));
 console.log(JSON.stringify({passed:true,actualMysql:true,summaryCounts:true,nonStatusFiltersPreserved:true,statusTabIgnored:true,tenantIsolation:true,parameterAdmission:true,activeQueryDeadlineMs:5000,closedHistoricalDeadlineMs:10000,injectionBound:true,channelPagination:true,channelSafeProjection:true}));
}
main().catch(error=>{console.error(error);process.exitCode=1;}).finally(async()=>{if(real)await real.$disconnect();if(fixtureCreated)sql(`DROP DATABASE ${schema};`);});
