#!/usr/bin/env node
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as pause } from 'node:timers/promises';
import { startAdapter } from './acp-client.mjs';
import { adminRequest, ownerToken, readOrCreateSecret } from '../src/acp-bridge.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { defaultPath } from '../src/paths.mjs';
import { Store } from '../src/store.mjs';
import { parseWorkers } from '../src/workers.mjs';
process.env.DALAN_W1_LIVE = '1'; // asserts W1 order or caps (the W1 go-live switch, src/w1-chooser.mjs w1Live)

// The admin socket is below this home; keep the prefix short even when CI's user home is long.
const home=await mkdtemp('/tmp/d2-');
const data=defaultPath(home,'.local/share/dot-bridge');
const socket=adminSocketPath(data);
const secretFile=join(home,'test-owner-secret');
const secret=readOrCreateSecret(secretFile);
const target='admission_attach_fixture';
const second='admission_second_worker_fixture';
const brief='Review the synthetic admission fixture.';
const token=ownerToken(secret,target);
const secondToken=ownerToken(secret,second);
const dbPath=join(data,'bridge.db');
const payload=id=>({schema_version:1,request_id:id,brief,inputs:[],expected_output:'test',execution_scope:'read-only'});

function verifyReservationContention() {
  let now=Date.parse('2026-11-27T00:00:00Z');
  const workers=['dot','lark'];
  const subscriptionId=worker=>`fixture-sub-${worker}`;
  const identity=worker=>({issuer:'https://fixture.invalid',subject:`fixture-${worker}`,client_id:`client-${worker}`});
  const profile=parseWorkers({workers:Object.fromEntries(workers.map(worker=>[worker,{connections:[identity(worker)]}]))});
  const db=join(home,'admission-reservations.db');
  const options={now:()=>now,workers:profile,capacity:1};
  const store=new Store(db,options);
  const submit=(id,worker)=>store.submit(payload(id),{mode:'none'},'','test-owner',false,null,
    'normal',null,payload(id),null,worker,null,'none',
    ...Array(10).fill(null),true);
  const claim=(id,worker)=>store.claim(id,'fixture',identity(worker).subject,1,null,worker);
  const answer=id=>store.admissionForQueuedRequest(id);
  try {
    submit('reservation_no_live','dot');
    assert.equal(answer('reservation_no_live').start,'queued');
    store.cancel('reservation_no_live');
    for(const worker of workers) {
      const principal=identity(worker);
      store.subscribe(subscriptionId(worker),'http://127.0.0.1:1/hook','fixture-signing-value',
        new Date(now+60_000).toISOString(),principal.subject,worker,principal);
    }
    const first='reservation_first',waiting='reservation_waiting',other='reservation_other';
    submit(first,'dot');
    submit(waiting,'dot');
    submit(other,'lark');
    const admitted=answer(first);
    assert.equal(admitted.start,'queued','a reservation cannot assert an accepted worker');
    assert.ok(Date.parse(admitted.reserved_until)>now);
    // v2:128 / v3:125: the hold is its own state, capped at 15 s even when the subscription lasts longer.
    assert.equal(Date.parse(admitted.reserved_until)-now,15_000,'a reservation lasts at most 15 s');
    assert.equal(answer(waiting).start,'queued');
    assert.equal(answer(other).start,'queued');
    assert.ok(Date.parse(answer(other).reserved_until)>now);
    assert.equal(store.laneState(identity('dot').subject,'dot').free_lanes,0);
    assert.deepEqual(store.nextQueued(0,null,'dot',{reservedId:first}).next_queued.map(job=>job.request_id),[first]);
    assert.equal(store.nextQueued(1,null,'dot',{handoffExclusions:new Set()}).next_queued[0].request_id,waiting);
    const batch=store.batchClaimRoom(identity('dot').subject,'dot',6,1);
    assert.equal(batch.available,1);
    assert.equal(batch.ready[0].request_id,first);
    assert.throws(()=>claim(waiting,'dot'),/capacity_full/);
    assert.throws(()=>claim(first,'lark'),/assignment not found/);
    assert.equal(claim(other,'lark').request_id,other);
    // Claiming consumes the hold: the reservation row is gone and the job's history shows reserved, then claimed.
    assert.equal(store.db.prepare('SELECT count(*) n FROM admission_reservations WHERE request_id=?').get(other).n,0,'claiming consumes the hold');
    assert.deepEqual(store.db.prepare("SELECT kind FROM continuing_events WHERE request_id=? AND kind IN ('reserved','claimed') ORDER BY seq").all(other).map(row=>row.kind),['reserved','claimed']);
    // A held peer's backlog is neither the primary reservation nor its forecast.
    const peers=['reservation_peer_one','reservation_peer_two'];
    const project=(request,worker)=>{
      const current=answer(request);
      const reservation=store.admissionReservation(worker);
      return {id:reservation?.request_id??null,subscription:reservation?.subscription_id??null,
        reservedUntil:current.reserved_until??null,workerState:current.worker_state,start:current.start,
        ahead:current.ahead,latency:current.latency,trackRecord:current.track_record};
    };
    const assertPrimary=(actual,expected)=>assert.deepEqual(actual,expected,'primary must not read the held peer forecast');
    const primary=project(first,'dot'), primaryWaiting=project(waiting,'dot');
    assert.equal(primary.id,first);
    assert.equal(primary.subscription,subscriptionId('dot'));
    store.setBreak('fixture peer hold',null,new Date(now+30_000).toISOString(),'lark');
    try {
      for(const id of peers) submit(id,'lark');
      const peer=project(peers[1],'lark');
      assert.equal(peer.workerState,'break');
      assert.equal(peer.ahead.count,1);
      assertPrimary(project(first,'dot'),primary);
      assertPrimary(project(waiting,'dot'),primaryWaiting);
      assert.throws(()=>assertPrimary(peer,primary),{name:'AssertionError'});
      assert.throws(()=>assertPrimary(peer,primaryWaiting),{name:'AssertionError'});
    } finally {
      for(const id of peers) store.cancel(id);
      store.clearBreak('lark');
    }
    now+=5_000; // a replay inside the hold does not extend it
    assert.equal(submit(first,'dot').duplicate,true);
    assert.equal(answer(first).reserved_until,admitted.reserved_until);
    const reopened=new Store(db,options);
    try {
      assert.equal(reopened.admissionForQueuedRequest(first).reserved_until,admitted.reserved_until);
      assert.throws(()=>reopened.claim(waiting,'fixture',identity('dot').subject,1,null,'dot'),/capacity_full/);
    } finally { reopened.db.close(); }
    now=Date.parse(admitted.reserved_until);
    assert.equal(answer(first).start,'queued');
    // The hold has ended, so the lane is an ordinary free lane again: the job first in the fair order takes it,
    // and the lane is then full for the waiting job.
    assert.equal(claim(first,'dot').request_id,first);
    assert.throws(()=>claim(waiting,'dot'),/capacity_full/);
    store.cancel(waiting);
    store.cancel(first);
    store.capacity=3;
    store.limits={...store.limits,workerCallerReserve:{dot:1}};
    const withdrawn='reservation_withdrawn', replacement='reservation_replacement';
    submit(withdrawn,'dot');
    assert.equal(answer(withdrawn).start,'queued');
    assert.ok(Date.parse(answer(withdrawn).reserved_until)>now);
    assert.equal(store.fillerRoom('dot'),2,'the caller reserve and its requested lane count once');
    store.cancelIfQueued(withdrawn);
    submit(replacement,'dot');
    assert.equal(answer(replacement).start,'queued');
    assert.ok(Date.parse(answer(replacement).reserved_until)>now);
    store.retireSubscription(subscriptionId('dot'));
    assert.equal(answer(replacement).start,'queued','a revoked subscription cannot advertise the hold');
    const blocked='blocked_pr_fixture',eligible='eligible_after_blocked_pr';
    const principal=identity('dot');
    store.subscribe(subscriptionId('dot'),'http://127.0.0.1:1/hook','fixture-signing-value',
      new Date(now+60_000).toISOString(),principal.subject,'dot',principal);
    store.cancel(replacement);
    submit(blocked,'dot');
    const wake=store.db.prepare("SELECT id FROM notifications WHERE request_id=? AND wake_kind='submit'").get(blocked).id;
    store.db.prepare('INSERT INTO pr_claim_blocks(request_id,pinned,observed,checked_at) VALUES(?,?,?,?)')
      .run(blocked,'a'.repeat(40),'b'.repeat(40),new Date(now).toISOString());
    const queuedCount=()=>store.status().by_worker.dot.counts.find(row=>row.status==='queued')?.count??0;
    assert.equal(store.hasQueuedFor(['dot']),false,'a PR blocked during delivery reconciliation cannot trigger a public wake');
    assert.equal(store.hasWakeFor('dot'),false);
    assert.equal(store.signalPendingCount('dot'),0);
    assert.equal(queuedCount(),0,'a blocked PR does not occupy the worker queued count');
    submit(eligible,'dot');
    assert.equal(store.hasWakeFor('dot'),true,'the same worker still wakes for eligible work');
    assert.equal(store.signalPendingCount('dot'),1);
    assert.equal(queuedCount(),1);
    assert.equal(answer(eligible).ahead.count,0,'a blocked PR must not count ahead of its eligible peer');
    assert.deepEqual({...store.admissionQueueCounts('dot','normal',true)},{queued:1,queued_same_priority:1});
    assert.equal(store.batchClaimRoom(principal.subject,'dot',6,3).ready[0].request_id,eligible);
    assert.equal(store.startAttempt(wake,null),null,'a queued wake cannot name work blocked after submission');

  } finally { store.db.close(); }
}

