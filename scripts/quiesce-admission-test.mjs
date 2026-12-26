#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'quiesce-admission-'));
const env={...fixtureEnv(home),HOME:home,DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'0',DALAN_CATALOG_PROFILE:'batch-claim-v1'};
const barrier=path.join(home,'hold-dispatch');
const entered=path.join(home,'dispatch-entered');
const preload=path.join(home,'quiesce-preload.mjs');
// Test-only loader: hold one admitted synthetic RPC before its tool body. No
// production test switch or timer threshold is needed.
const dispatchSignature="async function dispatchTool(name,a,principal,notifyMeta,signal,batchMode=null,registryDefinition=null,handoffStartMs=null,runCap=null,exchange=null,handoffReservation=null) {";
const hook=`${dispatchSignature}
  if(name==='progress'&&a.note==='owned barrier'){
    const fs=await import('node:fs/promises');
    await fs.writeFile(${JSON.stringify(entered)},'admitted');
    const until=Date.now()+5000;
    while(!(await fs.stat(${JSON.stringify(barrier)}).catch(()=>null))){
      if(Date.now()>=until)throw new Error('fixture barrier timed out');
      await new Promise(r=>setTimeout(r,10));
    }
  }`;
fs.writeFileSync(preload,`import {registerHooks} from 'node:module';
registerHooks({load(url,context,next){
  const result=next(url,context);
  if(!url.endsWith('/src/server.mjs'))return result;
  const source=typeof result.source==='string'?result.source:Buffer.from(result.source).toString('utf8');
  const anchor=${JSON.stringify(dispatchSignature)};
  if(!source.includes(anchor))throw new Error('quiesce fixture lost its dispatch seam');
  return {...result,source:source.replace(anchor,${JSON.stringify(hook)})};
}});
`);
let server,output,errors,exited,port,closed;
function start() {
  output='';errors='';exited=false;port=undefined;
  server=spawn(process.execPath,['--import',preload,'src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});
closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
server.stderr.on('data',b=>errors+=b);
}
async function until(predicate,label) {
  const limit=Date.now()+10000;
  while(!predicate()&&!exited&&Date.now()<limit)await new Promise(r=>setTimeout(r,20));
  assert.ok(predicate(),label+': '+errors);
}
async function stop() {
  if(server&&!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
}
function admin(route,body,headers={},method='POST') {
  return new Promise((resolve,reject)=>{
    const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method,headers:{'content-type':'application/json',...headers}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(b)}));});q.on('error',reject);q.end(method==='GET'?undefined:JSON.stringify(withConsumer(route,body)));
  });
}
let call=0,secret;
async function rpc(name,args={}) {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name,arguments:args}})});
  const b=await r.json();
  // Draining or sealed, the answer is a tool result, never an HTTP error that reads like a lost connection.
  assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const ids=['req_quiesce_1','req_quiesce_2'];
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
// Contract (build step 1 of a faster deploy restart): POST /quiesce {on:true} on the admin socket makes the MCP front door refuse
// effectful tool calls with a retryable "paused for a restart" error, without touching leases; read-only calls still answer.
// GET /quiesce reports {on, admitted_in_flight, delivery_in_flight, host_checks_unverified, live_leases}. {on:false} reopens it.
try {
  start();
  await until(()=>port,'isolated server did not become ready');
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const op={'x-operator-key':fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim()};
  for(const id of ids)assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);
  const claim=parse(await rpc('claim',{request_id:ids[0],claimant:'fixture-worker'}));
  assert.ok(claim.claim_id);
  const idle=await admin('/quiesce',undefined,op,'GET');
  assert.equal(idle.status,200,JSON.stringify(idle.body));
  assert.deepEqual(Object.keys(idle.body).sort(),['admitted_in_flight','delivery_in_flight','host_checks_unverified','live_leases','on','phase']);
  assert.equal(idle.body.on,false);assert.equal(idle.body.admitted_in_flight,0);assert.equal(idle.body.live_leases,1);
  const before=await admin('/claims',undefined,op,'GET');
  // on: an effectful call is refused with a retryable message; the lease row is unchanged
  assert.equal((await admin('/quiesce',{on:true},op)).status,200);
  const refused=await rpc('progress',{request_id:ids[0],claim_id:claim.claim_id,note:'still working'});
  assert.equal(refused.isError,true,'progress must be refused while quiesced');
  assert.match(refused.content[0].text,/paused for a restart/);assert.match(refused.content[0].text,/retry/i);
  const refusedFinish=await rpc('finish',{request_id:ids[0],claim_id:claim.claim_id,outcome:'completed',result:'must not commit'});
  assert.equal(refusedFinish.isError,true,'finish must be refused while quiesced');
  assert.match(refusedFinish.content[0].text,/paused for a restart.*retry/i);
  const during=await admin('/quiesce',undefined,op,'GET');
  assert.equal(during.body.on,true);assert.equal(during.body.admitted_in_flight,0);assert.equal(during.body.live_leases,1);
  assert.deepEqual((await admin('/claims',undefined,op,'GET')).body,before.body,'quiesce must not change any lease');
  // read-only calls still answer
  assert.equal(parse(await rpc('list_pending')).free_lanes>=0,true);
  assert.ok(parse(await rpc('get',{request_id:ids[0]})));
  // a new claim is refused too
  const refusedClaim=await rpc('claim',{request_id:ids[1],claimant:'fixture-worker'});
  assert.equal(refusedClaim.isError,true);
  assert.match(refusedClaim.content[0].text,/paused for a restart/,'a new claim must be refused by quiesce, not by lane capacity');
  // off: the same progress call now goes through, and a claim works
  assert.equal((await admin('/quiesce',{on:false},op)).status,200);
  parse(await rpc('progress',{request_id:ids[0],claim_id:claim.claim_id,note:'resumed'}));
  // the fixture worker's one lane is still held by ids[0], so a claim now fails on capacity: proof the quiesce gate is off
  const afterOff=await rpc('claim',{request_id:ids[1],claimant:'fixture-worker'});
  assert.equal(afterOff.isError,true);assert.doesNotMatch(afterOff.content[0].text,/paused for a restart/);
  const drain=await admin('/quiesce',{on:true,phase:'draining'},op);
  assert.equal(drain.body.phase,'draining');
  assert.equal(parse(await rpc('list_pending')).claims_accepted,false);
  const blockedSubmit=await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment('req_quiesce_3')});
  assert.equal(blockedSubmit.status,503);
  assert.equal(blockedSubmit.body.code,'bridge_quiescing');
  const committedOffer={delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(ids[1])};
  const replay=await admin('/submit',committedOffer);
  assert.equal(replay.status,200);
  assert.equal(replay.body.duplicate,true);
  assert.equal(replay.body.request_id,ids[1]);
  const wrongOwner=await admin('/submit',{...committedOffer,owner_token:'other-owner'});
  assert.equal(wrongOwner.status,503);
  assert.equal(wrongOwner.body.code,'bridge_quiescing');
  const duringClaim=await rpc('claim',{request_id:ids[1],claimant:'fixture-worker'});
  assert.equal(duringClaim.isError,true);
  assert.match(duringClaim.content[0].text,/paused for a restart/);

  // Through the wrapper only Dalan's own question tools stay open. An owner can add a tool with the name of a tool that does.
  const wrapped=tool=>rpc('call_tool_write',{tool,arguments:{},schema_hash:'0'.repeat(64),idempotency_key:`fixture-${tool}`});
  assert.doesNotMatch((await wrapped('ask_question')).content[0].text,/paused for a restart/);
  for(const tool of ['release','finish','not_there'])assert.match((await wrapped(tool)).content[0].text,/paused for a restart/,tool);
  assert.equal((await admin('/tools/remove',{name:'consume_answer'},op)).status,200);
  const added=await admin('/tools/add',{spec:{name:'consume_answer',description:'An owner tool',class:'write',
    inputSchema:{type:'object',properties:{kind:{type:'string',enum:['question','blocker']},text:{type:'string',maxLength:2000}},required:['kind','text']},handler:{kind:'t3_post',thread_id:'thread-fixture'}}},op);
  assert.equal(added.status,200,JSON.stringify(added.body));
  assert.match((await wrapped('consume_answer')).content[0].text,/paused for a restart/,'the name alone opens nothing');

  const held=rpc('progress',{request_id:ids[0],claim_id:claim.claim_id,note:'owned barrier'});
  void held.catch(()=>{});
  await until(()=>fs.existsSync(entered),'call did not reach admitted barrier');
  const toggled=await admin('/quiesce',{on:true,phase:'sealed'},op);
  assert.equal(toggled.status,200);
  assert.equal(toggled.body.admitted_in_flight,1);
  assert.equal(toggled.body.phase,'sealing');
  // While sealing, a late call is answered at the front door, before anything is looked up or stored.
  const lateRaw=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name:'get',arguments:{request_id:ids[0],claim_id:claim.claim_id}}})});
  const lateBody=await lateRaw.json();
  assert.equal(lateRaw.status,200,JSON.stringify(lateBody));
  assert.equal(lateBody.result.structuredContent.code,'bridge_quiescing');
  fs.writeFileSync(barrier,'release');
  parse(await held);
  const sealed=await admin('/quiesce',undefined,op,'GET');
  assert.equal(sealed.body.admitted_in_flight,0);
  assert.equal(sealed.body.phase,'sealed');
  const sealedReplay=await admin('/submit',committedOffer);
  assert.equal(sealedReplay.status,503);
  assert.equal(sealedReplay.body.code,'bridge_quiescing');
  const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{readOnly:true});
  try {
    const snapshot=()=>['claims','progress','reports','worker_calls'].map(table=>db.prepare(`SELECT * FROM ${table}`).all());
    const stable=snapshot();
    assert.equal((await rpc('get',{request_id:ids[0],claim_id:claim.claim_id})).structuredContent.code,'bridge_quiescing');
    assert.equal((await rpc('finish',{request_id:ids[0],claim_id:claim.claim_id,outcome:'completed',result:'late'})).structuredContent.code,'bridge_quiescing');
    assert.deepEqual(snapshot(),stable,'sealed requests cannot touch leases, progress, reports or activity');
  } finally { db.close(); }
  await stop();
  start();
  await until(()=>port,'isolated restarted server did not become ready');
  const restarted=await admin('/quiesce',undefined,op,'GET');
  assert.equal(restarted.status,200);
  assert.equal(restarted.body.on,false);
  assert.equal((await admin('/quiesce',{on:true,phase:'draining'},op)).body.phase,'draining');
  const accepted=parse(await rpc('finish',{request_id:ids[0],claim_id:claim.claim_id,outcome:'completed',result:'Finished during drain'}));
  assert.ok(accepted.receipt_id);
  assert.equal(accepted.next_job,undefined,'a held finish does not acquire more work during drain');
  assert.equal((await admin('/quiesce',{on:true,phase:'sealed'},op)).body.phase,'sealed');
  await stop();
  start();
  await until(()=>port,'isolated restarted server did not become ready');
  const recovered=parse(await rpc('finish',{request_id:ids[0],claim_id:claim.claim_id,outcome:'completed',result:'Finished during drain'}));
  assert.equal(recovered.receipt_id,accepted.receipt_id);
  console.log('PASS quiesce refuses effectful calls, preserves leases and reads, drains admitted work, reopens and resets on restart');
} finally {
  fs.writeFileSync(barrier,'release');
  await stop();
  if(process.env.KEEP_TEST_FIXTURES!=='1') fs.rmSync(home,{recursive:true,force:true});
}
