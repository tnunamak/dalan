#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { runInNewContext } from 'node:vm';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { Store } from '../src/store.mjs';
import { createPullPacing, maxBatchPull } from '../src/pull-pacing.mjs';
import { formatGetSummary, formatGetEndNote } from '../src/get-summary.mjs';

function test_H0338() {
  const opts={id:'fixture',cli:'dalan',decideWords:'accepted|not_useful'};
  for (const outcome of ['failed','blocked','refused_by_provider']) {
    const job={status:'finished',report:{outcome,summary:'Why it stopped'}};
    const line=formatGetSummary(job,opts);
    assert.match(line,/Why it stopped/);
    assert.doesNotMatch(line,/decide.*accepted/);
    assert.equal(formatGetEndNote(job,opts),null);
  }
  const done={status:'finished',report:{outcome:'completed'}};
  assert.match(formatGetSummary(done,opts),/decide fixture accepted/);
  assert.match(formatGetEndNote(done,opts),/decide fixture accepted/);
  const revised={status:'finished',report:{outcome:'failed'},revised_by:{request_id:'fixed'}};
  assert.equal(formatGetEndNote(revised,opts),'Next: dalan get fixed');
}
test_H0338();

// BEGIN capacity hint wording fixture
{
  const source=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const start=source.indexOf('function batchRoom(');
  const end=source.indexOf('// Result guidance only',start);
  assert.ok(start>=0&&end>start);
  const capacity=(free,slots,queued=4,reserved=0)=>runInNewContext(source.slice(start,end)
    +'\nbatchCapacityReply("list_pending",{},{},undefined,undefined,slots).next_action',{
    slots,maxBatchPull,batchClaimProfile:true,quiescing:false,redeliveryLimits:{laneCapacity:4},claimCapacity:4,
    store:{batchClaimRoom:()=>({free_lanes:free,ready:Array.from({length:queued},()=>({})),available:free+reserved}),paused:()=>false},
  });
  assert.match(capacity(3,0),/executor has capacity/);
  assert.equal(capacity(0,1),'Continue held work and finish one before claiming more.');
  assert.equal(capacity(4,4),'claim with next=4 now');
  assert.equal(capacity(4,4,1),'claim with next=1 now');
  assert.equal(capacity(0,1,4,1),'claim with next=1 now');
  assert.match(capacity(3,1,0),/No ready queued work/);

  let at=0;
  const signals=[];
  const pacing=createPullPacing({now:()=>at,log:signal=>signals.push(signal)});
  const worker={worker:'fixture-worker',subject:'synthetic'};
  assert.equal(pacing.free(worker,0),1);
  pacing.observe(worker,'completed');
  assert.equal(pacing.free(worker,1),1);
  pacing.observe(worker,'completed');
  assert.equal(pacing.free(worker,0),2,'a finish burst cannot train unlimited advice');
  pacing.observe(worker,'capacity_rate_limited',90000);
  assert.equal(pacing.free(worker,0),0);
  assert.equal(pacing.free({...worker,subject:'other'},0),1);
  at=90000;
  assert.equal(pacing.free(worker,0),1);
  pacing.observe(worker,'completed');
  assert.equal(pacing.free(worker,0),2);
  pacing.observe(worker,'live_idle_lease_lost');
  assert.equal(pacing.free(worker,0),1);
  assert.deepEqual(signals.map(signal=>signal.signal),['completed','capacity_rate_limited','completed','live_idle_lease_lost']);
  const waiting=['fixture-normal-one','fixture-normal-two','fixture-background'];
  const logged=[];
  const reply=runInNewContext(source.slice(start,end)
    +'\nbatchCapacityReply("list_pending",{assignments:visible},{worker:"dot",subject:"fixture"},"fixture-list",undefined,2)',{
    maxBatchPull,batchClaimProfile:true,quiescing:false,redeliveryLimits:{laneCapacity:2},claimCapacity:2,
    visible:waiting.map(request_id=>({request_id})),
    store:{batchClaimRoom:()=>({free_lanes:2,available:2,ready:waiting.map(request_id=>({request_id})),reservedId:null}),
      claimHint:()=>null,recentClaimCount:()=>0,paused:()=>false},
    logPendingReply:(_reply,_principal,callId,evidence)=>logged.push({callId,evidence}),
  });
  assert.equal(reply.ready_queued,3);
  assert.equal(reply.claimable_lanes,2);
  assert.equal(reply.recommended_claims,2);
  assert.equal(reply.dispatch_reason,'ready');
  assert.equal(reply.next_action,'claim with next=2 now');
  assert.equal(logged.length,1);
  const assertOffer=({callId,evidence})=>{
    assert.equal(callId,'fixture-list');
    assert.equal(evidence.ready_queued,3);
    assert.equal(evidence.recommended_claims,2);
    assert.deepEqual([...evidence.ready_head_ids],waiting.slice(0,2),'offer must authorize exactly the ordered listed prefix');
    assert(!evidence.ready_head_ids.includes(waiting[2]),'deferred background is never offered in this batch, not claim-denied');
  };
  assert.throws(()=>assertOffer({...logged[0],evidence:{...logged[0].evidence,ready_head_ids:[waiting[2],waiting[0]]}}),/ordered listed prefix/);
  assertOffer(logged[0]);
  console.log('PASS batch hint distinguishes temporary hint capacity from physical lanes');
}
// END capacity hint wording fixture

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'claim-hint-server-'));
const batchFixture=process.env.DALAN_BATCH_CLAIM_FIXTURE==='1';
const plainFixture=process.env.DALAN_PLAIN_CLAIM_GUIDANCE_FIXTURE==='1';
const env={...fixtureEnv(home),HOME:home,DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'0'};
if(batchFixture) env.DALAN_CATALOG_PROFILE='batch-claim-v1';
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify(plainFixture?{max_claimed_outer_assignments:8,worker_lane_capacity:8}:{max_claimed_outer_assignments:4,worker_claim_hint:{dot:batchFixture?3:1}}),{mode:0o600});
if(batchFixture) fs.writeFileSync(path.join(home,'.config/dalan/workers.json'),JSON.stringify({
  workers:{dot:{connections:[{issuer:'https://issuer.test',subject:'local-principal',client_id:'fixture'}],finish_handoff:{wait_ms:0,only_when_empty:true}}}
}),{mode:0o600});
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
async function rpc(name,args={},method='tools/call',{loseAfterCommit=false,closeConnection=false}={}) {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json',...(closeConnection?{connection:'close'}:{})},body:JSON.stringify({jsonrpc:'2.0',id:++call,method,params:method==='tools/list'?{}:{name,arguments:args}})});
  if(closeConnection) assert.equal(r.headers.get('connection'),'close','fixture request must not reuse the connection');
  if(loseAfterCommit) { assert.equal(r.status,200); await r.body.cancel(); return; }
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const ids=['req_claim_hint_1','req_claim_hint_2','req_claim_hint_3'];
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  if(batchFixture) {
    const servedGet=(await rpc('',{},'tools/list')).tools.find(t=>t.name==='get');
    assert.ok(servedGet.inputSchema.properties.claim_id,'batch-claim-v1 serves get.claim_id');
    const pendingIds=['a','b','c','d','e'].map(x=>'req_batch_'+x);
    const occupied=['req_batch_held1','req_batch_held2'];
    const skipped='req_batch_skipped',cancelled='req_batch_cancelled';
    for(const id of [...occupied,skipped,cancelled,...pendingIds]) {
      assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);
    }
    assert.equal((await admin('/cancel',{id:cancelled},{'x-owner-capability':'synthetic-owner-capability'})).status,200);
    const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{timeout:5000});
    try { db.prepare('UPDATE assignments SET skipped_at=? WHERE request_id=?').run(new Date().toISOString(),skipped); }
    finally { db.close(); }
    const catalog=await rpc(null,{},'tools/list');
    assert.match(catalog.tools.find(x=>x.name==='claim').description,/next.*free_lanes/);
    function assertBatchInstruction(reply, held, { expectsWork=true }={}) {
      assert.equal(typeof reply.next_action, 'string');
      const queuedAction=/^claim with next=(\d+) now$/.exec(reply.next_action);
      if(expectsWork) {
        assert.ok(queuedAction, reply.next_action);
        const next=Number(queuedAction[1]);
        assert.ok(next>0 && next<=Math.min(reply.claimable_lanes, reply.ready_queued, maxBatchPull), reply.next_action);
      } else {
        assert.equal(queuedAction,null,reply.next_action);
      }
      const legacyDirective=/\b(?:call claim|claim with next|claim more now|claim \S+ yourself)\b/i;
      for(const row of [reply,...(reply.claims??[])]) {
        const guidance=row.guidance??'';
        assert.doesNotMatch(guidance, legacyDirective,
          'only next_action may give an additional claim instruction: '+guidance);
      }
    }
    const one=parse(await rpc('claim',{request_id:occupied[0],claimant:'batch-worker'}));
    const two=parse(await rpc('claim',{request_id:occupied[1],claimant:'batch-worker'}));
    assert.equal(one.assignment.request_id,occupied[0]);
    assert.equal(Object.hasOwn(one,'claims'),false);
    assert.ok(two.claim_id);
    assertBatchInstruction(one,1,{expectsWork:false});
    assertBatchInstruction(two,2,{expectsWork:false});
    const listed=parse(await rpc('list_pending',{free_slots:1}));
    assertBatchInstruction(listed,2);
    assert.match(listed.guidance,/next_action/);
    const requestLog=path.join(home,'.local/state/dalan/requests.jsonl');
    const records=()=>fs.readFileSync(requestLog,'utf8').trimEnd().split('\n').map(JSON.parse);
    let previousCall;
    const decision=async()=>{
      for(let tries=0;tries<100;tries++) {
        const events=records();
        const outcome=events.findLast(row=>row.kind==='mcp_outcome'&&row.tool==='list_pending');
        if(outcome&&outcome.call_id!==previousCall) {
          previousCall=outcome.call_id;
          const listing=events.find(row=>row.kind==='list_pending_result'&&row.call_id===outcome.call_id);
          assert.ok(listing,'no eligibility record is linked to the actual list response');
          return listing;
        }
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.fail('list response outcome was not recorded');
    };
    const acceptedList=await decision();
    assert.equal(acceptedList.worker,'dot');
    assert.equal(acceptedList.free_lanes,listed.free_lanes);
    assert.equal(acceptedList.ready_queued,listed.ready_queued);
    assert.equal(acceptedList.claims_accepted,true);
    assert.equal(acceptedList.recommended_claims,1);
    assert.equal(acceptedList.dispatch_reason,'ready');
    assert.deepEqual(acceptedList.ready_head_ids,[pendingIds[0]]);
    assert(!JSON.stringify(acceptedList).includes('Synthetic fixture'),'the receipt leaked task text');
    const zero=parse(await rpc('list_pending',{free_slots:0}));
    assert.equal(zero.recommended_claims,0);
    assert.equal(zero.demand_source,'worker_declared');
    assert.equal((await decision()).recommended_claims,0);
    const four=parse(await rpc('list_pending',{free_slots:4}));
    assert.equal(four.recommended_claims,2,'broker admission still bounds worker demand');
    assert.equal((await decision()).recommended_claims,2);
    const operator=fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim();
    assert.equal((await admin('/pause',{reason:'fixture'},{'x-operator-key':operator})).status,200);
    const paused=parse(await rpc('list_pending'));
    assert.equal(paused.claims_accepted,false);
    const pausedList=await decision();
    assert.equal(pausedList.claims_accepted,false);
    assert.equal(pausedList.recommended_claims,0);
    assert.equal(pausedList.dispatch_reason,'paused');
    assert.deepEqual(pausedList.ready_head_ids,[]);
    assert.equal((await admin('/resume',{}, {'x-operator-key':operator})).status,200);
    const finished=parse(await rpc('finish',{request_id:one.request_id,claim_id:one.claim_id,outcome:'completed',result:'done'}));
    assertBatchInstruction(finished,1);
    assert.match(finished.guidance,/next_action/);
    assert.equal(Object.hasOwn(finished,'next_job'),false,'queued work should not be handed off');
    const inconsistent=await rpc('claim',{request_id:pendingIds[0],next:3,claimant:'batch-worker',acquisition_id:'bad-batch'});
    assert.equal(inconsistent.isError,true);
    assert.match(inconsistent.content[0].text,/exactly one/);
    const args={next:8,claimant:'batch-worker',acquisition_id:'fixture-batch',heartbeat_ms:10000,run_timeout_ms:40000};
    await rpc('claim',args,'tools/call',{loseAfterCommit:true,closeConnection:true});
    const batch=parse(await rpc('claim',args,'tools/call',{closeConnection:true}));
    assert.ok(batch.claims.length>0&&batch.claims.length<args.next,'fixture must grant only part of the original request');
    assert.equal(batch.retry,true,'first observed reply recovers a committed acquisition');
    assert.ok(Array.isArray(batch.sealed_outcomes),'HTTP must expose immutable slot dispositions');
    assert.equal(batch.sealed_outcomes.length,3);
    assert.deepEqual(batch.sealed_outcomes.map(({request_id,claim_id,outcome})=>({request_id,claim_id,outcome})),
      batch.claims.map(({request_id,claim_id})=>({request_id,claim_id,outcome:'granted'})));
    assert.ok(batch.sealed_outcomes.every(row=>Number.isFinite(Date.parse(row.lease_expires_at))));
    assert.deepEqual(batch.claims.map(x=>x.assignment.request_id),pendingIds.slice(0,3));
    assert.equal(new Set(batch.claims.map(x=>x.claim_id)).size,3);
    assert.equal(batch.free_lanes,0);
    assert.ok(batch.claims.every(grant=>grant.heartbeat_interval_ms===10000&&grant.lease_ms===30000&&grant.run_deadline_at));
    const changedTiming=await rpc('claim',{...args,run_timeout_ms:50000});
    assert.equal(changedTiming.isError,true);
    assert.match(changedTiming.content[0].text,/parameters changed/);
    assertBatchInstruction(batch,4,{expectsWork:false});
    const again=parse(await rpc('claim',args));
    assert.deepEqual(again.claims.map(x=>x.claim_id),batch.claims.map(x=>x.claim_id));
    assert.equal(again.retry,true,'a retry is marked as one');
    assert.deepEqual(again.sealed_outcomes,batch.sealed_outcomes);
    const zeroArgs={next:2,claimant:'batch-worker',acquisition_id:'reused-batch'};
    await rpc('claim',zeroArgs,'tools/call',{loseAfterCommit:true});
    const zeroReplay=parse(await rpc('claim',zeroArgs));
    assert.equal(zeroReplay.retry,true);
    assert.deepEqual(zeroReplay.claims,[]);
    assert.deepEqual(zeroReplay.sealed_outcomes,[]);
    const remaining=parse(await rpc('list_pending')).assignments.filter(x=>pendingIds.includes(x.request_id));
    assert.deepEqual(remaining.map(x=>x.request_id),pendingIds.slice(3));
    const freed=parse(await rpc('finish',{request_id:two.request_id,claim_id:two.claim_id,outcome:'completed',result:'done'}));
    assert.equal(Object.hasOwn(freed,'next_job'),false,'finishing the separate grant must not hand off a replacement');
    const unrelated=pendingIds[3];
    const assertLaneAndWork=async()=>{
      const supply=parse(await rpc('list_pending'));
      assert.equal(supply.free_lanes,1,'changed replay must be challenged with one physically free lane');
      assert.ok(supply.claimable_lanes>=1,'the fixture must admit fresh work');
      assert.equal(parse(await rpc('get',{request_id:unrelated})).status,'queued','unrelated work must stay queued');
      assert.ok(supply.assignments.some(row=>row.request_id===unrelated),'the exact unrelated work is visible');
    };
    await assertLaneAndWork();
    const changedCount=await rpc('claim',{...args,next:7});
    assert.equal(changedCount.isError,true);
    assert.match(changedCount.content[0].text,/parameters changed/);
    await assertLaneAndWork();
    const slotDb=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{readOnly:true});
    let sealedSlotKey;
    try {
      sealedSlotKey=slotDb.prepare('SELECT acquisition_id FROM claims WHERE claim_id=?').get(batch.claims[0].claim_id)?.acquisition_id;
    } finally { slotDb.close(); }
    assert.match(sealedSlotKey,/^batch_[0-9a-f]{64}_[0-7]$/);
    const changedNamed=await rpc('claim',{request_id:unrelated,claimant:args.claimant,acquisition_id:sealedSlotKey});
    assert.equal(changedNamed.isError,true);
    assert.match(changedNamed.content[0].text,/batch slot already sealed/);
    await assertLaneAndWork();
    const intact=parse(await rpc('claim',args,'tools/call',{closeConnection:true}));
    assert.equal(intact.retry,true);
    assert.deepEqual(intact.sealed_outcomes,batch.sealed_outcomes);
    assert.deepEqual(intact.claims.map(x=>x.claim_id),batch.claims.map(x=>x.claim_id));
    const freshArgs={request_id:unrelated,claimant:args.claimant,acquisition_id:'fixture-fresh-named'};
    const fresh=parse(await rpc('claim',freshArgs));
    assert.equal(fresh.request_id,unrelated);
    assert.ok(fresh.claim_id);
    assert.equal(fresh.free_lanes,0);
    const freshReplay=parse(await rpc('claim',freshArgs));
    assert.equal(freshReplay.claim_id,fresh.claim_id);
    assert.equal(freshReplay.free_lanes,0);
    assert.equal(parse(await rpc('get',{request_id:pendingIds[4]})).status,'queued');

    // Move the fixture's clock boundary without sleeping or changing the historical receipt.
    const expire=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{timeout:5000});
    try {
      const ended=new Date(Date.now()-1000).toISOString();
      for(const grant of batch.claims) expire.prepare('UPDATE claims SET lease_deadline_at=?,lease_deadline_monotonic_ms=NULL,lease_boot_id=NULL WHERE claim_id=?').run(ended,grant.claim_id);
    } finally { expire.close(); }
    const afterExpiry=parse(await rpc('claim',args,'tools/call',{closeConnection:true}));
    assert.equal(afterExpiry.retry,true);
    assert.deepEqual(afterExpiry.claims,[],'historical receipt is not live authority');
    assert.deepEqual(afterExpiry.sealed_outcomes,batch.sealed_outcomes);
    assert.deepEqual(afterExpiry.sealed_outcomes.map(r=>r.lease_expires_at),batch.sealed_outcomes.map(r=>r.lease_expires_at),'historical deadlines survive expiry and reconnect');
    const afterCapacity=parse(await rpc('claim',zeroArgs));
    assert.equal(afterCapacity.retry,true);
    assert.deepEqual(afterCapacity.claims,[],'zero replay must not fill newly available slots');
    assert.deepEqual(afterCapacity.sealed_outcomes,[]);
    assert.equal(parse(await rpc('get',{request_id:skipped})).status,'queued');
    assert.equal(parse(await rpc('get',{request_id:cancelled})).status,'cancelled');
    console.log('PASS batch claim: actual MCP catalogue, guidance, capacity, order, exclusions, retries and single replies');
  } else if(plainFixture) {
    assert.equal(batchFixture,false);
    const submit=async id=>assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);
    const claim=async id=>parse(await rpc('claim',{request_id:id,claimant:'fixture-worker'}));
    for(const id of ids)await submit(id);
    const first=await claim(ids[0]);
    assert.match(first.guidance,/7 of your lanes are free and 2 jobs are waiting\. Claim again now/);
    const done=parse(await rpc('finish',{request_id:first.request_id,claim_id:first.claim_id,outcome:'completed',result:'done'}));
    assert.ok(done.guidance.includes(`Claim the oldest listed assignment you can start now (${ids[1]})`));
    assert.match(done.guidance,/8 lanes are free and 2 jobs are waiting/);
    assert.equal(done.free_lanes,8);
    assert.equal(done.queued_after_finish,2);
    const extras=Array.from({length:6},(_,i)=>`req_plain_${i}`);
    for(const id of extras)await submit(id);
    let last;
    for(const id of [...ids.slice(1),...extras])last=await claim(id);
    assert.match(last.guidance,/All your lanes are busy\. Finish a job before you claim another\./);
    console.log('PASS no claim hint: concrete free, waiting, full and finish guidance');
  } else {
  for(const id of ids)assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);
  // worker_claim_hint {dot:1}: three jobs queued and several lanes free, yet the bridge suggests one claim and says so.
  const listed=parse(await rpc('list_pending'));
  assert.ok(listed.free_lanes>1,'free_lanes stays the bridge limit: '+listed.free_lanes);
  assert.match(listed.guidance,/Hold at most 1 claims at once/);
  assert.match(listed.guidance,/progress at least every 3 minutes/);
  assert.doesNotMatch(listed.guidance,/up to free_lanes/);
  assert.equal(listed.next_queued.length,1);
  assert.equal(listed.next_queued[0].request_id,ids[0]);
  // the claim itself is never refused by the hint, and its guidance changes
  const first=parse(await rpc('claim',{request_id:ids[0],claimant:'fixture-worker'}));
  assert.match(first.guidance,/at 1, finish one first/);
  assert.doesNotMatch(first.guidance,/claim more now\.$/);
  assert.equal('next_queued' in first,false,'holding the hinted number of claims: no next suggestion');
  const second=parse(await rpc('claim',{request_id:ids[1],claimant:'fixture-worker'}));
  assert.ok(second.claim_id,'the hint refuses nothing');
  await rpc('finish',{request_id:first.request_id,claim_id:first.claim_id,outcome:'completed',result:'done'});
  const done=parse(await rpc('finish',{request_id:second.request_id,claim_id:second.claim_id,outcome:'completed',result:'done'}));
  assert.equal(done.next_queued.length,1);
  assert.match(done.guidance,/Hold at most 1 claims at once/);
  assert.doesNotMatch(done.guidance,/keep claiming until free_lanes/);
  console.log('PASS claim hint: list_pending and claim tell the worker to hold the hinted number of claims; nothing is refused');
  }
} finally {
  if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
  if(process.env.KEEP_TEST_FIXTURES!=='1') fs.rmSync(home,{recursive:true,force:true});
}
if(!batchFixture&&!plainFixture) {
  const result=spawnSync(process.execPath,[new URL(import.meta.url).pathname],{env:{...process.env,DALAN_BATCH_CLAIM_FIXTURE:'1'},stdio:'inherit',timeout:30000});
  if(result.error) throw result.error;
  assert.equal(result.status,0,'opt-in MCP fixture failed');
  const plain=spawnSync(process.execPath,[new URL(import.meta.url).pathname],{env:{...process.env,DALAN_PLAIN_CLAIM_GUIDANCE_FIXTURE:'1'},stdio:'inherit',timeout:30000});
  if(plain.error) throw plain.error;
  assert.equal(plain.status,0,'no-hint MCP fixture failed');
}

