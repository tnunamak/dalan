#!/usr/bin/env node
import assert from 'node:assert/strict';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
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
    const activeId='finish_frees_admission_lane';
    const reservedId='next_caller_reserves_freed_lane';
    const competingId='competing_caller_cannot_consume_hold';
    const principal=identity('dot').subject;
    submit(activeId,'dot');
    const active=claim(activeId,'dot');
    assert.equal(store.laneState(principal,'dot').free_lanes,0);
    const ended=store.finish(activeId,active.claim_id,'completed','fixture done','fixture done',principal,null,'dot');
    assert.ok(ended.receipt_id);
    assert.equal(store.laneState(principal,'dot').free_lanes,1);
    submit(reservedId,'dot');
    submit(competingId,'dot');
    const reserved=store.admissionReservation('dot');
    const assertReserved=(row)=>{
      assert.equal(row?.request_id,reservedId);
      assert.equal(row?.subscription_id,subscriptionId('dot'));
      const published=answer(reservedId);
      assert.equal(published.start,'now');
      assert.equal(row.expires_at,published.reserved_until);
      assert.ok(Date.parse(row.expires_at)>now);
    };
    assertReserved(reserved);
    assert.throws(()=>assertReserved({...reserved,request_id:competingId}),{code:'ERR_ASSERTION'});
    assert.throws(()=>claim(competingId,'dot'),/capacity_full/);
    const held=claim(reservedId,'dot');
    assert.equal(held.request_id,reservedId);
    assert.equal(store.admissionReservation('dot'),null);
    assert.equal(store.laneState(principal,'dot').free_lanes,0);
    assert.throws(()=>claim(competingId,'dot'),/capacity_full/);
    const terminal=store.finish(reservedId,held.claim_id,'completed','fixture done','fixture done',principal,null,'dot');
    assert.ok(terminal.receipt_id);
    assert.equal(store.laneState(principal,'dot').free_lanes,1);
    store.cancel(competingId);

    const first='reservation_first',waiting='reservation_waiting',other='reservation_other';
    submit(first,'dot');
    submit(waiting,'dot');
    submit(other,'lark');
    const admitted=answer(first);
    assert.equal(admitted.start,'queued','a reservation cannot assert an accepted worker');
    assert.ok(Date.parse(admitted.reserved_until)>now);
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
    assert.equal(submit(first,'dot').duplicate,true);
    assert.equal(answer(first).reserved_until,admitted.reserved_until);
    const reopened=new Store(db,options);
    try {
      assert.equal(reopened.admissionForQueuedRequest(first).reserved_until,admitted.reserved_until);
      assert.throws(()=>reopened.claim(waiting,'fixture',identity('dot').subject,1,null,'dot'),/capacity_full/);
    } finally { reopened.db.close(); }
    now=Date.parse(admitted.reserved_until);
    assert.equal(answer(first).start,'queued');
    assert.equal(claim(waiting,'dot').request_id,waiting);
    assert.throws(()=>claim(first,'dot'),/capacity_full/);
    store.cancel(waiting);
    store.cancel(first);
    // Re-subscribing a stable ID releases its reservation; it does not renew it.
    const renewalPrevious='reservation_renewal_previous', renewalSibling='reservation_renewal_sibling';
    submit(renewalPrevious,'dot');
    submit(renewalSibling,'dot');
    const renewal=answer(renewalPrevious);
    assert.equal(renewal.start,'now');
    assert.ok(Date.parse(renewal.reserved_until)>now,'re-subscribe must happen before the original deadline');
    assert.equal(answer(renewalSibling).start,'queued');
    assert.equal(answer(renewalSibling).reserved_until,undefined);
    assert.throws(()=>claim(renewalSibling,'dot'),/capacity_full/);
    const renewalPeers=['reservation_renewal_peer_one','reservation_renewal_peer_two'];
    store.setBreak('fixture renewal peer hold',null,new Date(now+30_000).toISOString(),'lark');
    try {
      for(const id of renewalPeers) submit(id,'lark');
      const heldPeer=project(renewalPeers[1],'lark');
      assert.equal(heldPeer.workerState,'break');
      assert.equal(heldPeer.ahead.count,1);
      assert.equal(store.admissionReservation('dot').request_id,renewalPrevious);
      assert.equal(store.admissionReservation('dot').subscription_id,subscriptionId('dot'));
      const assertReleased=()=>{
        assert.equal(store.admissionReservation('dot'),null,'re-subscribe must not preserve or transfer the reservation');
        const previous=answer(renewalPrevious), sibling=answer(renewalSibling);
        assert.equal(previous.start,'queued');
        assert.equal(previous.worker_state,'live');
        assert.equal(previous.reserved_until,undefined,'previous request must lose its old reserved-until');
        assert.equal(sibling.start,'queued');
        assert.equal(sibling.worker_state,'live');
        assert.equal(sibling.reserved_until,undefined,'sibling must not inherit the reservation');
      };
      // Negative control: the released-state oracle fails while the seeded reservation is preserved.
      assert.throws(assertReleased,{name:'AssertionError'});
      const principal=identity('dot');
      store.subscribe(subscriptionId('dot'),'http://127.0.0.1:1/hook','fixture-signing-value',
        new Date(now+60_000).toISOString(),principal.subject,'dot',principal);
      assertReleased();
      assert.deepEqual(project(renewalPeers[1],'lark'),heldPeer,'held peer forecast must stay isolated');
      assert.equal(store.laneState(identity('dot').subject,'dot').free_lanes,1);
      assert.equal(claim(renewalSibling,'dot').request_id,renewalSibling,'eligible same-worker work can use the released lane');
    } finally {
      for(const id of renewalPeers) store.cancel(id);
      store.clearBreak('lark');
    }
    store.cancel(renewalSibling);
    store.cancel(renewalPrevious);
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

