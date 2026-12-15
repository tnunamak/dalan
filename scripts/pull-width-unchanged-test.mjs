#!/usr/bin/env node
// A-26 (v3 P2 "Explicit commitments"): pacing requires independent attributable samples and an improvement on the
// preregistered workload. The shipped server therefore never changes a worker's pull width at runtime. This test pins
// that behaviourally (src/server.mjs currently ignores capacity_feedback, which is schema only, so this is a regression
// guard; capacity_feedback, retry-after and repeated outcomes leave the advice identical) and structurally
// Not covered: claim-silence expiry (limits.json worker_claim_silence_ms, minimum 300000 ms) and idle-worker silence have no
// test clock or short-window hook (CONFORMANCE_CLOCK_FILE only swaps the clock source), so they are not exercised here.
// (no non-test module under src/ or bin/ outside pull-pacing.mjs references createPullPacing).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const WIRED='runtime pacing adaptation is wired; v3 P2 requires a refusal path without independent attributable samples and a preregistered improvement (A-26)';

// Structural half. This is a tripwire, and the behavioural half below is the real guard: it catches wiring the scan
// cannot see. The scan reads every non-test .mjs under src/ and bin/ (so static imports, literal dynamic import() calls,
// re-exports and plain calls are all covered, whatever way the module is loaded) and fails if any file other than
// src/pull-pacing.mjs mentions the stateful adapter createPullPacing, which learns width from samples.
function sourceFiles(dir) {
  const out=[];
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
    const file=path.join(dir,entry.name);
    if(entry.isDirectory()) { if(!/^(tests?|__tests__|test-support)$/.test(entry.name)) out.push(...sourceFiles(file)); }
    else if(entry.name.endsWith('.mjs')&&!entry.name.endsWith('.test.mjs')) out.push(file);
  }
  return out;
}
const pacingModule=path.join(repo,'src/pull-pacing.mjs');
const pacingMentions=files=>files.filter(file=>file!==pacingModule&&/createPullPacing/.test(fs.readFileSync(file,'utf8'))).map(file=>path.relative(repo,file));
{
  const files=[...sourceFiles(path.join(repo,'src')),...sourceFiles(path.join(repo,'bin'))];
  for(const needed of ['bin/dalan.mjs','src/server.mjs','src/pull-pacing.mjs']) assert.ok(files.includes(path.join(repo,needed)),'scan covers '+needed);
  assert.ok(/createPullPacing/.test(fs.readFileSync(pacingModule,'utf8')),'the scan can see the adapter name where it is defined');
  assert.deepEqual(pacingMentions(files),[],WIRED);
  console.log('PASS no non-test module under src/ or bin/ other than pull-pacing.mjs references createPullPacing');
}