if(!batchFixture&&!plainFixture) {
  // Supply the stale availability observed before an async preflight; the
  // actual Store claim below still sees the occupied lane and refuses it.
  const store=new Store(':memory:');
  try {
    const held='req_batch_capacity_holder', ready='req_batch_capacity_ready';
    for(const id of [held,ready]) store.submit(assignment(id),{mode:'none'},null,'owner');
    const subject='local-principal',worker='dot',claimant='batch-worker';
    const occupy=store.claim(held,claimant,subject,1,null,worker);
    const calls=[];
    const grant=async (id,perJob,kind)=>{
      calls.push({id,kind});
      return store.claim(id,claimant,subject,1,null,worker,perJob);
    };
    const options={next:2,available:2,worker,subject,connectionId:null,claimant,acquisitionId:'capacity-retry',leaseMs:undefined};
    const first=await store.claimBatch(options,grant);
    assert.deepEqual(first,{claims:[],retry:false,sealed_outcomes:[{slot:0,request_id:ready,outcome:'not_granted'}]});
    assert.deepEqual(calls,[{id:ready,kind:'queued'}]);
    assert.equal(store.get(ready).status,'queued');
    store.finish(held,occupy.claim_id,'completed','done','done',subject,null,worker);
    assert.deepEqual(await store.claimBatch(options,grant),{...first,retry:true});
    assert.deepEqual(calls,[{id:ready,kind:'queued'}],'a sealed refusal may not top up');
    assert.equal(store.get(ready).status,'queued');
    console.log('PASS a persisted refused slot remains refused when capacity returns');
  } finally {store.db.close();}
}