const env={HOME:home,DALAN_HOME:home,DALAN_PORT:'0',DALAN_BIND_HOST:'127.0.0.1',
  DALAN_AUTH_MODE:'builtin',DALAN_TEST_OAUTH:'1',DALAN_LEGACY_PROFILE:'1',DALAN_ENABLE_WORKSPACE:'0',DOT_ACP_SOCKET:socket,DOT_ACP_SECRET_FILE:secretFile,
  DOT_ACP_STATE_DIR:join(home,'sessions'),DOT_ACP_HEARTBEAT_MS:'50'};
const serverEnv={...env,PATH:process.env.PATH};
let server,serverExited,adapter;
try {
  verifyReservationContention();
  execFileSync(process.execPath,[fileURLToPath(new URL('../bin/dalan.mjs',import.meta.url)),'init','--worker','dot','--public-url','http://127.0.0.1:4200'],{env,cwd:process.cwd(),stdio:'pipe'});
  await mkdir(data,{recursive:true});
  const store=new Store(dbPath);
  try {
    for(const id of ['admission_ahead_fixture','admission_censored_fixture','admission_finished_fixture',target]) {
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
    const {at: observedAt,ahead,...actual}=observed.admission ?? {};
    const {at: expectedAt,ahead:expectedAhead,...facts}=expected;
    assert.deepEqual(actual,facts);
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
    const {at: observedAt,ahead,...actual}=secondObserved.admission;
    const {at: expectedAt,ahead:expectedAhead,...facts}=expected;
    assert.deepEqual(actual,facts);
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
    for(const id of ['admission_later_ahead_one','admission_later_ahead_two']) {
      const work=payload(id);
      advanced.submit(work,{mode:'none'},'',`fixture-${id}`,false,null,'normal',null,work);
    }
  } finally { advanced.db.close(); }

  adapter=startAdapter(env,home);
  await adapter.init();
  await adapter.loadSession(sessionId,home);
  const resumed=adapter.prompt(sessionId,'Continue where you left off.');
  await until(()=>adapter.rawText('agent_message_chunk').includes(`Work ${target}: re-attached.`),'resumed queued work',()=>adapter.stderr());
  const resumedLine=adapter.rawText('agent_message_chunk').split('\n').find(v=>v.startsWith(`Work ${target}: re-attached.`));
  assert.ok(resumedLine.includes('3 jobs ahead'),`resume kept stale queue admission: ${resumedLine}`);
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
