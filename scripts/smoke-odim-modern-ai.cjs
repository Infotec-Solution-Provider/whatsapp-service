// Existing Odim accounts are read only through the official helper and kept in memory.
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const fs = require('node:fs');
const BASE = 'https://inpulse.infotecrs.inf.br';
const HELPER = 'C:/Users/rgran/.agents/skills/investigar-producao/scripts/prod-sql.mjs';
const final = process.argv.includes('--verify-enabled');
const gate = (ok, code) => { if (!ok) throw Object.assign(Error(code), {safeCode:code}); };
const report = {at:new Date().toISOString(), enabledVerification:final, users:[]};
async function credentials(id) {
  let stdout;
  try { ({stdout} = await promisify(execFile)(process.execPath, [HELPER, 'tenant-odim',
      `SELECT CODIGO,LOGIN,SENHA,ATIVO,NIVEL,SETOR FROM operadores WHERE CODIGO=${id} LIMIT 1`,
      '--json','--max-rows','1','--timeout-ms','10000'], {windowsHide:true,maxBuffer:1024*1024}));
  } catch { gate(false,'OFFICIAL_CREDENTIAL_READ_FAILED'); }
  const result = JSON.parse(stdout);
  gate(result.destino==='172.22.139.22:3306/crm_sgr' && result.rows?.length===1 && !result.truncado && !result.timeout,'CRM_SOURCE_CHANGED');
  const actor=result.rows[0];
  gate(actor.CODIGO===id && actor.ATIVO==='SIM' && actor.SETOR===138,'ACTOR_CHANGED');
  return actor;
}
async function check(id) {
  const row={id}, actor=await credentials(id);let token,cookie;
  const call=async(method,route,body)=>fetch(BASE+route,{method,redirect:'error',signal:AbortSignal.timeout(25000),
    headers:{...(token?{Authorization:'Bearer '+token}:{}),...(cookie?{Cookie:cookie}:{}),...(body?{'Content-Type':'application/json'}:{})},
    ...(body?{body:JSON.stringify(body)}:{})});
  try {
    const login=await call('POST','/api/auth/login',{instance:'odim',LOGIN:actor.LOGIN,SENHA:actor.SENHA});
    actor.LOGIN=null;actor.SENHA=null;gate(login.status===200,'LOGIN_FAILED');
    cookie=(login.headers.getSetCookie?.()||[]).map(x=>x.split(';')[0]).find(x=>x.startsWith('inpulse_rt_'));
    const session=await login.json();token=session.data?.token;
    gate(typeof token==='string' && session.data?.user?.CODIGO===id,'LOGIN_IDENTITY_MISMATCH');
    const response=await call('GET','/api/whatsapp/session/parameters');gate(response.status===200,'PARAMETERS_FAILED');
    const data=await response.json(),p=data.parameters;gate(p && typeof p==='object','PARAMETERS_CONTRACT');
    row.parameters={};for(const key of ['feature_new_frontend_enabled','feature_frontend_switch_enabled','feature_ai_enabled','feature_ai_supervisor_enabled','feature_ai_settings_enabled','feature_legacy_history_enabled'])row.parameters[key]=p[key]??null;
    if(final){
      for(const key of ['feature_new_frontend_enabled','feature_ai_enabled','feature_ai_supervisor_enabled'])gate(p[key]==='true','FEATURE_NOT_ENABLED');
      gate(p.feature_frontend_switch_enabled==='false','UNSUPPORTED_FRONTEND_SWITCH');
      gate(Object.hasOwn(data,'tenantPolicy') && data.tenantPolicy===null,'TENANT_POLICY_CONTRACT');
      if(id===1||id===6||id===9)gate(p.feature_ai_settings_enabled==='true','TENANT_KEY_SETTINGS_DISABLED');
      gate(p.feature_legacy_history_enabled==='false','HISTORY_FLAG_CHANGED');
      const ai=await call('GET','/api/ai/tenant-config/odim');row.aiConfigStatus=ai.status;
      gate(ai.status===200,'AI_CONFIG_UNREACHABLE');const config=await ai.json();
      row.aiKeyConfigured=config.data?.openaiKey?.configured;
      gate(typeof row.aiKeyConfigured==='boolean','AI_KEY_STATUS_CONTRACT');
      if(id===1||id===6||id===9){
        row.tenantKeyStorageAvailable=config.data?.openaiKey?.storageAvailable;
        gate(row.tenantKeyStorageAvailable===true,'TENANT_KEY_STORAGE_UNAVAILABLE');
        gate(config.data?.openaiKey?.source!=='environment','GLOBAL_KEY_FALLBACK_UNEXPECTED');
        const foreign=await call('GET','/api/ai/tenant-config/__odim_scope_probe__');
        row.foreignConfigStatus=foreign.status;gate(foreign.status===403,'AI_TENANT_ISOLATION');await foreign.body?.cancel();
        const assistant=await call('GET','/api/ai/supervisor-chat/sessions');
        row.aiAssistantStatus=assistant.status;gate(assistant.status===200,'AI_ASSISTANT_ACCESS_FAILED');await assistant.body?.cancel();
      }
      if(process.argv.includes('--verify-monitor')){
        const summary=await call('POST','/api/whatsapp/monitor/summary',{filters:{}});
        const channelList=await call('GET','/api/whatsapp/monitor/channels?page=1');
        row.monitorSummaryStatus=summary.status;row.monitorChannelsStatus=channelList.status;
        if(id===1||id===6||id===9){
          gate(summary.status===200 && channelList.status===200,'MODERN_MONITOR_CONTRACT_UNREACHABLE');
          const totals=(await summary.json()).data;
          for(const key of ['inProgress','waitingAgent','waitingCustomer','unread','overdue','scheduled'])gate(typeof totals?.[key]==='number' && Number.isFinite(totals[key]),'MONITOR_SUMMARY_CONTRACT');
          gate(totals.slaMinutes===null || typeof totals.slaMinutes==='number' && Number.isFinite(totals.slaMinutes),'MONITOR_SLA_CONTRACT');
          const page=(await channelList.json()).data;
          gate(Array.isArray(page?.items) && page.items.every(x=>[12,13,14].includes(x.id)),'MONITOR_CHANNEL_SCOPE');
        }else{
          gate(summary.status===403 && channelList.status===403,'MONITOR_OPERATOR_ROLE_CHANGED');
          await summary.body?.cancel();await channelList.body?.cancel();
        }
      }
    }
    const sectors=await call('GET','/api/whatsapp/sector/138/clients');gate(sectors.status===200,'CHANNELS_FAILED');
    const channels=await sectors.json();gate(Array.isArray(channels.data) && channels.data.every(x=>[12,13,14].includes(x.id) && (x.instance===undefined || x.instance==='odim')),'CROSS_TENANT_CHANNEL');row.channels=channels.data.map(x=>x.id);
    gate(row.channels.includes(13),'ODIM_CHANNEL_MISSING');
    row.passed=true;
  } finally {
    if(cookie){const logout=await call('POST','/api/auth/logout',{instance:'odim'});row.logoutStatus=logout.status;gate(logout.status===204,'EPHEMERAL_LOGOUT_FAILED');}
    token=null;cookie=null;report.users.push(row);
  }
}
(async()=>{
  const arg=process.argv.indexOf('--user-ids');
  const ids=arg>=0 ? process.argv[arg+1].split(',').map(Number) : final?[6,9,534]:[6];
  gate(ids.length>0 && ids.every(id=>[1,6,9,534].includes(id)),'STATIC_USER_ALLOWLIST_REQUIRED');
  for(const id of ids)await check(id);
  report.passed=true;
})().catch(e=>{report.passed=false;report.failure=e.safeCode||'SANITIZED_SMOKE_FAILURE';process.exitCode=1;})
.finally(()=>{
  const arg=process.argv.indexOf('--out');if(arg>=0)fs.writeFileSync(process.argv[arg+1],JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  console.log(JSON.stringify(report));
});
