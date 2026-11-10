"""Publish only the reviewed Odim read-contract artifacts; keep shared search intact."""
import hashlib,json,os,pathlib,re,subprocess,sys
ROOT=pathlib.Path('/home/inpulse/htdocs/inpulse.infotecrs.inf.br/whatsapp/dist')
STAGE=pathlib.Path('/home/inpulse/odim-modern-ai-20261110/monitor')
NODE='/home/inpulse/.nvm/versions/node/v22.14.0/bin/node'
PM2='/home/inpulse/.nvm/versions/node/v22.14.0/bin/pm2'
BEFORE={
 'controllers/monitor.controller.js':'8385a51e036fb801dccbff1b0ed2491f7ea17810d9aac49e570133af6bbf9fb2',
 'middlewares/odim-access-only.middleware.js':'74994ee6fad02c25281920cb28bfe433e02c4c9e6d29448e6ebad4375ca6d0d3',
 'utils/odim-access-only.js':'68ff84af5a1f16ac5cc374507d290fda7403f598acf8fdae0da77d844a13d0ae',
 'services/odim-modern-monitor.service.js':None,
 'services/odim-modern-monitor/monitor-contract.js':None,
 'services/odim-modern-monitor/monitor-query.js':None,
 'services/odim-modern-monitor/monitor-channels.js':None,
}
V2_BEFORE={
 'controllers/monitor.controller.js':'0f41dd3424893608d6a074c51e080139510df3d242f5b4dd4829c76d7683aca5',
 'middlewares/odim-access-only.middleware.js':'f76053ca3d28213dac43643db4bdfaeb3cc85239ffb2130b419f5beddf11f370',
 'utils/odim-access-only.js':'e5bd83b2fbea2d04639dca285460f0615134de48b7421bc8bfcb8e0ffa4a9b8b',
 'services/odim-modern-monitor.service.js':'24d94a0b50dcd6eb6e175aa5132952535f836b5d8f4ebac1e3b001a41c16fe15',
 'services/odim-modern-monitor/monitor-contract.js':'dc5f15412d62c7874ca7c8de117eac2d4c707ad4dbff003a2e5736db20cc0744',
 'services/odim-modern-monitor/monitor-query.js':'0cca35485b2fc8d9970f589b50fcf961e9cb3e60efcc7cd9c7b94731d83e766a',
 'services/odim-modern-monitor/monitor-channels.js':'01ace6addf2759f9714a3567d0fb4c7862d47290a643da050450b8c1bfc0cbbe',
 'services/odim-modern-monitor/monitor-history.js':None,
 'services/odim-modern-monitor/monitor-summary.js':None,
}
V3_BEFORE={
 'controllers/monitor.controller.js':'88ce84a2d877ee2d1025350f401b93709f560541e47b34b24dbadcd7cdc398e1',
 'services/odim-modern-monitor/monitor-search.js':None,
 'services/odim-modern-monitor/monitor-summary.js':'1caabd0be43048c56e07c33201b300f4d18e7127c1cf0676f414d0c613ec2551',
}
def gate(ok,code):
 if not ok: raise RuntimeError(code)
def sha(data): return hashlib.sha256(data).hexdigest()
def exclusive(file,data):
 file.parent.mkdir(parents=True,exist_ok=True)
 fd=os.open(file,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
 with os.fdopen(fd,'wb') as f:f.write(data);f.flush();os.fsync(f.fileno())
def main():
 global STAGE,BEFORE
 gate(os.uname().nodename=='srv733293' and os.getuid()==1003,'HOST_OWNER_REQUIRED')
 gate(len(sys.argv)==3 and sys.argv[1] in ['--apply-reviewed','--apply-reviewed-v2','--apply-reviewed-v3'],'REVIEWED_MODE_REQUIRED')
 if sys.argv[1]=='--apply-reviewed-v2':
  STAGE=STAGE.parent/'monitor-v2';BEFORE=V2_BEFORE
 elif sys.argv[1]=='--apply-reviewed-v3':
  STAGE=STAGE.parent/'monitor-v3';BEFORE=V3_BEFORE
 raw=(STAGE/'manifest.json').read_bytes();gate(sha(raw)==sys.argv[2],'MANIFEST_PIN_FAILED')
 manifest=json.loads(raw);gate(set(manifest)==set(BEFORE),'ARTIFACT_ALLOWLIST_CHANGED')
 source={};old={}
 for name,expected in BEFORE.items():
  gate(isinstance(manifest[name],str) and re.fullmatch('[a-f0-9]{64}',manifest[name]),'INVALID_ARTIFACT_HASH')
  file=STAGE/'payload'/name;source[name]=file.read_bytes();gate(sha(source[name])==manifest[name],'ARTIFACT_CHANGED')
  target=ROOT/name
  gate(not target.is_symlink(),'TARGET_SYMLINK_REJECTED')
  if expected is None:gate(not target.exists(),'PRESERVE_EXISTING_ARTIFACT')
  else:old[name]=target.read_bytes();gate(sha(old[name])==expected,'DEPLOYED_ARTIFACT_CHANGED')
  subprocess.run([NODE,'--check',str(file)],check=True,capture_output=True)
 backup=STAGE/'before';gate(not backup.exists(),'PRESERVE_EXISTING_BACKUP');backup.mkdir(mode=0o700)
 exclusive(STAGE/'intent.json',(json.dumps({'before':BEFORE,'after':manifest})+'\n').encode())
 for name,data in old.items():exclusive(backup/name,data)
 for name,data in source.items():
  target=ROOT/name;pending=target.with_suffix('.js.odim-modern-next')
  exclusive(pending,data);os.chmod(pending,0o640);os.replace(pending,target)
 env=dict(os.environ);env['PATH']=str(pathlib.Path(NODE).parent)+':'+env.get('PATH','')
 result=subprocess.run([PM2,'restart','whatsapp','--silent'],env=env,capture_output=True)
 gate(result.returncode==0,'WHATSAPP_RESTART_FAILED')
 gate(all(sha((ROOT/name).read_bytes())==manifest[name] for name in BEFORE),'PUBLISHED_HASH_MISMATCH')
 receipt={'state':'PUBLISHED_VERIFIED','artifacts':manifest,'restartedOnly':'whatsapp','sharedSearchServiceReplaced':False}
 exclusive(STAGE/'receipt.json',(json.dumps(receipt)+'\n').encode());print(json.dumps(receipt))
try:main()
except Exception as e:
 print(json.dumps({'ok':False,'code':str(e) if isinstance(e,RuntimeError) else 'MONITOR_DEPLOY_FAILED','automaticRetry':False}));sys.exit(1)
