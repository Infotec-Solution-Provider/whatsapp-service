"""Deploy the single reviewed parameters-controller artifact for Odim modern UI."""
import hashlib,json,os,pathlib,subprocess,sys

TARGET=pathlib.Path('/home/inpulse/htdocs/inpulse.infotecrs.inf.br/whatsapp/dist/controllers/parameters.controller.js')
STAGE=pathlib.Path('/home/inpulse/odim-modern-ai-20261110/parameters')
BEFORE='eea8e71efc8c8e7dec46f2115b2e0234e4fd1f35c0488be608d945072473d814'
NODE='/home/inpulse/.nvm/versions/node/v22.14.0/bin/node'
PM2='/home/inpulse/.nvm/versions/node/v22.14.0/bin/pm2'
def gate(value,code):
    if not value: raise RuntimeError(code)
def sha(data): return hashlib.sha256(data).hexdigest()
def write_new(file,data):
    fd=os.open(file,os.O_WRONLY|os.O_CREAT|os.O_EXCL,0o600)
    with os.fdopen(fd,'wb') as f: f.write(data);f.flush();os.fsync(f.fileno())
def main():
    gate(os.uname().nodename=='srv733293','HOST_PIN')
    artifact=STAGE/'parameters.controller.js';new=artifact.read_bytes();old=TARGET.read_bytes()
    gate(sha(old)==BEFORE,'DEPLOYED_CONTROLLER_CHANGED')
    gate(sys.argv[1:2]==['--apply-reviewed'] and len(sys.argv)==3 and sha(new)==sys.argv[2],'REVIEWED_ARTIFACT_REQUIRED')
    subprocess.run([NODE,'--check',str(artifact)],check=True,capture_output=True)
    write_new(STAGE/'parameters-controller.before.js',old)
    write_new(STAGE/'intent.json',(json.dumps({'before':BEFORE,'after':sha(new),'singleArtifact':True})+'\n').encode())
    pending=TARGET.with_suffix('.js.odim-modern-next');write_new(pending,new);os.chmod(pending,0o640);os.replace(pending,TARGET)
    env=dict(os.environ);env['PATH']=str(pathlib.Path(NODE).parent)+':'+env.get('PATH','')
    result=subprocess.run([PM2,'restart','whatsapp'],env=env,capture_output=True)
    gate(result.returncode==0,'WHATSAPP_RESTART_FAILED')
    receipt={'parametersControllerPublished':True,'beforeSha':BEFORE,'afterSha':sha(new),'restartedOnly':'whatsapp'}
    write_new(STAGE/'receipt.json',(json.dumps(receipt)+'\n').encode());print(json.dumps(receipt))
try:main()
except Exception as e:
    print(json.dumps({'ok':False,'code':str(e) if isinstance(e,RuntimeError) else 'PARAMETERS_DEPLOY_FAILED'}));sys.exit(1)
