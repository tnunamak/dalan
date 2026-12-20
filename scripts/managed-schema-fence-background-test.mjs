import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { acquireUpdateLock } from '../src/service-update-lock.mjs';
import { writeManagedSchemaHoldUnderLock } from '../src/managed-schema-fence.mjs';
import { Store } from '../src/store.mjs';

const repo=path.resolve(import.meta.dirname,'..');
const prelude=`
import { DatabaseSync } from 'node:sqlite';
const inspected=new Set(), execute=DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec=function(sql){
  const result=execute.call(this,sql);
  if(typeof sql==='string'&&sql.startsWith('PRAGMA query_only='))inspected.add(this);
  return result;
};
const SetInterval=globalThis.setInterval, SetTimeout=globalThis.setTimeout, callbacks=new Map();
globalThis.setTimeout=(fn,ms,...args)=>{
  if(String(fn).includes('waiters.get(requestId)!==waiter'))queueMicrotask(()=>process.send({event:'owner-waiter-attached'}));
  return SetTimeout(fn,ms,...args);
};
globalThis.setInterval=(fn,ms,...args)=>{
  const name=String(fn).includes('settleOverdueVerifications(')?'verification':String(fn).includes('sweepResumeFetch(')?'resume':null;
  if(!name)return SetInterval(fn,ms,...args);
  callbacks.set(name,{fn,ms,args});
  return {unref(){return this;}};
};
let elapsed=0;
process.on('message',({advance,id,inspect})=>{
  if(inspect){process.send({id,modes:[...inspected].map(db=>db.prepare('PRAGMA query_only').get().query_only)});return;}
  for(const [name,{fn,ms,args}] of callbacks)
    for(let next=(Math.floor(elapsed/ms)+1)*ms;next<=elapsed+advance;next+=ms)fn(...args);
  elapsed+=advance;
  process.send({id,elapsed,timers:Object.fromEntries([...callbacks].map(([key,{ms}])=>[key,ms]))});
});
`;
function messageWhere(child, predicate, label){
  const deadline=AbortSignal.timeout(15000);
  return new Promise((resolve,reject)=>{
    const cleanup=()=>{child.off('message',onMessage);child.off('exit',onExit);deadline.removeEventListener('abort',onAbort);};
    const onMessage=value=>{if(predicate(value)){cleanup();resolve(value);}};
    const onExit=()=>{cleanup();reject(new Error('service exited before '+label));};
    const onAbort=()=>{cleanup();reject(new Error('service never reported '+label));};
    child.on('message',onMessage);child.on('exit',onExit);deadline.addEventListener('abort',onAbort,{once:true});
  });
}
function serviceReady(server){
  const deadline=AbortSignal.timeout(15000);
  return new Promise((resolve,reject)=>{
    const exit=()=>{clean();reject(new Error('service exited before bind: '+server.stderr));};
    const abort=()=>{clean();reject(new Error('service did not report readiness: '+server.stderr));};
    const clean=()=>{server.child.stdout.off('data',data);server.child.off('exit',exit);deadline.removeEventListener('abort',abort);};
    const data=()=>{const port=/MCP listening on [^:]+:(\d+)/u.exec(server.stdout)?.[1];if(port){clean();resolve(port);}};
    server.child.stdout.on('data',data);server.child.once('exit',exit);deadline.addEventListener('abort',abort,{once:true});
    data();
  });
}

