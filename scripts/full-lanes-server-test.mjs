#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'full-lanes-server-'));
const env={...fixtureEnv(home),HOME:home,DALAN_CATALOG_PROFILE:'batch-claim-v1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'300000'};
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify({max_claimed_outer_assignments:8,worker_lane_capacity:8}),{mode:0o600});
const server=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});
let output='',errors='',exited=false,port;
const closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
server.stderr.on('data',b=>errors+=b);
function admin(route,body,headers={}) {
  return new Promise((resolve,reject)=>{
    const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method:'POST',headers:{'content-type':'application/json',...headers}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(b)}));});q.on('error',reject);q.end(JSON.stringify(body));
  });
}
let call=0,secret;
async function rpc(name,args={},method='tools/call') {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method,params:method==='tools/list'?{}:{name,arguments:args}})});
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const submit=id=>admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)});
  assert.equal((await submit('req_collision')).status,200);
  // Independent acquisitions see the same ready work before either claims.
  for (const reply of await Promise.all([rpc('list_pending'),rpc('list_pending')])) {
    assert.equal(parse(reply).assignments[0].request_id,'req_collision');
  }
  const winner={next:1,claimant:'fixture-winner',acquisition_id:'collision-winner-cycle'};
  const rival={next:1,claimant:'fixture-rival',acquisition_id:'collision-empty-cycle'};
  const [won]=parse(await rpc('claim',winner)).claims;
  assert.equal(won.request_id,'req_collision');
  const stale=await rpc('claim',{request_id:won.request_id,claimant:rival.claimant,acquisition_id:'collision-named-cycle'});
  assert.equal(stale.isError,true);
  assert.equal(JSON.parse(stale.content[0].text).error,'claim_busy');
  const empty=parse(await rpc('claim',rival));
  assert.deepEqual(empty.claims,[]);
  assert.ok(empty.acquisition_receipt);
  assert.equal(parse(await rpc('list_pending')).ready_queued,0);

  assert.equal((await submit('req_after_collision')).status,200);
  const retry=parse(await rpc('claim',rival));
  assert.equal(retry.retry,true);
  assert.deepEqual(retry.claims,[]);
  assert.deepEqual(retry.acquisition_receipt,empty.acquisition_receipt);
  const refreshed=parse(await rpc('list_pending'));
  assert.equal(refreshed.assignments[0].request_id,'req_after_collision');
  const [following]=parse(await rpc('claim',{...rival,acquisition_id:'collision-new-cycle'})).claims;
  assert.equal(following.request_id,'req_after_collision');
  const [replayed]=parse(await rpc('claim',winner)).claims;
  assert.equal(replayed.claim_id,won.claim_id);
  assert.equal(replayed.epoch,won.epoch);
  for (const grant of [won,following]) {
    parse(await rpc('finish',{request_id:grant.request_id,claim_id:grant.claim_id,outcome:'completed',result:'done'}));
  }
  console.log('PASS stale named claim keeps its refusal and a fresh batch acquires only after a re-list');
  // Lost batch reply: the claim commits but its reply never reaches the
  // worker, so the worker holds no grant it can use. An exact retry of the
  // same next:1 acquisition recovers that one grant; it must not acquire
  // the next ready job as a side effect.
  assert.equal((await submit('req_lost_reply')).status,200);
  assert.equal((await submit('req_lost_next')).status,200);
  assert.equal(parse(await rpc('list_pending')).assignments[0].request_id,'req_lost_reply');
  const lost={next:1,claimant:'fixture-lost-reply',acquisition_id:'lost-reply-cycle'};
  const [committed]=parse(await rpc('claim',lost)).claims; // captured only to prove identity; treated as never delivered
  assert.equal(committed.request_id,'req_lost_reply');
  const recovered=parse(await rpc('claim',lost)).claims;
  assert.equal(recovered.length,1,'exact retry returns one grant, not the next job');
  assert.equal(recovered[0].request_id,'req_lost_reply');
  assert.equal(recovered[0].claim_id,committed.claim_id);
  assert.equal(recovered[0].epoch,committed.epoch,'exact retry keeps the epoch unchanged');
  const stillReady=parse(await rpc('list_pending'));
  assert.equal(stillReady.ready_queued,1);
  assert.equal(stillReady.assignments[0].request_id,'req_lost_next','the next job is still ready after recovery');
  const [nextGrant]=parse(await rpc('claim',{next:1,claimant:'fixture-lost-reply',acquisition_id:'lost-reply-next-cycle'})).claims;
  assert.equal(nextGrant.request_id,'req_lost_next','a fresh acquisition takes the next job only after the re-list above');
  for (const grant of [recovered[0],nextGrant]) {
    parse(await rpc('finish',{request_id:grant.request_id,claim_id:grant.claim_id,outcome:'completed',result:'done'}));
  }
  console.log('PASS lost batch reply recovers the exact grant without acquiring the next job');


  for(let i=0;i<10;i++) assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment('req_full_'+i)})).status,200);
  const listed=parse(await rpc('list_pending',{free_slots:8}));
  assert.equal(listed.free_lanes,8);
  assert.equal(listed.demand_source,'worker_declared');
  const {claims:held}=parse(await rpc('claim',{next:listed.recommended_claims,claimant:'fixture',acquisition_id:'declared-first-cycle'}));
  assert.equal(held.length,8);
  const [first]=held;
  const check=(reply,free,ready)=>{
    assert.deepEqual(Object.keys(reply).slice(0,3),['next_action','free_lanes','ready_queued']);
    assert.equal(reply.free_lanes,free);
    assert.equal(reply.ready_queued,ready);
  };
  check(listed,8,10);
  assert.equal(listed.next_action,'claim with next=8 now');
  const progress=parse(await rpc('progress',{request_id:first.request_id,claim_id:first.claim_id,note:'working'}));
  check(progress,0,2);
  assert.doesNotMatch(progress.next_action,/claim with next=/);
  const saturated=parse(await rpc('list_pending'));
  check(saturated,0,2);
  const noGrant=parse(await rpc('claim',{next:1,claimant:'fixture',acquisition_id:'fresh-saturated-cycle'}));
  assert.deepEqual(noGrant.claims,[]);
  check(parse(await rpc('list_pending')),saturated.free_lanes,saturated.ready_queued);
  const finished=parse(await rpc('finish',{request_id:first.request_id,claim_id:first.claim_id,outcome:'completed',result:'done'}));
  check(finished,1,2);
  const receipt=finished.receipt_id ?? finished.report?.receipt_id;
  assert.equal(typeof receipt,'string');assert.ok(receipt);
  const observed=parse(await rpc('get',{request_id:first.request_id}));
  const assertReceipt=expected=>assert.equal(observed.report?.receipt_id,expected);
  assert.throws(()=>assertReceipt('deliberately-wrong-fixture-receipt'),{code:'ERR_ASSERTION'});
  assertReceipt(receipt);
  assert.equal(finished.free_lanes-saturated.free_lanes,1);
  const refill=parse(await rpc('list_pending',{free_slots:1}));
  assert.equal(refill.next_action,'claim with next=1 now');
  const replacement=parse(await rpc('claim',{next:refill.recommended_claims,claimant:'fixture',acquisition_id:'declared-finish-cycle'}));
  check(replacement,0,1);
  assert.equal(replacement.claims.length,1);
  // Admission state wins over free capacity: never invite a claim during maintenance.
  const second=held[1];
  parse(await rpc('finish',{request_id:second.request_id,claim_id:second.claim_id,outcome:'completed',result:'done'}));
  const op={'x-operator-key':fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim()};
  assert.equal((await admin('/pause',{reason:'fixture'},op)).status,200);
  const paused=parse(await rpc('list_pending'));
  check(paused,1,1);
  assert.doesNotMatch(paused.next_action,/claim with next=/);
  assert.match(paused.next_action,/paused/);
  assert.equal((await admin('/resume',{},op)).status,200);
  assert.equal((await admin('/quiesce',{on:true},op)).status,200);
  const quiesced=parse(await rpc('list_pending'));
  check(quiesced,1,1);
  assert.doesNotMatch(quiesced.next_action,/claim with next=/);
  console.log('PASS eight declared slots fill and refill only on worker demand');
} finally {
  if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
  fs.rmSync(home,{recursive:true,force:true});
}
