const assert=require('node:assert/strict');require('express-async-errors');const express=require('express');
let flags={feature_new_frontend_enabled:'true',feature_odim_usable_copy_enabled:'true'},flagReads=0,calls=[];
const stub=(file,value)=>{const id=require.resolve(file);require.cache[id]={id,filename:id,loaded:true,exports:value};};
stub('../dist/services/monitor.service',{__esModule:true,default:{searchMonitorData:async(session,input)=>{calls.push({kind:'legacy',session,input});return{items:[],totalCount:0};}}});
stub('../dist/services/parameters.service',{__esModule:true,default:{getSessionParams:async()=>{flagReads++;return flags;}}});
stub('../dist/services/odim-modern-monitor/monitor-search',{__esModule:true,searchOdimModernMonitor:async(session,input)=>{calls.push({kind:'modern',session,input});return{items:[],totalCount:0,page:input.page,pageSize:input.pageSize};}});
stub('../dist/services/odim-modern-monitor.service',{
  __esModule:true,
  getOdimModernMonitorChannels:async()=>({}),
  getOdimModernMonitorSummary:async()=>({}),
  getOdimModernMonitorHistory:async()=>({}),
  getLegacyInternalMonitorHistory:async(session,input)=>{
    calls.push({kind:'internal-history',session,input});
    return {messages:[],quotedMessages:[],nextCursor:null};
  }
});
stub('../dist/middlewares/is-authenticated.middleware',{__esModule:true,default:(req,res,next)=>{const token=req.headers.authorization;if(!token){res.sendStatus(401);return;}req.session={instance:token.startsWith('odim')?'odim':token.startsWith('infotec')?'infotec':'foreign',role:token.endsWith('admin')?'ADMIN':'USER',userId:token.endsWith('admin')?9:534,sectorId:138};next();}});
const controller=require('../dist/controllers/monitor.controller').default,{handleRequestError}=require('@rgranatodutra/http-errors');const app=express();app.use(express.json(),controller.router);app.use(handleRequestError);let server;
(async()=>{server=app.listen(0,'127.0.0.1');await new Promise(resolve=>server.once('listening',resolve));const base='http://127.0.0.1:'+server.address().port;
 const send=(token,body={page:1,pageSize:20,filters:{operationalStatus:'waiting_agent',lastMessageChannelId:13}})=>fetch(base+'/api/whatsapp/monitor/search',{method:'POST',headers:{'Content-Type':'application/json',...(token?{Authorization:token}:{})},body:JSON.stringify(body)});
 assert.equal((await send(null)).status,401);assert.equal(calls.length,0);
 assert.equal((await send('odim-admin')).status,200);assert.equal(calls.at(-1).kind,'modern');assert.deepEqual(calls.at(-1).input.filters,{operationalStatus:'waiting_agent',lastMessageChannelId:13});
 const beforeUser=calls.length;assert.equal((await send('odim-user')).status,403);assert.equal(calls.length,beforeUser);
 for(const key of ['feature_new_frontend_enabled','feature_odim_usable_copy_enabled']){const original=flags[key];for(const disabled of ['false','TRUE',undefined]){flags={...flags,[key]:disabled};assert.equal((await send('odim-user')).status,200);assert.equal(calls.at(-1).kind,'legacy');}flags={...flags,[key]:original};}
 flags={feature_new_frontend_enabled:'true',feature_odim_usable_copy_enabled:'false'};
 assert.equal((await send('infotec-admin')).status,200);assert.equal(calls.at(-1).kind,'modern');assert.equal(calls.at(-1).session.instance,'infotec');
 const beforeInfotecUser=calls.length;assert.equal((await send('infotec-user')).status,403);assert.equal(calls.length,beforeInfotecUser);
 for(const disabled of ['false','TRUE',undefined]){flags={feature_new_frontend_enabled:disabled};for(const actor of ['infotec-admin','infotec-user']){assert.equal((await send(actor)).status,200);assert.equal(calls.at(-1).kind,'legacy');}}
 const beforeForeign=flagReads;for(const actor of ['foreign-admin','foreign-user']){assert.equal((await send(actor)).status,200);assert.equal(calls.at(-1).kind,'legacy');}assert.equal(flagReads,beforeForeign);
 const history = token => fetch(base+'/api/whatsapp/monitor/internal-chats/7/messages?beforeId=20',{
   headers: token ? {Authorization:token} : {}
 });
 const beforeHistory=calls.length;
 assert.equal((await history(null)).status,401);
 assert.equal((await history('foreign-user')).status,403);
 assert.equal(calls.length,beforeHistory);
 for(const token of ['foreign-admin','odim-admin']) {
   const response=await history(token);
   assert.equal(response.status,200);
   assert.deepEqual(await response.json(),{data:{messages:[],quotedMessages:[],nextCursor:null}});
   assert.deepEqual(calls.at(-1).input,{id:'7',limit:undefined,beforeId:'20'});
   assert.equal(calls.at(-1).session.instance,token.split('-')[0]);
 }
 assert.equal(flagReads,beforeForeign);
 console.log(JSON.stringify({passed:true,actualController:true,modernOdimDispatch:true,modernInfotecDispatch:true,infotecIndependentOfOdimCopy:true,operatorDenied403:true,flagsOffLegacyPreserved:true,otherTenantsLegacyPreserved:true,requestFiltersPreserved:true}));
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>server?.close());