const env={NODE_OPTIONS:process.env.NODE_OPTIONS,HOME:home,DALAN_HOME:home,DALAN_PORT:'0',DALAN_BIND_HOST:'127.0.0.1',
  DALAN_AUTH_MODE:'builtin',DALAN_TEST_OAUTH:'1',DALAN_LEGACY_PROFILE:'1',DALAN_ENABLE_WORKSPACE:'0',DOT_ACP_SOCKET:socket,DOT_ACP_SECRET_FILE:secretFile,
  DOT_ACP_WORKER:'dot',DOT_ACP_STATE_DIR:join(home,'sessions'),DOT_ACP_HEARTBEAT_MS:'50'};
const serverEnv={...env,PATH:process.env.PATH,DALAN_W1_LIVE:'1'};
let server,serverExited,adapter;
try {
  verifyReservationContention();
  execFileSync(process.execPath,[fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url)),'init','--worker','dot','--public-url','http://127.0.0.1:4200'],{env,cwd:process.cwd(),stdio:'pipe'});
  // A job queued for a worker missing from workers.json is cancelled at startup (v3 W6.1), so register lark too.
  const workersFile=join(home,'.config','dalan','workers.json'),profile=JSON.parse(readFileSync(workersFile,'utf8'));
  profile.workers.lark={repos:[]};writeFileSync(workersFile,JSON.stringify(profile,null,2));
  await mkdir(data,{recursive:true});
  const store=new Store(dbPath);
  try {
    for(const id of ['admission_finished_fixture','admission_ahead_fixture','admission_censored_fixture',target]) {
      const work=payload(id);
      store.submit(work,{mode:'none'},'',id===target?token:`fixture-${id}`,false,null,'normal',null,work);
    }
    const secondWork=payload(second);
    store.submit(secondWork,{mode:'none'},'',secondToken,false,null,'normal',{task_kind:'build'},secondWork,null,'lark');
    store.cancel('admission_censored_fixture','fixture cancelled');
    const finished='admission_finished_fixture';
    const claim=store.claim(finished,'fixture-worker');
    store.progress(finished,claim.claim_id,'fixture work started');
    store.finish(finished,claim.claim_id,'completed','fixture result','fixture result');
  } finally { store.db.close(); }

  server=spawn(process.execPath,[fileURLToPath(new URL('../src/server.mjs',import.meta.url))],{
    env:serverEnv,stdio:['ignore','pipe','pipe']
  });
  serverExited=once(server,'exit');
  let startup='';
  for(const stream of [server.stdout,server.stderr]) stream.on('data',b=>{startup+=b;});
  await until(()=>startup.includes('MCP listening'), 'test bridge listening',()=>startup);
  // This fixture seeds queued jobs before the bridge's first start, so the bridge cannot prove the clock continued across that
  // gap and admits no new work until the clock was steady for a minute. The operator's command skips that wait.
  execFileSync(process.execPath,[fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url)),'settlement','attest-clock'],{env:serverEnv,cwd:process.cwd(),stdio:'pipe'});
  const route=`/get?id=${target}&peek=1`;
  const denied=await rawGet(socket,route+'&admission=1',ownerToken(secret,'admission_wrong_owner_fixture'));
  assert.equal(denied.status,400);
  assert.equal(denied.body.code,'owner_access_unavailable');
  assert.equal(denied.body.admission,undefined,'wrong-owner refusal must not include an admission estimate');
  const plain=await adminRequest(socket,route,{token});
  assert.equal(plain.admission,undefined,'ordinary GET must retain its original shape');
  const observed=await adminRequest(socket,route+'&admission=1',{token});
  const oracle=new Store(dbPath);
  try {
    const expected=oracle.admissionAnswer('dot','read-only','normal',{excludeIds:[target]});
    // A queued read also carries the readiness contribution recorded at admission (row r091-deleg-admission-readiness).
    // A job submitted without a verification plan promises nothing: the contribution says so exactly and is not part of the oracle's facts.
    const {at: observedAt,ahead,w5,...actual}=observed.admission ?? {};
    const {at: expectedAt,ahead:expectedAhead,...facts}=expected;
    assert.deepEqual(actual,facts);
    assert.deepEqual(w5,{check_scope:[],plan:null,dependency_mode:null,qualification:'unqualified',evidence_class:null,readiness:'known',verification:'not_promised'});
    assert.equal(ahead.count,1);
    assert.equal(ahead.count,expectedAhead.count);
    assert.ok(Math.abs(ahead.oldest_age_ms-expectedAhead.oldest_age_ms)<=Date.parse(expectedAt)-Date.parse(observedAt)+50);
    assert.equal(actual.latency.censored.cancelled_unclaimed,1);
    assert.equal(actual.track_record.n,2);
  } finally { oracle.db.close(); }

  const secondObserved=await adminRequest(socket,`/get?id=${second}&peek=1&admission=1`,{token:secondToken});
  const secondOracle=new Store(dbPath);
  try {
    const expected=secondOracle.admissionAnswer('lark','build','normal',{excludeIds:[second]});
    const {at: observedAt,ahead,w5,...actual}=secondObserved.admission;
    const {at: expectedAt,ahead:expectedAhead,...facts}=expected;
    assert.deepEqual(actual,facts);
    assert.deepEqual(w5,{check_scope:[],plan:null,dependency_mode:null,qualification:'unqualified',evidence_class:null,readiness:'known',verification:'not_promised'});
    assert.equal(ahead.count,expectedAhead.count);
    assert.ok(Math.abs(ahead.oldest_age_ms-expectedAhead.oldest_age_ms)<=Date.parse(expectedAt)-Date.parse(observedAt)+50);
  } finally { secondOracle.db.close(); }

  adapter=startAdapter(env,home);
  await adapter.init();
  const {sessionId}=await adapter.newSession(home);
  const turn=adapter.prompt(sessionId,`[dot-decision:${target}]\n${brief}`);
  await until(()=>adapter.rawText('agent_message_chunk').includes(`Work ${target}.`),'adapter attachment',()=>adapter.stderr());
  const line=adapter.rawText('agent_message_chunk').split('\n').find(v=>v.startsWith(`Work ${target}.`));
  assert.ok(line.includes('1 job ahead'),`initial attachment did not show the original queue position: ${line}`);
  for(const fragment of ['1 job ahead','observed start: not enough history','cancelled unclaimed 1','worker no live subscription','track record for read-only (n 2, 7 days)']) {
    assert.ok(line.includes(fragment),`reattach did not show ${fragment}: ${line}`);
  }
  adapter.kill('SIGKILL');
  await adapter.exited;
  await turn.catch(()=>{});

  const advanced=new Store(dbPath);
  try {
    advanced.db.prepare("UPDATE assignments SET priority='background' WHERE request_id=?").run(target);
    // After the attestation the bridge still ends the overdue seeded jobs before it admits new work (row fxl-v3-w4-clock-source).
    for(const id of ['admission_later_ahead_one','admission_later_ahead_two']) {
      const work=payload(id);
      await until(()=>{
        try { advanced.submit(work,{mode:'none'},'',`fixture-${id}`,false,null,'normal',null,work); return true; }
        catch(error) { if(error.code!=='clock_unverified') throw error; return false; }
      },'intake reopens once the overdue seeded jobs have ended',()=>id);
    }
  } finally { advanced.db.close(); }

  adapter=startAdapter(env,home);
  await adapter.init();
  await adapter.loadSession(sessionId,home);
  const resumed=adapter.prompt(sessionId,'Continue where you left off.');
  await until(()=>adapter.rawText('agent_message_chunk').includes(`Work ${target}: re-attached.`),'resumed queued work',()=>adapter.stderr());
  const resumedLine=adapter.rawText('agent_message_chunk').split('\n').find(v=>v.startsWith(`Work ${target}: re-attached.`));
  // v3 W1.1 (line 104): the job is now background (class L) behind three ordinary jobs. One grant already moved this
  // domain's H,H,H,L pointer to its second slot, so the chooser serves two ordinary jobs and then this one.
  assert.ok(resumedLine.includes('2 jobs ahead'),`resume kept stale queue admission: ${resumedLine}`);
  adapter.kill('SIGKILL');
  await adapter.exited;
  await resumed.catch(()=>{});
} finally {
  if(adapter) {adapter.kill('SIGKILL');await adapter.exited;}
  if(server) {server.kill('SIGTERM');await serverExited;}
  await rm(home,{recursive:true,force:true});
}

async function until(predicate,label,context) {
  const deadline=Date.now()+7000;
  while(Date.now()<deadline) {if(predicate())return;await pause(15);}
  throw new Error(`Timed out: ${label}\n${context()}`);
}

function rawGet(socket,route,token) {
  return new Promise((resolve,reject)=>{
    const req=http.request({socketPath:socket,path:route,headers:{'x-owner-capability':token}},res=>{
      let body='';
      res.setEncoding('utf8');
      res.on('data',chunk=>body+=chunk);
      res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body)}));
    });
    req.on('error',reject);
    req.end();
  });
}
