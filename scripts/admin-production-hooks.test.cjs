'use strict';
const assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const filename=path.resolve(process.argv[2]||'dist/services/whatsapp.service.js');
const code=fs.readFileSync(filename,'utf8');
let blocked=false,configApplied,dbReads=0,loadStrict;
class Provider {constructor(id,instance){this.id=id;this.instance=instance;this.destroyed=0;}async destroy(){this.destroyed++;}setHumanBehaviorConfig(config){this.human=config;}}
class Wweb extends Provider {} class Waba extends Provider {} class Gupshup extends Provider {} class Remote extends Provider {}
const classes={'wwebjs-whatsapp-client':Wweb,'waba-whatsapp-client':Waba,'gupshup-whatsapp-client':Gupshup,'remote-whatsapp-client':Remote};
const context={exports:{},module:{exports:{}},console,process:{env:{}},Buffer,Map,Set,structuredClone};context.module.exports=context.exports;
context.require=name=>{
 if(name==='@prisma/client')return{WppClientType:{WWEBJS:'WWEBJS',WABA:'WABA',GUPSHUP:'GUPSHUP',REMOTE:'REMOTE'}};
 if(name==='@rgranatodutra/http-errors')return{BadRequestError:Error,InternalServerError:Error,NotFoundError:Error};
 if(name==='../utils/odim-access-only')return{assertOdimChannelAllowed:instance=>{if(blocked&&instance==='odim')throw Error('ODIM_ACCESS_ONLY');}};
 if(name==='./prisma.service')return{__esModule:true,default:{wppClient:{findFirst:async()=>{dbReads++;return null;}}}};
 if(name==='./human-behavior-config.service')return{__esModule:true,default:{applyConfig:(_instance,value)=>configApplied=structuredClone(value),loadConfig:async(_instance,strict)=>{loadStrict=strict;throw Error('database unavailable');}}};
 for(const[key,Class]of Object.entries(classes))if(name.endsWith('/'+key))return{__esModule:true,default:Class};
 return{};
};
vm.runInNewContext(code,context,{filename});const service=context.exports.default;
async function main(){
 const unrelated=new Waba(2,'tenant-b'),existing=new Wweb(1,'tenant-a');service.clients.set(1,existing);service.clients.set(2,unrelated);
 const row={id:1,instance:'tenant-a',type:'WABA',name:'fixture',phone:'',isActive:true};
 await assert.rejects(service.reloadClient('tenant-a',1,{...row,instance:'tenant-b'}),/pertence ao alvo/);
 assert.equal(existing.destroyed,0);assert.equal(service.clients.get(1),existing);
 await service.reloadClient('tenant-a',1,row);
 assert.equal(existing.destroyed,1);assert.ok(service.clients.get(1)instanceof Waba);assert.equal(service.clients.get(2),unrelated);assert.equal(dbReads,0);
 service.clients.set(3,new Wweb(3,'odim'));blocked=true;
 await assert.rejects(service.reloadClient('odim',3,{...row,id:3,instance:'odim'}),/ODIM_ACCESS_ONLY/);assert.equal(service.clients.get(3).destroyed,0);
 await assert.rejects(service.reloadHumanBehavior('odim',{}),/ODIM_ACCESS_ONLY/);
 const a=new Wweb(4,'tenant-a'),b=new Wweb(5,'tenant-b');service.clients.set(4,a);service.clients.set(5,b);
 const config={enabled:false,readingSpeed:{min:20,max:30}};await service.reloadHumanBehavior('tenant-a',config);
 assert.deepEqual(a.human,configApplied);assert.equal(b.human,undefined);assert.notEqual(configApplied,config);
 await assert.rejects(service.reloadHumanBehavior('tenant-a'),/database unavailable/);assert.equal(loadStrict,true);
 console.log('Production admin hooks: target/actor isolation, explicit captured revision, unrelated sessions, Odim guards and strict cache apply passed; zero provider/network/SQL actions.');
}
main().catch(error=>{console.error(error);process.exitCode=1;});
