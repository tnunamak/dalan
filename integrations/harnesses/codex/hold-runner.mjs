import {randomUUID} from 'node:crypto';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {pathToFileURL} from 'node:url';
import {spawn,spawnSync} from 'node:child_process';
import {setTimeout as wait} from 'node:timers/promises';
import {requesterWaitHostMaxSec} from '../../../src/requester-wait-budget.mjs';

const inside=(root,file)=>{
  const r=relative(root,file);
  return !!r&&!r.startsWith('..'+sep)&&r!=='..'&&!isAbsolute(r);
};
export function assertFixtureHome(root,home,env,paths){
  if(!inside(realpathSync(root),realpathSync(home))||env.HOME!==home||env.DALAN_HOME!==home||
     env.DALAN_LOOPBACK!=='1'||env.DALAN_AUTH_MODE!=='builtin')throw Error('wrong isolated fixture HOME');
  for(const key of ['config_dir','data_dir','state_dir','workspace_root']){
    if(typeof paths?.[key]!=='string'||!isAbsolute(paths[key])||!inside(home,resolve(paths[key])))
      throw Error('wrong isolated service directory');
    // Directories already created by init must not be aliases out of HOME.
    let check=paths[key];
    while(inside(home,check)){
      try{if(!inside(home,realpathSync(check)))throw Error('wrong isolated service directory');break;}
      catch(e){if(e.code!=='ENOENT')throw e;check=dirname(check);}
    }
  }
}
const run=(argv,{env,input})=>{
  const out=spawnSync(process.execPath,argv,{env,input,encoding:'utf8',timeout:12_000});
  if(out.status!==0)throw Error('scratch setup command failed');
  return out.stdout;
};
const runtimeDefault={
  run,
  start(argv,env,parentLog){
    const child=spawn(process.execPath,argv,{env,stdio:['ignore','pipe','pipe']});
    child.once('error',error=>{child.fixtureStartError=error;});
    child.stdout.pipe(parentLog,{end:false});child.stderr.pipe(parentLog,{end:false});
    return child;
  },
  async ready(child,check,signal){
    for(let i=0;i<150;i++){
      signal?.throwIfAborted();
      if(child.fixtureStartError||child.exitCode!==null||child.signalCode!==null)throw Error('scratch bridge exited before readiness');
      try{check();return;}catch{await wait(100,undefined,{signal});}
    }
    throw Error('scratch bridge did not reach readiness');
  },
  async stop(child){
    if(!child.pid||child.exitCode!==null||child.signalCode!==null)return;
    const exited=new Promise(r=>child.once('exit',r));
    child.kill('SIGTERM');
    const guard=new AbortController();
    try{
      if(await Promise.race([exited.then(()=>true),wait(2000,false,{signal:guard.signal})])===false){
        child.kill('SIGKILL');await exited;
      }
    }finally{guard.abort();}
  },
};

// No host account command is run here. The operator supplies the native
// child in their approved installed test client, using the staged project.
export async function prepareCodexHold({packageRoot,version,port,parentLog=process.stderr,runtime=runtimeDefault,signal}){
  if(!isAbsolute(packageRoot)||typeof version!=='string'||!Number.isInteger(port)||port<1024||port>65535)
    throw Error('supply an absolute pinned package, expected version and unused loopback port');
  signal?.throwIfAborted();
  const pkg=realpathSync(packageRoot), meta=JSON.parse(readFileSync(join(pkg,'package.json'),'utf8'));
  if(meta.name!=='@tnunamak/dalan'||meta.version!==version)throw Error('pinned Dalan version mismatch');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'dalan-codex-hold-')));
  const home=join(root,'service'),project=join(root,'parent-project'),generated=join(root,'generated');
  const env={PATH:process.env.PATH, HOME:home,DALAN_HOME:home,DALAN_NO_FOLLOW:'1',
    DALAN_LOOPBACK:'1',DALAN_AUTH_MODE:'builtin',DALAN_PORT:String(port)};
  const bin=join(pkg,'bin/dalan.mjs');
  let child;
  const close=async()=>{try{if(child){await runtime.stop(child);child=undefined;}}finally{rmSync(root,{recursive:true,force:true});}};
  try{
    runtime.run([bin,'init','--legacy','--public-url','http://127.0.0.1:'+port],{env});
    const paths=JSON.parse(runtime.run([bin,'paths','--json'],{env}));
    assertFixtureHome(root,home,env,paths);
    signal?.throwIfAborted();
    child=runtime.start([join(pkg,'src/server.mjs')],env,parentLog);
    await runtime.ready(child,()=>JSON.parse(runtime.run([bin,'status','--json'],{env})),signal);
    signal?.throwIfAborted();
    const request_id='req_'+randomUUID();
    const frame={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'dalan_work_offer',arguments:{execution:'none',
      assignment:{schema_version:1,request_id,brief:'Keep this repository-free synthetic job queued.',inputs:[],
        expected_output:'Only a synthetic report if later explicitly requested.',execution_scope:'read-only'}}}};
    const offered=JSON.parse(runtime.run([bin,'mcp'],{env,input:JSON.stringify(frame)+'\n'}));
    const receipt=offered.result?.structuredContent;
    if(offered.result?.isError||receipt?.request_id!==request_id||!receipt.subagent_id||receipt.status!=='queued')
      throw Error('one original queued work receipt required');
    runtime.run([join(pkg,'integrations/harnesses/codex/generate.mjs'),generated,String(requesterWaitHostMaxSec)],{env});
    const agents=join(project,'.codex/agents'); mkdirSync(agents,{recursive:true,mode:0o700});
    writeFileSync(join(agents,'dalan.toml'),readFileSync(join(generated,'.codex/agents/dalan.toml')),{mode:0o600});
    let settings=readFileSync(join(generated,'config/dalan.mcp.toml'),'utf8');
    settings=settings.replace('command = "dalan"', 'command = '+JSON.stringify(process.execPath))
      .replace('args = ["mcp"]','args = '+JSON.stringify([bin,'mcp']));
    settings+='\n[mcp_servers.dalan.env]\nDALAN_HOME = '+JSON.stringify(home)+'\nDALAN_NO_FOLLOW = "1"\n';
    writeFileSync(join(project,'.codex/config.toml'),settings,{mode:0o600});
    const metadata={version,project,request_id,subagent_id:receipt.subagent_id,host_budget_seconds:requesterWaitHostMaxSec};
    writeFileSync(join(root,'run.json'),JSON.stringify(metadata,null,2)+'\n',{mode:0o600});
    return {metadata,close};
  }catch(error){await close();throw error;}
}

if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
  try{
    if(process.argv.length!==5)throw Error('usage: hold-runner.mjs ABSOLUTE_PACKAGE VERSION LOOPBACK_PORT');
    const control=new AbortController(),stop=()=>control.abort();
    process.once('SIGINT',stop);process.once('SIGTERM',stop);
    let prepared;
    try{
      prepared=await prepareCodexHold({packageRoot:process.argv[2],version:process.argv[3],port:Number(process.argv[4]),signal:control.signal});
      console.log(JSON.stringify(prepared.metadata));
      if(!control.signal.aborted)await new Promise(r=>control.signal.addEventListener('abort',r,{once:true}));
    }finally{
      process.off('SIGINT',stop);process.off('SIGTERM',stop);
      await prepared?.close();
    }
  }catch(e){console.error(e.message);process.exitCode=1;}
}