if(!batchFixture&&!plainFixture) {
  let now=Date.parse('2026-11-27T00:00:00.000Z');
  const store=new Store(':memory:',{now:()=>now,resumeIdleMs:1000});
  try {
    const id='req_hint_expired_idle', queued='req_hint_still_queued';
    store.submit({...assignment(id),valid_until:new Date(now+2000).toISOString()},{mode:'none'},null,'owner');
    store.claim(id,'fixture-worker','local-principal',4,null,'dot','expiring-hint',1000);
    store.submit(assignment(queued),{mode:'none'},null,'owner');
    now+=2000;
    assert.equal(store.laneState('local-principal','dot').queued,1,'waiting count excludes an idle claim after its requester deadline');
    assert.equal(store.listPending('dot').some(row=>row.request_id===id),false);
  } finally {store.db.close();}
}

// Exercise the request admission ordering without the independent timer sweep.
const admissionSource=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
const admissionStart=admissionSource.indexOf('async function dispatchTool(');
const admissionEnd=admissionSource.indexOf('  switch(name) {',admissionStart);
assert.ok(admissionStart>=0&&admissionEnd>admissionStart,'dispatch admission section not found');
const prepared={state:'expired but untouched'};
const runAdmission=runInNewContext(admissionSource.slice(admissionStart,admissionEnd)+'\n}\ndispatchTool',{
  t3Tools:new Set(),notifyTools:new Set(),toolNames:new Set(['list_pending']),
  store:{recordWorkerCall(){},pullQueue:{row(){return null;}},isProtocolJob(){return false;}},
  sweepExpired(){prepared.state='swept';},
  repairArguments(_name,args){return {args};},
  validate(_name,args){if(args.invalid)throw Error('invalid arguments');},
  oauth:true,scopeFor(){return 'read';},
  needScope(principal,scope){if(principal.scope!==scope)throw Error('insufficient scope');},
  disabled:new Set(),phaseTrace:{},absentId:'not-found'
});
await assert.rejects(runAdmission('list_pending',{invalid:true},{worker:'fixture',subject:'fixture',scope:'read'}),/invalid arguments/);
assert.equal(prepared.state,'expired but untouched','bad arguments must not sweep');
await assert.rejects(runAdmission('list_pending',{},{worker:'fixture',subject:'fixture',scope:'unrelated'}),/insufficient scope/);
assert.equal(prepared.state,'expired but untouched','wrong scope must not sweep');
await runAdmission('list_pending',{},{worker:'fixture',subject:'fixture',scope:'read'});
assert.equal(prepared.state,'swept','admitted requests still sweep');
