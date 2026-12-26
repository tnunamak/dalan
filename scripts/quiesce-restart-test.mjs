#!/usr/bin/env node
// Restart without waiting for leases, end to end: a worker holds a live claim; `upgrade-drain.mjs --until-quiescent` (through the real
// `dalan quiesce` CLI) closes admission and returns without waiting for that lease; the service is stopped and started again on the same
// database; the same claim_id then still works (progress and finish), and the gate is open again.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { sealServiceRestart } from '../src/service-update-runtime.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'quiesce-restart-'));
const env={...fixtureEnv(home),HOME:home,DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'0',DALAN_CATALOG_PROFILE:'protocol-v0'};
let server,output,errors,exited,port,closed;
function start() {
  output='';errors='';exited=false;port=undefined;
  server=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});
  closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
  server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
  server.stderr.on('data',b=>errors+=b);
}
async function until(predicate,label) {
  const limit=Date.now()+10000;
  while(!predicate()&&!exited&&Date.now()<limit)await new Promise(r=>setTimeout(r,20));
  assert.ok(predicate(),label+': '+errors);
}
async function stop() { if(server&&!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;} }
const admin=(route,method='GET',body)=>new Promise((resolve,reject)=>{
  const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method,headers:{'content-type':'application/json','x-owner-capability':'synthetic-owner-capability','x-operator-key':fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim()}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve(JSON.parse(b)));});
  q.on('error',reject);q.end(method==='GET'?undefined:JSON.stringify(withConsumer(route,body??{})));
});
let call=0,secret;
async function rpc(name,args={}) {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name,arguments:args}})});
  const b=await r.json();
  // Draining or sealed, the answer is a tool result, never an HTTP error that reads like a lost connection.
  assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
try {
  start();
  await until(()=>port,'isolated server did not become ready');
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const requestId='req_restart_1';
  const binding={source:'fixture-source',policy:'fixture-policy'};
  const submitted={...assignment(requestId),protocol:{profile:'job-v0',...binding,scope:'fixture-scope',destination:'owner',retain_until_ms:Date.now()+600000}};
  assert.equal((await admin('/submit','POST',{delivery:'none',execution:'worker',owner_token:'synthetic-owner-capability',command_key:'submit',assignment:submitted})).error,undefined);
  const claim=parse(await rpc('claim',{request_id:requestId,claimant:'fixture-worker',command_key:'claim',expected_revision:1}));
  assert.ok(claim.claim_id);
  const lease=(await admin('/claims')).claims.find(c=>c.request_id==='req_restart_1');
  assert.ok(lease,'the claim is live before the drain');

  assert.equal((await admin('/quiesce','POST',{on:true,phase:'draining'})).phase,'draining');
  const held={request_id:requestId,claim_id:claim.claim_id,epoch:claim.epoch};
  const renew=parse(await rpc('renew_claim',{...held,lease_ms:60000,command_key:'renew',expected_revision:claim.revision}));
  const question={...held,question_id:'fixture-question'};
  const asked=parse(await rpc('ask_question',{...question,text:'Which fixture?',command_key:'ask',expected_revision:renew.revision}));
  const answer=await admin('/answer','POST',{id:requestId,question_id:question.question_id,text:'This fixture',command_key:'answer',expected_revision:asked.revision});
  assert.equal(answer.error,undefined,JSON.stringify(answer));
  const consumed=parse(await rpc('consume_answer',{...question,command_key:'consume',expected_revision:answer.revision}));
  assert.equal(consumed.answer,'This fixture');

  // the real drain through the real CLI: must return while the lease is still live
  const sealedAt=Date.now();
  await sealServiceRestart(home);
  assert.equal((await admin('/quiesce')).on,true,'the drain leaves the gate closed for the restart');
  assert.equal((await admin('/quiesce')).live_leases,1,'the live lease was not waited on');
  assert.equal((await admin('/quiesce')).phase,'sealed','the drain leaves the snapshot barrier sealed');
  const sealedGet=await rpc('get',{request_id:'req_restart_1',claim_id:claim.claim_id});
  assert.equal(sealedGet.structuredContent?.code,'bridge_quiescing','a lease-touching read is refused until reopen');
  assert.equal(sealedGet.structuredContent.retry_after_seconds,60,'the worker is told when to repeat the call');
  assert.equal(sealedGet.structuredContent.carried_out,false);
  const opened=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:'open',method:'initialize',params:{protocolVersion:'2025-11-25'}})});
  assert.equal(opened.status,200,'a client can open its connection while the bridge is sealed');
  assert.equal((await opened.json()).result.protocolVersion,'2025-11-25');

  await stop();
  start();
  await until(()=>port,'restarted server did not become ready');
  assert.equal((await admin('/quiesce')).on,false,'a restart reopens the gate');
  const after=(await admin('/claims')).claims.find(c=>c.request_id==='req_restart_1');
  assert.ok(after,'the lease survived the restart');
  const later=Date.parse(after.lease_expires_at)-renew.leaseUntil;
  assert.ok(later>=0&&later<=Date.now()-sealedAt,`the lease ends later by the time away, never earlier: ${later} ms`);
  assert.deepEqual(parse(await rpc('renew_claim',{...held,lease_ms:60000,command_key:'renew',expected_revision:claim.revision})),renew);
  const progress=parse(await rpc('progress',{...held,note:'still mine after the restart',command_key:'progress',expected_revision:consumed.revision}));
  parse(await rpc('finish',{...held,outcome:'completed',result:JSON.stringify(binding),command_key:'finish',expected_revision:progress.revision}));
  console.log('PASS a live claim survives a quiesce restart: drain returns without waiting, same claim_id progresses and finishes, the gate reopens');
} finally {
  await stop();
  if(process.env.KEEP_TEST_FIXTURES!=='1')fs.rmSync(home,{recursive:true,force:true});
}
