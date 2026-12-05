// Private synthetic harness for installed caller tests. Never accepts an existing HOME.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { get } from 'node:http';
import { dirname, join, relative, isAbsolute } from 'node:path';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { beginPairing, DEMO_REDIRECT, workJob } from '../../src/demo-worker.mjs';

export const fixtureWorker='native-hold-fixture';
export const fixtureReport=(id,follow)=>'Dalan synthetic native hold '+(follow?'follow-up':'original')+' '+id+' café.';
export const fixtureDelay={fast:60, near_deadline:1_795_000};
export async function terminalFixture({observe, observeWaiter, finish, now, pause, ids, mode, emit}){
  const delay=fixtureDelay[mode];
  if(!Object.hasOwn(fixtureDelay,mode)||ids.length!==2||ids[0]===ids[1])throw Error('invalid fixture mode or request IDs');
  for(let i=0;i<ids.length;i++){
    const request_id=ids[i];
    const prior=i?ids[0]:null;
    await observe(request_id,prior);
    const started=await observeWaiter(request_id);
    emit({event:'fixture_wait_observed',request_id,prior_request_id:prior,at_ms:started,mode});
    const release=async ms=>{for(let rest=started+ms-now();rest>0;rest=started+ms-now())await pause(rest);};
    await release(i===0?delay:fixtureDelay.fast);
    const pending=await observe(request_id,prior);
    if(pending.status!=='queued')throw Error('synthetic job was no longer queued before fixture completion');
    const result=fixtureReport(request_id,i>0);
    const terminal=await finish(request_id,result);
    const elapsed=now()-started;
    if(terminal.status!=='finished'||terminal.report?.result!==result||!terminal.report?.receipt_id)
      throw Error('missing exact terminal fixture receipt');
    emit({event:'fixture_finished',request_id,prior_request_id:prior,at_ms:now(),elapsed_ms:elapsed,mode,
      receipt_id:terminal.report.receipt_id,result_sha256:createHash('sha256').update(result).digest('hex'),
      bridge_terminal_only:true,host_wait_observed:false,native_delivery_observed:false});
  }
}
const inHome=(home,path)=>{
  if(typeof path!=='string'||!isAbsolute(path))return false;
  const rel=relative(home,path);return !!rel&&!rel.startsWith('..')&&!isAbsolute(rel);
};
function ownerStatus(socket){
  return new Promise((resolve,reject)=>{
    const req=get({socketPath:socket,path:'/status'},res=>{
      let body='';res.setEncoding('utf8').on('data',s=>body+=s).on('end',()=>{
        try{if(res.statusCode!==200)throw Error('scratch status refused');resolve(JSON.parse(body));}catch(e){reject(e);}
      });
    });
    req.on('error',reject);req.setTimeout(2000,()=>req.destroy(Error('scratch status timeout')));
  });
}
async function run(port,mode,signal){
  if(!Number.isInteger(port)||port<1024||port>65535||!Object.hasOwn(fixtureDelay,mode))throw Error('usage: delayed-result-fixture.mjs LOOPBACK_PORT fast|near_deadline');
  const root=realpathSync(mkdtempSync(join(tmpdir(),'dalan-native-result-')));
  const home=join(root,'bridge');mkdirSync(home,{mode:0o700});
  const repo=join(import.meta.dirname,'..','..');
  const origin='http://127.0.0.1:'+port;
  const guard=join(repo,'scripts/runtime-loopback-guard.mjs');
  const env={HOME:home,DALAN_HOME:home,DALAN_LOOPBACK:'1',DALAN_AUTH_MODE:'builtin',
    DALAN_PORT:String(port),DALAN_BIND_HOST:'127.0.0.1',DALAN_NO_FOLLOW:'1',PATH:process.env.PATH};
  const cli=(...args)=>{
    const r=spawnSync(process.execPath,['--import',guard,join(repo,'bin/dalan.mjs'),...args],{env,encoding:'utf8',timeout:10000});
    if(r.status!==0)throw Error('scratch CLI failed: '+args[0]);
    return r.stdout;
  };
  const emit=v=>console.log(JSON.stringify(v));
  const until=async(fn,ms)=>{
    const deadline=performance.now()+ms;
    do{signal.throwIfAborted();const value=await fn();if(value)return value;await sleep(100,undefined,{signal});}
    while(performance.now()<deadline);
    throw Error('fixture observation expired');
  };
  let server,closed;
  try{
    await import(pathToFileURL(guard).href);
    cli('init','--worker',fixtureWorker,'--public-url',origin);
    const paths=JSON.parse(cli('paths','--json'));
    for(const k of ['config_dir','data_dir','state_dir','workspace_root']){
      const candidate=paths[k];
      if(!inHome(home,candidate))throw Error('unsafe scratch service directory');
      for(let current=candidate;current!==home;current=dirname(current)){
        try{if(realpathSync(current)!==current)throw Error('aliased scratch service directory');}
        catch(e){if(e.code!=='ENOENT')throw e;}
      }
    }
    const socket=join(paths.data_dir,'admin.sock');
    server=spawn(process.execPath,['--import',guard,join(repo,'src/server.mjs')],{env,stdio:['ignore','ignore','pipe']});
    let startup=null;
    server.stderr.setEncoding('utf8').on('data',s=>{if(s.includes('EPERM'))startup='scratch bridge socket denied (EPERM)';});
    closed=new Promise(resolve=>{server.once('error',resolve);server.once('close',resolve);});
    await until(async()=>{
      if(server.exitCode!==null||server.signalCode!==null)throw Error(startup??'scratch bridge exited before readiness');
      try{return await ownerStatus(socket);}catch{return null;}
    },12000);
    const secret=/^BRIDGE_PATH_SECRET=(.+)$/m.exec(readFileSync(join(paths.config_dir,'env'),'utf8'))?.[1];
    if(!secret)throw Error('missing scratch MCP resource');
    const url=origin+'/'+secret+'/mcp';
    const callback=new URL(DEMO_REDIRECT);
    callback.port='';
    cli('connect','allow-callback',callback.href);
    cli('connect','start','--worker',fixtureWorker);
    const pairing=await beginPairing(url,{signal,timeoutMs:15000});
    cli('connect','approve',pairing.code,'--worker',fixtureWorker,'--confirm-redirect',DEMO_REDIRECT,'--replace');
    const token=await pairing.complete();
    const ids=[`req_${randomUUID()}`,`req_${randomUUID()}`];
    emit({event:'fixture_ready',mode,home,worker:fixtureWorker,request_ids:ids,delay_ms:fixtureDelay[mode],host_proof:false});
    const read=id=>JSON.parse(cli('get',id,'--json'));
    await terminalFixture({ids,mode,emit,now:()=>performance.now(),pause:ms=>sleep(ms,undefined,{signal}),
      observe:async (id,prior)=>await until(()=>{
        let job;try{job=read(id);}catch{return null;}
        if(job.status!=='queued'||job.target_worker!==fixtureWorker||job.assignment?.inputs?.length!==0||job.execution!=='none'||
           job.assignment.execution_scope!=='read-only'||(job.follows?.request_id??null)!==prior)
          throw Error('expected only the approved repository-free synthetic queued job');
        return job;
      },300000),
      observeWaiter:async()=>await until(async()=>(await ownerStatus(socket)).owner_waiter_count===1?performance.now():null,60000),
      finish:async(id,result)=>{await workJob(url,token,id,{claimant:fixtureWorker,report:result,signal});return read(id);}});
    emit({event:'fixture_complete',mode,host_proof:false,warning:'copy native observations separately; bridge receipts alone do not prove host delivery'});
    await new Promise(resolve=>signal.aborted?resolve():signal.addEventListener('abort',resolve,{once:true}));
  }finally{
    if(server&&server.exitCode===null&&server.signalCode===null){
      server.kill('SIGTERM');const abort=new AbortController();
      try{if(await Promise.race([closed.then(()=>true),sleep(2000,false,{signal:abort.signal})])===false){server.kill('SIGKILL');await closed;}}
      finally{abort.abort();}
    }
    rmSync(root,{recursive:true,force:true});
  }
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const c=new AbortController();const stop=()=>c.abort();
  process.once('SIGINT',stop);process.once('SIGTERM',stop);
  try{await run(Number(process.argv[2]),process.argv[3],c.signal);}
  catch(e){if(!c.signal.aborted){console.error(e.message);process.exitCode=1;}}
}