// Behavioural half: a real server on an isolated temp bridge.
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'pull-width-unchanged-'));
const env={...fixtureEnv(home),HOME:home,DALAN_CATALOG_PROFILE:'batch-claim-v1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'300000'};
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify({max_claimed_outer_assignments:8,worker_lane_capacity:8}),{mode:0o600});
const server=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});
let output='',errors='',exited=false,port,secret,call=0;
const CALL_TIMEOUT_MS=15000;
const closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
server.stderr.on('data',b=>errors+=b);
function admin(route,body,headers={}) {
  return new Promise((resolve,reject)=>{
    const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method:'POST',timeout:CALL_TIMEOUT_MS,headers:{'content-type':'application/json',...headers}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(b)}));});q.on('timeout',()=>q.destroy(new Error('admin call timed out: '+route)));q.on('error',reject);q.end(JSON.stringify(withConsumer(route,body)));
  });
}
async function rpc(name,args={}) {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',signal:AbortSignal.timeout(CALL_TIMEOUT_MS),headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name,arguments:args}})});
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
const submit=id=>admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)});
// Everything a pull reply says about how much to take or whether to wait. Counters of ready work are held constant by the
// driver, so any difference is the server changing its advice.
const advice=reply=>{
  const {evidence,...rest}=reply;
  return {
    width:{claim_offer:reply.claim_offer,next_action:reply.next_action,recommended_claims:reply.recommended_claims,demand_source:reply.demand_source,free_lanes:reply.free_lanes,ready_queued:reply.ready_queued,evidence},
    holds:Object.fromEntries(Object.entries(rest).filter(([key])=>/hold|retry|backoff|wait|pause|defer|until|delay/i.test(key))),
  };
};
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const op={'x-operator-key':fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim()};
  assert.equal((await admin('/pool',{op:'set_width',pool:'dot',width:8,evidence:'fixture: eight jobs start from one poll',generation:0},op)).status,200);
  for(let i=0;i<8;i++) assert.equal((await submit('req_width_base_'+i)).status,200);
  // Two pulls shapes: demand declared by the worker, and absent demand (where the server's own advice applies).
  const pulls=async()=>({undeclared:advice(parse(await rpc('list_pending'))),declared:advice(parse(await rpc('list_pending',{free_slots:4})))});
  const baseline=await pulls();
  assert.ok(baseline.undeclared.width.recommended_claims>=1,'baseline offers work: '+JSON.stringify(baseline));
  assert.equal(baseline.declared.width.recommended_claims,4);
  assert.deepEqual(baseline.undeclared.holds,{},'baseline carries no hold');
  assert.deepEqual(baseline.declared.holds,{},'baseline carries no hold');
  console.log('baseline',JSON.stringify(baseline));

  // Each cycle takes one job and returns it with the capacity signal, then adds one so ready work is unchanged. A worker
  // also sizes its pull from the claim and finish replies, so those are compared with a signal-free first cycle.
  let n=0;
  const cycle=async(capacity,retry_after_ms,tag)=>{
    const claimReply=parse(await rpc('claim',{next:1,claimant:'fixture-width',acquisition_id:'width-cycle-'+tag}));
    const grant=claimReply.claims[0];
    assert.ok(grant,'cycle '+tag+' claimed a job');
    const finishReply=parse(await rpc('finish',{request_id:grant.request_id,claim_id:grant.claim_id,outcome:'completed',result:'done',...(capacity?{capacity_feedback:capacity}:{}),...(retry_after_ms===undefined?{}:{retry_after_ms})}));
    assert.equal((await submit('req_width_refill_'+tag)).status,200);
    return {claim:advice(claimReply),finish:advice(finishReply)};
  };
  const replyBaseline=await cycle(undefined,undefined,'base');
  console.log('reply baseline',JSON.stringify(replyBaseline));
  const signals=[['capacity_rate_limited',30000],['capacity_rate_limited',900000],['capacity_rate_limited',0],['capacity_rate_limited',60000],
    ['capacity_unavailable'],['capacity_rate_limited',120000],['capacity_unavailable'],['capacity_rate_limited',300000]];
  for(const [capacity_feedback,retry_after_ms] of signals) {
    const label=`${capacity_feedback}${retry_after_ms===undefined?'':' retry_after_ms='+retry_after_ms} (cycle ${n})`;
    const replies=await cycle(capacity_feedback,retry_after_ms,String(n));
    assert.deepEqual(replies.claim,replyBaseline.claim,`claim reply advice changed after ${label}; ${WIRED}`);
    assert.deepEqual(replies.finish,replyBaseline.finish,`finish reply advice changed after ${label}; ${WIRED}`);
    assert.deepEqual(await pulls(),baseline,`pull advice changed after ${label}; ${WIRED}`);
    n++;
  }
  // A rate-limit signal without a completed outcome is also inert.
  const grant=parse(await rpc('claim',{next:1,claimant:'fixture-width',acquisition_id:'width-cycle-failed'})).claims[0];
  parse(await rpc('finish',{request_id:grant.request_id,claim_id:grant.claim_id,outcome:'failed',result:'rate limited',capacity_feedback:'capacity_rate_limited',retry_after_ms:900000}));
  assert.equal((await submit('req_width_refill_failed')).status,200);
  assert.deepEqual(await pulls(),baseline,`pull advice changed after a failed finish with capacity_rate_limited; ${WIRED}`);
  // Expired claims. A worker takes a job with the shortest lease the API allows (1 ms) and never reports. The maintenance
  // tick (every 500 ms) expires the claim and requeues the job; the cycle waits for that, not for a fixed time. Pull
  // advice after each expiry must equal the baseline, as must the reply to the claim that is going to expire.
  const queuedCount=async()=>parse(await rpc('list_pending')).ready_queued;
  for(let k=0;k<3;k++) {
    const claimReply=parse(await rpc('claim',{next:1,claimant:'fixture-width',acquisition_id:'width-expiry-'+k,lease_ms:1}));
    // The 1 ms grant is already past its deadline when the reply is built, so the receipt, not claims[], proves the grant.
    const slot=claimReply.acquisition_receipt?.slots?.[0];
    assert.equal(slot?.status,'granted','expiry cycle '+k+' was granted a job: '+JSON.stringify(claimReply));
    assert.deepEqual(advice(claimReply),replyBaseline.claim,`claim reply advice changed on a 1 ms lease (expiry cycle ${k}); ${WIRED}`);
    const until=Date.now()+10000;
    let queued=await queuedCount();
    while(queued<baseline.undeclared.width.ready_queued&&Date.now()<until){await new Promise(r=>setTimeout(r,100));queued=await queuedCount();}
    assert.equal(queued,baseline.undeclared.width.ready_queued,`the bridge did not expire and requeue the 1 ms claim in expiry cycle ${k}`);
    assert.deepEqual(await pulls(),baseline,`pull advice changed after claim expiry (expiry cycle ${k}); ${WIRED}`);
  }
  console.log(`PASS ${n+1} capacity signals and 3 expired claims leave pull width, batch size and holds identical to the baseline`);
} finally {
  if(!exited){
    try{process.kill(-server.pid,'SIGTERM');}catch{}
    const grace=setTimeout(()=>{try{process.kill(-server.pid,'SIGKILL');}catch{}},5000);
    await closed;clearTimeout(grace);
  }
  if(process.env.KEEP_TEST_FIXTURES!=='1') fs.rmSync(home,{recursive:true,force:true});
}