test('real server preserves unheld quiesce behavior and refuses held reopen, sweeps and delivery', {timeout:40000}, async t=>{
  const home=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'dalan-background-hold-'));
  const data=path.join(home,'.local/share/dot-bridge'), config=path.join(home,'.config/dot-bridge');
  const route='a'.repeat(64); // Synthetic loopback fixture only.
  const env={PATH:process.env.PATH,HOME:home,DALAN_HOME:home,NODE_ENV:'test',DALAN_LEGACY_PROFILE:'1',
    DALAN_AUTH_MODE:'builtin',DALAN_BIND_HOST:'127.0.0.1',DALAN_PORT:'0',DALAN_LOOPBACK_PROBE_MS:'0'};
  fs.mkdirSync(config,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'env'),'BRIDGE_PATH_SECRET='+route+'\n',{mode:0o600});
  const fixture=path.join(home,'intervals.mjs');
  fs.writeFileSync(fixture,prelude,{mode:0o600});
  const children=[];
  function start(args,input,ipc=false){
    const child=spawn(process.execPath,args,{cwd:repo,env,stdio:[input===undefined?'ignore':'pipe','pipe','pipe',...(ipc?['ipc']:[])]});
    const entry={child,stdout:'',stderr:'',outcome:null};
    child.stdout.on('data',b=>entry.stdout+=b);
    child.stderr.on('data',b=>entry.stderr+=b);
    entry.done=new Promise((resolve,reject)=>{
      child.once('close',(code,signal)=>{entry.outcome={code,signal};resolve(entry);});
      child.once('error',reject);
    });
    entry.done.catch(()=>{});
    children.push(entry);
    if(input!==undefined)child.stdin.end(input);
    return entry;
  }
  let db;
  t.after(async()=>{
    db?.close();
    for(const {child} of children)if(child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');
    await Promise.allSettled(children.map(x=>x.done));
    fs.rmSync(home,{recursive:true,force:true});
  });
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({workers:{dot:{}}}),{mode:0o600});
  const init=await start(['bin/dalan.mjs','as-init','--public-url','https://fixture.invalid']).done;
  assert.equal(init.outcome.code,0,init.stderr);
  const server=start(['--import',fixture,'src/server.mjs'],undefined,true);
  assert.ok(await serviceReady(server));
  db=new DatabaseSync(path.join(data,'bridge.db'));
  db.exec('PRAGMA busy_timeout=3000');
  const sock=adminSocketPath(data);
  function waiterCount(){
    return new Promise(resolve=>{
      const req=http.get({socketPath:sock,path:'/status'},res=>{
        let body='';res.on('data',b=>body+=b);res.on('end',()=>{
          try{resolve(JSON.parse(body).owner_waiter_count);}catch{resolve(0);}
        });
      });
      req.on('error',()=>resolve(0));
    });
  }
  const operator=fs.readFileSync(path.join(config,'operator.key'),'utf8').trim();
  function quiesce(body){
    return new Promise((resolve,reject)=>{
      const bytes=JSON.stringify(body);
      const req=http.request({socketPath:sock,path:'/quiesce',method:'POST',
        headers:{'content-type':'application/json','content-length':Buffer.byteLength(bytes),'x-operator-key':operator}},
        res=>{let text='';res.on('data',b=>text+=b);res.on('end',()=>{
          try{resolve({status:res.statusCode,body:JSON.parse(text)});}catch(e){reject(e);}
        });});
      req.on('error',reject);req.end(bytes);
    });
  }
  const modes=async()=>{
    const id=randomUUID();
    const reply=messageWhere(server.child,value=>value?.id===id,'both write connections');
    server.child.send({id,inspect:true});
    return (await reply).modes;
  };
  const ordinarySeal=await quiesce({on:true,phase:'sealed'});
  assert.equal(ordinarySeal.status,200);
  assert.equal(ordinarySeal.body.phase,'sealed');
  assert.deepEqual(await modes(),[1,1]);
  const ordinaryOff=await quiesce({on:false});
  assert.equal(ordinaryOff.status,200);
  assert.equal(ordinaryOff.body.phase,'open');
  assert.deepEqual(await modes(),[0,0]);

  async function seed(tag){
    const request_id='req_schema_gate_'+tag, effect='effect_'+tag;
    const job={schema_version:1,request_id,brief:'synthetic schema hold fixture',inputs:[],expected_output:'a result',execution_scope:'read-only'};
    const submit=await start(['bin/dalan.mjs','submit','--consumer','owner-digest','--stdin','--json'],JSON.stringify(job)).done;
    assert.equal(submit.outcome.code,0,submit.stderr);
    // Write test data only into the disposable Store. No worker auth shortcut is
    // installed in the real server; the owner submit and waiter use its real local CLI.
    const seedStore=new Store(path.join(data,'bridge.db'),{existingDatabaseOnly:true});
    let report;
    try{
      const {claim_id}=seedStore.claim(request_id,'fixture-worker','local-principal',6);
      assert.ok(claim_id);
      report=seedStore.finish(request_id,claim_id,'completed','synthetic summary','synthetic evidence','local-principal');
      assert.ok(report.receipt_id);
    } finally {seedStore.db.close();}
    const old='2000-01-01T00:00:00.000Z';
    db.prepare(`INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,json_object('verification',json_object('state','checking')))
      ON CONFLICT(report_id) DO UPDATE SET fields=json_set(fields,'$.verification.state','checking')`).run(report.receipt_id,request_id);
    db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,created_at,updated_at)
      VALUES(?,?,'verification','open',?,?,?)`).run(report.receipt_id,request_id,'verification_'+tag,old,old);
    db.prepare('INSERT INTO w2_resume_fetch_watch(effect_key,request_id,installation_id,started_ms,deadline_ms) VALUES(?,?,?,?,?)')
      .run(effect,request_id,'fixture-unpaired-installation',1,2);
    const attached=messageWhere(server.child,value=>value?.event==='owner-waiter-attached','owner waiter '+tag);
    const wait=start(['bin/dalan.mjs','wait',request_id,'--timeout','20','--json']);
    await attached;
    assert.equal(await waiterCount(),1,'owner waiter registered');
    return {request_id,effect,wait};
  }
  const state=item=>({
    obligation:db.prepare("SELECT state,updated_at,receipt FROM delegated_result_obligations WHERE request_id=? AND kind='verification'").get(item.request_id),
    watch:db.prepare('SELECT fetched_ms,missed_ms FROM w2_resume_fetch_watch WHERE effect_key=?').get(item.effect),
  });
  async function tick(){
    const id=randomUUID();
    const ack=messageWhere(server.child,value=>value?.id===id,'clock tick');
    server.child.send({advance:60000,id});
    const reply=await ack;
    assert.equal(reply.id,id);
    assert.deepEqual(reply.timers,{verification:5000,resume:60000});
  }
  const open=await seed('open');
  assert.equal(state(open).obligation.state,'open');
  assert.equal(state(open).watch.missed_ms,null);
  await tick();
  const delivered=await open.wait.done;
  assert.equal(delivered.outcome.code,0,delivered.stderr);
  assert.equal(JSON.parse(delivered.stdout).report_result,'synthetic evidence');
  assert.equal(state(open).obligation.state,'unresolved');
  assert.ok(state(open).watch.missed_ms>2);

  const held=await seed('held');
  const initial=state(held);
  const sealed=await quiesce({on:true,phase:'sealed'});
  assert.equal(sealed.status,200);
  assert.equal(sealed.body.phase,'sealed');
  assert.deepEqual(await modes(),[1,1]);
  const lock=acquireUpdateLock(home);
  try {
    writeManagedSchemaHoldUnderLock(home,{V:1,id:'c'.repeat(32),phase:'freeze-requested',sequence:1,
      oldGeneration:'1'.repeat(64),candidate:'2'.repeat(64)},lock);
  } finally { lock(); }
  const cookie=db.prepare('PRAGMA data_version').get().data_version;
  const refused=await quiesce({on:false});
  assert.equal(refused.status,503);
  assert.equal(refused.body.code,'update_in_progress');
  assert.deepEqual(await modes(),[1,1],'both real write connections stay query-only');
  assert.equal(db.prepare('PRAGMA data_version').get().data_version,cookie,'held unquiesce does not write');
  await tick();
  assert.deepEqual(state(held),initial,'neither sweep may change its durable row while held');
  assert.equal(db.prepare('PRAGMA data_version').get().data_version,cookie,'no concurrent Store write after hold');
  assert.ok(!held.wait.stdout.includes('synthetic evidence'),'no terminal report delivered to the waiter');
});
