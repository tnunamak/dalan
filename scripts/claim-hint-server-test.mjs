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
import { workerProbePlan } from './worker-probe-canary.mjs';
import { describePullOffer, maxBatchPull } from '../src/pull-pacing.mjs';
import { nothingReady } from '../src/worker-instructions.mjs';
import { formatGetSummary, formatGetEndNote } from '../src/get-summary.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
process.env.DALAN_W1_LIVE = '1'; // asserts W1 order or caps (the W1 go-live switch, src/w1-chooser.mjs w1Live)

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
  assert.match(formatGetSummary(done,opts),/decide fixture WORD /);
  assert.match(formatGetEndNote(done,opts),/decide fixture WORD  # /);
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
  const capacity=(free,slots,queued=4,reserved=0,{name='list_pending',reply={},held=0}={})=>runInNewContext(source.slice(start,end)
    +'\nbatchCapacityReply(name,reply,{},undefined,undefined,slots).next_action',{
    name,reply,nothingReady,compactPickupEntry:row=>row,
    slots,hintGeneration:()=>'fixture-generation',describePullOffer,ownerBoundOffer:()=>false,maxBatchPull,batchClaimProfile:true,quiescing:()=>false,redeliveryLimits:{laneCapacity:4},claimCapacity:4,
    recordStarvation:step=>step(),workerStarvation:{observe(){},forget(){}},
    store:{batchClaimRoom:()=>({free_lanes:free,ready:Array.from({length:queued},()=>({})),ready_queued:queued,available:free+reserved}),paused:()=>false,reservationWidth:()=>width,routeReservation:()=>({width,source:'record'}),routeReservationView:ticket=>ticket,
      liveWorkerClaimRows:()=>Array.from({length:held},()=>({}))},
  });
  let width=8; // a qualified route; the unqualified width-1 advice is checked below
  assert.match(capacity(3,0),/declared zero free slots/);
  assert.equal(capacity(0,1),'Continue held work and finish one before claiming more.');
  assert.equal(capacity(4,4),'claim with next=4 now');
  assert.equal(capacity(4,undefined),'claim with next=4 now','absent demand stays advisory without inferred pacing');
  assert.equal(capacity(4,4,1),'claim with next=1 now');
  assert.equal(capacity(0,1,4,1),'claim with next=1 now');
  // Nothing is ready: the words follow what the worker still has. Only the answer to list_pending says that a run may end.
  assert.equal(capacity(3,1,0),'No new job is ready and you hold none. You can end this run; the next wake or planned run looks again.');
  assert.equal(capacity(3,1,0,0,{held:2}),'No new job is ready right now. Go on with the work you hold. You can still take more: ask again when a job of yours ends, or in about 1 minute.');
  for(const reply of [{assignments:[{kind:'message'}]},{attention:[{}]},{policy_work:{items:[{}]}}]) {
    assert.equal(capacity(3,1,0,0,{reply}),'No new job is ready right now. Handle what else is in this answer. After that you can end this run; the next wake or planned run looks again.');
    const both=capacity(3,1,0,0,{reply,held:1}); assert.match(both,/Go on with the work you hold\. Handle what else/); assert.doesNotMatch(both,/end this run/);
  }
  for(const name of ['progress','finish']) assert.doesNotMatch(capacity(3,1,0,0,{name,held:1}),/end this run|1 minute/);
  width=1; // W1-03: an unqualified route's poll reserves one seat, so the advice asks for one
  assert.equal(capacity(4,4),'claim with next=1 now');
  width=8;

  const waiting=['fixture-normal-one','fixture-normal-two','fixture-background'];
  const logged=[],starvationObserved=[];
  const reply=runInNewContext(source.slice(start,end)
    +'\nbatchCapacityReply("list_pending",{assignments:visible},{worker:"dot",subject:"fixture"},"fixture-list",undefined,2)',{
    hintGeneration:()=>'fixture-generation',describePullOffer,ownerBoundOffer:()=>false,maxBatchPull,batchClaimProfile:true,quiescing:()=>false,redeliveryLimits:{laneCapacity:2},claimCapacity:2,
    visible:waiting.map(request_id=>({request_id})),
    store:{batchClaimRoom:()=>({free_lanes:2,available:2,ready:waiting.map(request_id=>({request_id})),ready_queued:waiting.length,reservedId:null}),
      claimHint:()=>null,recentClaimCount:()=>0,paused:()=>false,reservationWidth:()=>8,routeReservation:()=>({width:8,source:'record'}),routeReservationView:ticket=>ticket},
    logPendingReply:(_reply,_principal,callId,evidence)=>logged.push({callId,evidence}),
    recordStarvation:step=>step(),
    workerStarvation:{observe:(principal,slots)=>starvationObserved.push({principal,slots}),forget(){}},
  });
  assert.equal(starvationObserved.length,1,'list_pending must feed the starvation observer');
  assert.equal(starvationObserved[0].principal.worker,'dot');
  assert.equal(starvationObserved[0].principal.subject,'fixture');
  assert.equal(starvationObserved[0].slots,2,'observer receives the declared slots');
  assert.equal(reply.ready_queued,3);
  assert.equal(reply.claimable_lanes,2);
  assert.equal(reply.recommended_claims,2);
  assert.equal(reply.dispatch_reason,'ready');
  assert.equal(reply.next_action,'claim with next=2 now');
  assert.equal(reply.claim_command.tool,'claim');
  assert.equal(reply.claim_command.arguments.next,2);
  assert.equal(reply.claim_command.arguments.claimant,'dot');
  assert.equal(reply.claim_command.arguments.acquisition_id,'offer_fixture-list');
  assert.match(reply.claim_command.guidance,/fresh acquisition_id/);
  assert.equal(logged.length,1);
  const assertOffer=({callId,evidence})=>{
    assert.equal(callId,'fixture-list');
    assert.equal(evidence.ready_queued,3);
    assert.equal(evidence.recommended_claims,2);
    assert.deepEqual([...evidence.ready_head_ids],waiting.slice(0,2),'offer must authorize exactly the ordered listed prefix');
    assert(!evidence.ready_head_ids.includes(waiting[2]),'deferred background is never offered in this batch, not claim-denied');
  };
  const replyWithPaths=runInNewContext(source.slice(start,end)
    +'\ncompactPickupEntry(job)',{
    job:{kind:'assignment',request_id:'fixture',title:'x'.repeat(160),scope_paths:['src/fixture.mjs'],
      output_paths:['out/fixture.txt'],repos:[{github_repo:'fixture/repo',base_sha:'a'.repeat(40)}],priority:'normal'},
  });
  assert.equal(replyWithPaths.scope_paths,undefined);
  assert.equal(replyWithPaths.repos,undefined);
  assert.ok(replyWithPaths.title.length<=96);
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
const env={...fixtureEnv(home),DALAN_W1_LIVE:'1',HOME:home,DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'0'};
if(batchFixture) env.DALAN_CATALOG_PROFILE='batch-claim-v1';
else if(!plainFixture) env.DALAN_ENABLE_T3_TOOLS='1';
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify(plainFixture?{max_claimed_outer_assignments:8,worker_lane_capacity:8}:{max_claimed_outer_assignments:4,worker_claim_hint:{dot:batchFixture?3:1},...(batchFixture?{max_unstarted_claims:2}:{})}),{mode:0o600});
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
    const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method:'POST',headers:{'content-type':'application/json',...headers}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(b)}));});q.on('error',reject);q.end(JSON.stringify(withConsumer(route,body)));
  });
}
let call=0,secret;
async function rpc(name,args={},method='tools/call') {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method,params:method==='tools/list'?{}:{name,arguments:args}})});
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
function claimCallLog() {
  const paths=['dalan','dot-bridge'].map(dir=>path.join(home,'.local/state',dir,'requests.jsonl'));
  const file=paths.find(candidate=>fs.existsSync(candidate));
  assert.ok(file,'isolated request log exists');
  return fs.readFileSync(file,'utf8').trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.kind==='claim_call');
}
const ids=['req_claim_hint_1','req_claim_hint_2','req_claim_hint_3'];
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
const recordFixtureWork=grant=>{
  const side=new Store(path.join(home,'.local/share/dalan/bridge.db'));
  try {
    assert.equal(side.recordSuccessfulClaimWork(grant.request_id,grant.claim_id,'local-principal','dot'),true,'record synthetic successful work on the exact fixture grant');
  } finally {side.db.close();}
};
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
    const readyIds=[skipped,...pendingIds];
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
      assert.ok(reply.guidance.includes(`Free slots: ${reply.free_lanes}. Eligible ready jobs: ${reply.ready_queued}.`));
      if(reply.recommended_claims>0) {
        assert.match(reply.guidance,new RegExp(`batch-claim ${reply.recommended_claims} now`,'i'));
      } else {
        assert.doesNotMatch(reply.guidance,/batch-claim/i);
      }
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
    function assertStartupLimited(reply,held) {
      assertBatchInstruction(reply,held,{expectsWork:false});
      assert.equal(reply.dispatch_reason,'unstarted_claim_limit');
      assert.equal(reply.claimable_lanes,0);
      assert.ok(reply.free_lanes>0&&reply.ready_queued>0,'startup credit is not the worker-wide lane ceiling');
    }
    const one=parse(await rpc('claim',{request_id:occupied[0],claimant:'batch-worker'}));
    const two=parse(await rpc('claim',{request_id:occupied[1],claimant:'batch-worker'}));
    assert.equal(one.assignment.request_id,occupied[0]);
    assert.equal(one.assignment.brief,undefined,'a claim returns a grant, with the assignment body behind get');
    const admittedJob=parse(await rpc('get',{request_id:one.request_id,claim_id:one.claim_id}));
    assert.equal(admittedJob.assignment.brief,'Synthetic fixture');
    assert.equal(admittedJob.claim_lease.mode,'current');
    assert.equal(admittedJob.claim_lease.epoch,one.epoch);
    assert.equal(Object.hasOwn(one,'claims'),false);
    assert.ok(two.claim_id);
    assertBatchInstruction(one,1);
    assertStartupLimited(two,2);
    recordFixtureWork(one);
    const inboxText='Historical pickup instructions. '.repeat(8).trim();
    const inboxIds=[];
    for(let i=0;i<49;i++) {
      const told=await admin('/tell',{text:inboxText,worker:'dot'});
      assert.equal(told.status,200);
      inboxIds.push(told.body.message_id);
    }
    const listed=parse(await rpc('list_pending',{free_slots:1}));
    assertBatchInstruction(listed,2);
    assert.match(listed.guidance,/next_action/);
    assert.deepEqual(listed.assignments.slice(0,2).map(row=>row.request_id),readyIds.slice(0,2));
    const inboxEntry=listed.assignments.find(row=>row.request_id===inboxIds[0]);
    assert.equal(inboxEntry.kind,'message');
    assert.equal(inboxEntry.title,undefined);
    const message=parse(await rpc('get',{request_id:inboxEntry.request_id}));
    assert.equal(message.message.text,inboxText);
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
    assert.deepEqual(acceptedList.ready_head_ids,[readyIds[0]]);
    assert(!JSON.stringify(acceptedList).includes('Synthetic fixture'),'the receipt leaked task text');
    const zero=parse(await rpc('list_pending',{free_slots:0}));
    assert.equal(zero.recommended_claims,0);
    assert.equal(zero.demand_source,'worker_declared');
    assert.equal((await decision()).recommended_claims,0);
    recordFixtureWork(two);
    // W1-03 (Amendment 6): with no route-width record the route is unqualified and one poll reserves one seat.
    const narrow=parse(await rpc('list_pending',{free_slots:4}));
    assert.equal(narrow.recommended_claims,1,'an unqualified route is advised one seat per poll');
    await decision();
    const owner=fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim();
    const widthReply=await admin('/pool',{op:'set_width',pool:'dot',width:4,evidence:'fixture: four jobs start from one poll',generation:0},{'x-operator-key':owner});
    assert.equal(widthReply.status,200,'the owner records a route width through the admin socket');
    assert.deepEqual([widthReply.body.width,widthReply.body.source,widthReply.body.generation],[4,'record',1]);
    const four=parse(await rpc('list_pending',{free_slots:4}));
    assert.equal(four.recommended_claims,1,'the local unpaired caller cannot use the width record');
    assert.equal(four.claim_offer.route_width.source,'unqualified_connection');
    assert.equal(four.claim_offer.declared_worker_free_slots,4);
    assert.equal(four.claim_offer.advised_worker_free_slots,null);
    assert.equal(four.claim_offer.effective_worker_slots,4);
    assert.ok(four.claim_offer.limiting_inputs.includes('claimable_lanes'));
    assert.equal((await decision()).recommended_claims,1);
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
    assert.equal(inconsistent.structuredContent.claim_state,'queued_no_grant');
    assert.equal(inconsistent.structuredContent.retry,'resolve_refusal_before_retry');
    assert.match(inconsistent.content[1].text,/The job is still queued/);
    const args={next:8,claimant:'batch-worker',acquisition_id:'fixture-batch',heartbeat_ms:10000,run_timeout_ms:40000};
    const batch=parse(await rpc('claim',args));
    assert.deepEqual(batch.claims.map(x=>x.assignment.request_id),readyIds.slice(0,1),'the unpaired poll receives one grant');
    assert.equal(batch.acquisition_receipt.slots[1].reason,'reservation_width');
    assert.equal(batch.acquisition_receipt.route_width.source,'unqualified_connection');
    const second=parse(await rpc('claim',{...args,next:1,acquisition_id:'fixture-second-poll'}));
    assert.deepEqual(second.claims.map(x=>x.request_id),readyIds.slice(1,2));
    const grants=[...batch.claims,...second.claims];
    assert.equal(batch.acquisition_receipt.slots[2].status,'not_granted');
    assert.equal(parse(await rpc('get',{request_id:readyIds[2]})).status,'queued','the ungranted job remains queued');
    assert.ok(grants.every(grant=>grant.assignment.brief===undefined&&grant.owner_notes===undefined));
    assert.ok(Buffer.byteLength(JSON.stringify(grants))<1200,'two grants fit under 600 bytes each');
    assert.equal(new Set(grants.map(x=>x.claim_id)).size,2);
    assert.equal(second.free_lanes,1,'an unstarted limit is not a physical lane limit');
    assert.ok(grants.every(grant=>grant.heartbeat_interval_ms===10000&&grant.lease_ms===30000&&grant.run_deadline_at));
    const grant=batch.claims[0];
    const requestOnly=parse(await rpc('get',{request_id:grant.request_id}));
    assert.equal(requestOnly.claim_lease.mode,'request_only');
    assert.equal(requestOnly.claim_lease.renewed,undefined);
    const exactLease=parse(await rpc('get',{request_id:grant.request_id,claim_id:grant.claim_id})).claim_lease;
    assert.equal(exactLease.mode,'current');
    assert.equal(exactLease.epoch,grant.epoch);
    assert.equal(exactLease.renewed,false,'exact get observes but does not renew');
    assert.equal(exactLease.lease_expires_at,grant.lease_expires_at);
    assert.ok(Date.parse(exactLease.lease_expires_at)<=Date.parse(grant.run_deadline_at));
    const changedTiming=await rpc('claim',{...args,run_timeout_ms:50000});
    assert.equal(changedTiming.isError,true);
    assert.match(changedTiming.content[0].text,/parameters changed/);
    assert.equal(changedTiming.structuredContent.claim_state,'unknown');
    assert.match(changedTiming.content[1].text,/Reconcile the original call/);
    assertStartupLimited(second,3);
    const again=parse(await rpc('claim',args));
    assert.deepEqual(again.claims.map(x=>x.claim_id),batch.claims.map(x=>x.claim_id));
    assert.equal(again.retry,true,'a retry is marked as one');
    assert.equal(Object.hasOwn(batch,'retry'),false,'a first batch is not marked as a retry');
    recordFixtureWork(grant);
    const oldReceipt=parse(await rpc('claim',args));
    assert.deepEqual(oldReceipt.acquisition_receipt,batch.acquisition_receipt,'work cannot reopen a settled acquisition');
    assert.deepEqual(oldReceipt.claims.map(x=>x.claim_id),batch.claims.map(x=>x.claim_id));
    const lastLane=parse(await rpc('claim',{...args,next:1,acquisition_id:'fixture-final-lane'}));
    assert.deepEqual(lastLane.claims.map(x=>x.assignment.request_id),[readyIds[2]]);
    assert.equal(lastLane.free_lanes,0);
    assertBatchInstruction(lastLane,4,{expectsWork:false});
    // A full worker gets a sealed no-grant receipt; replay preserves the original decision.
    const empty=parse(await rpc('claim',{next:2,claimant:'batch-worker',acquisition_id:'reused-batch'}));
    assert.deepEqual(empty.claims,[]);
    const reused=parse(await rpc('claim',{next:2,claimant:'batch-worker',acquisition_id:'reused-batch'}));
    assert.equal(reused.retry,true);
    assert.deepEqual(reused.claims,[]);
    assert.deepEqual(reused.acquisition_receipt,empty.acquisition_receipt);
    assert.equal(empty.acquisition_receipt.slots.length,2);
    assert.ok(empty.acquisition_receipt.slots.every(slot=>slot.status==='not_granted'));
    const remaining=parse(await rpc('list_pending')).assignments.filter(x=>readyIds.includes(x.request_id));
    assert.deepEqual(remaining.map(x=>x.request_id),readyIds.slice(3));
    assert.equal(parse(await rpc('get',{request_id:skipped})).status,'claimed');
    assert.equal(parse(await rpc('get',{request_id:cancelled})).status,'cancelled');
    const claimRows=claimCallLog();
    assert.deepEqual(claimRows.slice(0,2).map(({mode,next,claims_returned})=>({mode,next,claims_returned})),[
      {mode:'request_id',next:undefined,claims_returned:1},
      {mode:'request_id',next:undefined,claims_returned:1},
    ]);
    assert.ok(claimRows.some(row=>row.mode==='next'&&row.next===8&&row.claims_returned>0),'outer batch success');
    assert.ok(claimRows.some(row=>row.mode==='next'&&row.next===2&&row.claims_returned===0),'empty or refused batch');
    for(const row of claimRows) {
      assert.ok(row.call_id);
      assert.doesNotMatch(JSON.stringify(row),/batch-worker|fixture-batch|bad-batch|reused-batch|req_batch_/);
    }
    console.log('PASS batch claim: actual MCP catalogue, guidance, capacity, order, exclusions, retries and single replies');
  } else if(plainFixture) {
    assert.equal(batchFixture,false);
    const submit=async id=>assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);
    const claim=async id=>parse(await rpc('claim',{request_id:id,claimant:'fixture-worker'}));
    for(const id of ids)await submit(id);
    const first=await claim(ids[0]);
    assert.match(first.guidance,/7 of your lanes are free and 2 jobs are waiting\. Start this job now\. Before you claim another job, post progress on this one, finish it or release it\./);
    const done=parse(await rpc('finish',{request_id:first.request_id,claim_id:first.claim_id,outcome:'completed',result:'done'}));
    assert.ok(done.guidance.includes(`Claim the oldest listed assignment you can start now (${ids[1]})`));
    assert.match(done.guidance,/8 lanes are free and 2 jobs are waiting/);
    assert.equal(done.free_lanes,8);
    assert.equal(done.queued_after_finish,2);
    const extras=Array.from({length:6},(_,i)=>`req_plain_${i}`);
    for(const id of extras)await submit(id);
    let last;
    for(const id of [...ids.slice(1),...extras]) {
      last=await claim(id);
      recordFixtureWork(last);
    }
    assert.match(last.guidance,/All your lanes are busy\. Finish a job before you claim another\./);
    console.log('PASS no claim hint: concrete free, waiting, full and finish guidance');
  } else {
  for(const id of ids)assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);
  // worker_claim_hint {dot:1}: three jobs queued and several lanes free, yet the bridge suggests one claim and says so.
  const listed=parse(await rpc('list_pending'));
  assert.ok(listed.free_lanes>1,'free_lanes stays the bridge limit: '+listed.free_lanes);
  assert.match(listed.guidance,/Hold at most 1 claims touched in the last 3 minutes/);
  assert.match(listed.guidance,/older held jobs still occupy lanes/);
  const cadence=/progress at least every (\d+) minutes/.exec(listed.guidance);
  assert.ok(cadence&&Number(cadence[1])<3,listed.guidance);
  assert.doesNotMatch(listed.guidance,/up to free_lanes/);
  assert.equal(listed.next_queued.length,1);
  assert.equal(listed.next_queued[0].request_id,ids[0]);
  // the claim itself is never refused by the hint, and its guidance changes
  const first=parse(await rpc('claim',{request_id:ids[0],claimant:'fixture-worker'}));
  assert.match(first.guidance,/fewer than 1 claims touched in the last 3 minutes.*at 1, finish one first/);
  assert.doesNotMatch(first.guidance,/claim more now\.$/);
  assert.equal('next_queued' in first,false,'holding the hinted number of claims: no next suggestion');
  const second=parse(await rpc('claim',{request_id:ids[1],claimant:'fixture-worker'}));
  assert.ok(second.claim_id,'the hint refuses nothing');
  await rpc('finish',{request_id:first.request_id,claim_id:first.claim_id,outcome:'completed',result:'done'});
  const done=parse(await rpc('finish',{request_id:second.request_id,claim_id:second.claim_id,outcome:'completed',result:'done'}));
  assert.equal(done.next_queued.length,1);
  assert.match(done.guidance,/Hold at most 1 claims touched in the last 3 minutes/);
  assert.doesNotMatch(done.guidance,/keep claiming until free_lanes/);
  const denied=await rpc('t3_thread_wait',{threadId:'11111111-1111-4111-8111-111111111111',timeoutMs:1});
  assert.equal(denied.isError,true);
  assert.match(denied.content[0].text,/^(thread not in this worker's grant|tool unavailable)$/);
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
      return store.claim(id,claimant,subject,1,null,worker,perJob,undefined,undefined,null,kind);
    };
    const options={next:2,available:2,worker,subject,connectionId:null,claimant,acquisitionId:'capacity-retry',leaseMs:undefined};
    const empty=await store.claimBatch(options,grant);
    assert.deepEqual(empty.claims,[]);
    assert.equal(empty.retry,false);
    assert.deepEqual(empty.acquisition_receipt.slots.map(slot=>slot.status),['not_granted','not_granted']);
    assert.deepEqual(calls,[{id:ready,kind:'queued'}]);
    assert.equal(store.get(ready).status,'queued');
    store.finish(held,occupy.claim_id,'completed','done','done',subject,null,worker);
    assert.deepEqual(await store.claimBatch(options,grant),{...empty,retry:true});
    assert.deepEqual(calls,[{id:ready,kind:'queued'}],'a retry cannot fill a denied slot');
    const resumed=await store.claimBatch({...options,acquisitionId:'fresh-after-capacity'},grant);
    assert.deepEqual(resumed.claims.map(row=>row.request_id),[ready]);
    store.finish(ready,resumed.claims[0].claim_id,'completed','done','done',subject,null,worker);
    assert.deepEqual(await store.claimBatch({...options,acquisitionId:'fresh-after-capacity'},grant),{
      claims:[],retry:true,acquisition_receipt:resumed.acquisition_receipt,
    });
    console.log('PASS a persisted nonempty batch with zero grants replays its original closed slots');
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

if(!batchFixture&&!plainFixture) {
  const store=new Store(':memory:');
  try {
    const activated_at='2026-12-06T12:00:00Z', principals={dot:{subject:'diagnostic-owner-fixture'}};
    const probes=['1','2'].map(n=>workerProbePlan({release_id:n.repeat(64),activated_at,principals},'dot'));
    // Older installers wrote a slightly different prompt and output label.
    probes[1].brief=probes[1].brief.replace('finish blocked; do not infer values. Do not start other work or change settings.',
      'finish blocked. Do not infer values or change settings.');
    probes[1].expected_output='The observed release stamp JSON';
    for(const probe of probes)store.submit(probe,{mode:'none'},null,'owner',false,null,'normal',null,probe,null,'dot','none');
    assert.deepEqual(store.listPending('dot'),[]);
    assert.equal(store.laneState('local-principal','dot').queued,0);
    assert.equal(store.signalPendingCount('dot'),0);
    assert.equal(store.hasWakeFor('dot'),false);
    assert.equal(store.nextQueued(2).next_queued,undefined);
    // A caller's real job with a matching ID prefix is still ordinary work.
    const ready='release_probe_'+'a'.repeat(44);
    const real=assignment(ready);
    store.submit(real,{mode:'none'},null,'owner',false,null,'normal',null,real,null,'dot','none');
    assert.equal(store.signalPendingCount('dot'),1);
    assert.equal(store.hasWakeFor('dot'),true);
    assert.deepEqual(store.listPending('dot',{batch:true}).map(r=>r.request_id),[ready]);
    assert.deepEqual(store.nextQueued(2).next_queued.map(r=>r.request_id),[ready]);
    const subject='local-principal',worker='dot',claimant='probe-fixture';
    const batch=await store.claimBatch({next:2,available:2,worker,subject,connectionId:null,claimant,acquisitionId:'probe-filter-batch'},
      async (id,acquisitionId,mode)=>store.claim(id,claimant,subject,6,null,worker,acquisitionId,undefined,undefined,null,mode));
    assert.deepEqual(batch.claims.map(r=>r.request_id),[ready]);
    const explicit=store.claim(probes[0].request_id,claimant,subject,6,null,worker,'explicit-probe');
    assert.equal(store.get(probes[0].request_id).claim.claim_id,explicit.claim_id);
    // M-343 (v3:104): an exact-ID claim of an in-domain row the chooser cannot select (here a
    // stale-PR-blocked row) is refused with allocation_order, not granted by falling through
    // as if there were no chooser; the release probe above stays claimable by exact ID.
    const blockedId='req_chooser_unselectable';
    store.submit(assignment(blockedId),{mode:'none'},null,'owner');
    store.db.prepare('INSERT INTO pr_claim_blocks(request_id,pinned,observed,checked_at) VALUES(?,?,?,?)')
      .run(blockedId,'1'.repeat(40),'2'.repeat(40),new Date().toISOString());
    assert.throws(()=>store.claim(blockedId,claimant,subject,6,null,worker,'explicit-unselectable'),
      error=>error.code==='allocation_order'&&JSON.parse(error.message).error==='allocation_order');
    assert.equal(store.get(blockedId).status,'queued','the refused row keeps its queue place');
  } finally {store.db.close();}
}

// Exercise the request admission ordering without the independent timer sweep.
const admissionSource=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
const admissionStart=admissionSource.indexOf('async function dispatchTool(');
const admissionEnd=admissionSource.indexOf('  switch(name) {',admissionStart);
assert.ok(admissionStart>=0&&admissionEnd>admissionStart,'dispatch admission section not found');
const prepared={state:'expired but untouched',handoffSweeps:[]};
const runAdmission=runInNewContext(admissionSource.slice(admissionStart,admissionEnd)+'\n}\ndispatchTool',{
  t3Tools:new Set(),notifyTools:new Set(),toolNames:new Set(['list_pending']),
  store:{recordWorkerCall(){},pullQueue:{row(){return null;}},isProtocolJob(){return false;},
    sweepStaleLeases(limit,{handoffsOnly,worker}){prepared.handoffSweeps.push({limit,handoffsOnly,worker});}},
  sweepExpired(){prepared.state='swept';},
  repairArguments(_name,args){return {args};},
  lateRefusalCall(){return null;},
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
assert.deepEqual(prepared.handoffSweeps,[{limit:20,handoffsOnly:true,worker:'fixture'}],
  'only the admitted request sweeps pending starts, scoped to its worker');
