#!/usr/bin/env node
// Per-claimant claim capacity: each subject counts only its own active claims; status keeps the global count.
import assert from 'node:assert/strict';
import { cpuSamples } from './lib/test-cpu-samples.mjs';
import fs, { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, countReserveIdleMinutes, loadRedeliveryLimits } from '../src/store.mjs';
import { parseWorkers } from '../src/workers.mjs';
// The go-live switch is read at call time (w1Live). The proofs above assert W1 caps and order, so they run with it on; the block at the
// end runs with it off, and the switch is put back as it was.
const w1Before=process.env.DALAN_W1_LIVE;
const setW1=on=>{ if(on) process.env.DALAN_W1_LIVE='1'; else delete process.env.DALAN_W1_LIVE; };
setW1(true);

const MIN=60000, LEASE=60*MIN, CAP=2, dir=mkdtempSync(join(tmpdir(),'dalan-bridge-claim-capacity-'));
let now=Date.parse('2026-10-08T00:00:00.000Z');
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:LEASE};
const open=(name,options={})=>new Store(join(dir,`${name}.db`),{now:()=>now,random:()=>0.5,capacity:CAP,limits,...options});
const payload=id=>({schema_version:1,request_id:id,brief:`capacity ${id}`,inputs:[],expected_output:'one result',execution_scope:'read-only'});
const submit=(s,...ids)=>{for(const id of ids){s.submit(payload(id),'thread_fake','env_fake','owner');s.db.prepare("UPDATE notifications SET state='delivered' WHERE request_id=?").run(id);}};
const submitWaiting=(s,id,a=payload(id))=>s.submit(a,'thread_fake','env_fake','owner',false,null,'normal',null,
  a,null,undefined,null,'host',null,null,null,null,null,null,null,null,null,null,true);
const klass=(s,id)=>s.liveness().items.find(i=>i.request_id===id)?.class;
const pass=message=>console.log(`PASS ${message}`);

// Keep the previous bucket scan as an oracle for randomized interval histories.
const oldIdleMinutes=(start,now,cap,claims,waits)=>{
  let idle=0;
  for(let k=0;k<Math.max(0,Math.floor((now-start)/MIN));k++) {
    const t=start+k*MIN;
    let live=0;
    for(const [s,e] of claims) if(s<=t&&t<e&&++live>=cap) break;
    if(live>=cap||waits.some(([s,e])=>s<=t&&t<e)) continue;
    idle++;
  }
  return idle;
};
{
  let seed=0x71c0ffee;
  const random=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/0x100000000;};
  for(let test=0;test<200;test++) {
    const start=Date.parse('2026-10-08T00:00:00.000Z')+Math.floor(random()*MIN);
    const now=start+Math.floor(random()*181)*MIN+Math.floor(random()*MIN);
    const intervals=()=>Array.from({length:Math.floor(random()*61)},()=>{
      const a=start-MIN+Math.floor(random()*((now-start)+2*MIN));
      const b=a+Math.floor(random()*121)*MIN;
      return [a,b];
    });
    const claims=intervals(), waits=intervals(), cap=1+Math.floor(random()*12);
    assert.equal(countReserveIdleMinutes(start,now,cap,claims,waits),oldIdleMinutes(start,now,cap,claims,waits),`randomized interval case ${test}`);
  }
  pass('interval sweep matches the old bucket scan for 200 fixed-seed cases');

  const claims=Array.from({length:20000},(_,i)=>[i*1000,i*1000+45000]);
  const waits=Array.from({length:400},(_,i)=>[i*50000,i*50000+10000]);
  const run=()=>countReserveIdleMinutes(0,24*60*MIN,8,claims,waits);
  assert.equal(run(),oldIdleMinutes(0,24*60*MIN,8,claims,waits));
  const [elapsed]=cpuSamples([run]);
  assert.ok(elapsed<300,`20,000 intervals took ${elapsed.toFixed(1)} CPU ms, expected under 300 CPU ms`);
  pass(`20,000 claim intervals sweep in ${elapsed.toFixed(1)} CPU ms`);
}

try {
  {
    const s=open('subjects');
    submit(s,'a1','a2','a3','b1','b2','b3');
    // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; b1-b3 sit in their own profile so subject_b can claim them while a3 stays queued behind its cap.
    for(const id of ['b1','b2','b3'])s.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run('["w1-fixture-other"]',id);
    const a1=s.claim('a1','dot','subject_a',CAP,null,'dot','subject-a-run');s.claim('a2','dot','subject_a',CAP,null,'dot','subject-a-run');
    assert.throws(()=>s.claim('a3','dot','subject_a',CAP),/^Error: \{"error":"capacity_full"/,'same subject beyond its cap');
    s.claim('b1','other','subject_b',CAP);s.claim('b2','other','subject_b',CAP);
    assert.throws(()=>s.claim('b3','other','subject_b',CAP),/^Error: \{"error":"capacity_full"/);
    assert.equal(s.claim('a1','dot','subject_a',CAP,null,'dot','subject-a-run').claim_id,a1.claim_id,'retry at capacity must stay idempotent');
    const st=s.status();
    assert.equal(st.claimed_outer_count,4,'claimed_outer_count must stay the global total');
    assert.equal(st.max_claimed_outer_assignments,CAP);
    assert.deepEqual(st.priority_counts.normal,{queued:2,claimed:4});
    assert.equal(s.activeClaims('subject_a','dot').length,2);assert.equal(s.activeClaims('subject_b','dot').length,2);assert.equal(s.activeClaims('subject_c','dot').length,0);
    s.finish('a1',a1.claim_id,'completed','done','done','subject_a');
    assert.equal(s.claim('a3','dot','subject_a',CAP).duplicate,false,'a finished claim frees the subject slot');
    s.db.close();
  }
  pass('two subjects each hold up to the cap; the same subject beyond it gets capacity_full; status keeps the global count');

  {
    const s=open('takeover');
    submit(s,'t_a','t_b1','t_b2');
    const held=s.claim('t_a','dot','subject_a',CAP);now+=1; // the taker's own claims outlive t_a's lease by 1 ms
    const b1=s.claim('t_b1','other','subject_b',CAP);s.claim('t_b2','other','subject_b',CAP);
    now+=LEASE-1;
    const before=JSON.stringify(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('t_a'));
    assert.throws(()=>s.claim('t_a','other','subject_b',CAP),/^Error: \{"error":"capacity_full"/,'takeover must respect the taker cap');
    assert.equal(JSON.stringify(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('t_a')),before,'refused takeover changed the claim');
    s.finish('t_b1',b1.claim_id,'completed','done','done','subject_b');
    const taken=s.claim('t_a','other','subject_b',CAP);
    assert.equal(taken.epoch,2);assert.notEqual(taken.claim_id,held.claim_id);
    assert.equal(s.activeClaims('subject_a','dot').length,0);assert.equal(s.activeClaims('subject_b','dot').length,2);
    s.db.close();
  }
  pass('takeover counts against the taker, not the previous holder');

  // at_capacity_healthy uses the subscribed subjects' own claims; one live subject behaves as before
  {
    const s=open('liveness');
    s.subscribe('sub_dot','http://127.0.0.1/hook','whsec_test',new Date(now+48*3600000).toISOString(),'subject_a');
    // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; submitted in claim order.
    submit(s,'l_a1','l_b1','l_b2','l_a2','l_q');
    s.claim('l_a1','dot','subject_a',CAP);s.claim('l_b1','other','subject_b',CAP);s.claim('l_b2','other','subject_b',CAP);
    s.recordWorkerCall('subject_a','list_pending');
    now+=25*MIN;s.recordWorkerCall('subject_a','get');
    assert.equal(s.status().claimed_outer_count,3);
    assert.equal(klass(s,'l_q'),'alive_not_claiming','another subject filling slots must not hide a worker with a free slot');
    s.claim('l_a2','dot','subject_a',CAP);
    assert.equal(klass(s,'l_q'),'at_capacity_healthy','one live subject at its cap is at capacity');
    assert.equal(s.reannounceQueued().announced,0,'re-announce while the worker is at capacity');
    s.subscribe('sub_other','http://127.0.0.1/hook2','whsec_test',new Date(now+48*3600000).toISOString(),'subject_c');
    assert.notEqual(klass(s,'l_q'),'at_capacity_healthy','a second live subject with free slots is not at capacity');
    s.db.close();
  }
  pass('at_capacity_healthy counts each subscribed subject against its own cap; one live subject behaves as before');

  // A finished legacy claim cannot select the old subject lane after new claims use worker lanes.
  {
    const s=open('profile-change');submit(s,'old','new','queued');
    const old=s.claim('old','dot','subject_a',CAP);s.finish('old',old.claim_id,'completed','done','done','subject_a');
    now+=MIN;
    s.workers=parseWorkers({workers:{dot:{connections:[{issuer:'issuer',subject:'subject_a',client_id:'client'}]}}});
    s.claim('new','dot','subject_a',1);
    assert.equal(s.db.prepare("SELECT lane_key FROM claims WHERE request_id='old'").get().lane_key,'subject_a');
    assert.equal(s.activeClaims('subject_a','dot').length,1);
    assert.equal(s.laneState('subject_a','dot',6,1).free_lanes,0);
    s.db.close();
  }
  pass('finished subject lanes keep their attribution and do not override current worker lane hints');

  {
    const file=join(dir,'named-cap.json');
    for(const invalid of [null,[],{dot:-1},{dot:11},{dot:1.5},{dot:'1'},{'Bad Worker':1}]) {
      writeFileSync(file,JSON.stringify({worker_max_claims:invalid}),{mode:0o600}); chmodSync(file,0o600);
      assert.throws(()=>loadRedeliveryLimits(file),/invalid worker_max_claims/);
    }
    // Row fxl-f3-config-migrations-v2: explicit claim caps including zero stay enforced; a negative one is still refused.
    writeFileSync(file,JSON.stringify({worker_max_claims:{dot:0}}),{mode:0o600}); chmodSync(file,0o600);
    assert.deepEqual(loadRedeliveryLimits(file).workerMaxClaims,{dot:0});
    writeFileSync(file,JSON.stringify({worker_max_claims:{dot:1}}),{mode:0o600}); chmodSync(file,0o600);
    const workerMaxClaims=loadRedeliveryLimits(file).workerMaxClaims;
    assert.deepEqual(workerMaxClaims,{dot:1});
    const s=open('named-cap');
    s.limits={...s.limits,workerMaxClaims};
    s.subscribe('sub_cap','http://127.0.0.1/hook','whsec_test',new Date(now+48*3600000).toISOString(),'subject_a');
    submit(s,'nc_first','nc_second');
    const capClaim=s.claim('nc_first','holder-a','subject_a',CAP,null,'dot','named-original');
    assert.equal(s.claim('nc_first','holder-a','subject_a',CAP,null,'dot','named-original').claim_id,capClaim.claim_id);
    assert.throws(()=>s.claim('nc_second','holder-b','subject_b',CAP),err=>{
      const refusal=JSON.parse(err.message);
      return refusal.error==='capacity_full'&&refusal.worker==='dot';
    },'the named cap covers different principals using the same worker');
    assert.equal(s.laneState('subject_b','dot',6,CAP).free_lanes,0);
    assert.equal(s.laneState('subject_b','dot',6,CAP).worker_max_claims,1);
    assert.equal(s.status().by_worker.dot.capacity.worker_max_claims,1);
    assert.equal(s.status().by_worker.dot.capacity.free_lanes,0);
    assert.deepEqual(s.nextQueued(s.laneState('subject_b','dot',6,CAP).free_lanes,null,'dot',{applyHint:false}),{});
    s.finish('nc_first',capClaim.claim_id,'completed','done','done','subject_a');
    const next=s.nextQueued(s.laneState('subject_b','dot',6,CAP).free_lanes,null,'dot',{applyHint:false}).next_queued;
    assert.deepEqual(next.map(job=>job.request_id),['nc_second']);
    s.claim(next[0].request_id,'holder-b','subject_b',CAP,null,'dot','handoff-fixture');
    assert.equal(s.laneState('subject_b','dot',6,CAP).free_lanes,0);
    assert.equal(s.laneState('subject_b','other',6,CAP).free_lanes,CAP);
    assert.equal(s.laneState('subject_b','other',6,CAP).worker_max_claims,undefined);
    s.db.close();
  }
  pass('named caps span principals, release at finish, and limit bridge handoff picks without changing another worker');

  {
    const file=join(dir,'measured-cap.json');
    writeFileSync(file,JSON.stringify({worker_max_claims:{muse:3}}),{mode:0o600});
    chmodSync(file,0o600);
    const settings=loadRedeliveryLimits(file);
    const unspecified=loadRedeliveryLimits(join(dir,'no-measured-cap.json'));
    assert.equal(unspecified.workerMaxClaims?.muse,undefined,'unconfigured workers retain current capacity');
    const workers=parseWorkers({workers:{muse:{connections:[
      {issuer:'https://fixture.invalid',subject:'measured-muse',client_id:'fixture-client'},
    ]}}});
    const s=open('measured-muse',{capacity:8,limits:{...settings,laneCapacity:8},workers});
    try {
      for(const id of ['measured-one','measured-two','measured-three','measured-four']) {
        const work=payload(id);
        s.submit(work,{mode:'none'},'','owner',false,null,'normal',null,work,null,'muse');
      }
      const room=()=>s.batchClaimRoom('measured-muse','muse',8,8);
      assert.equal(room().ready.length,4);
      assert.equal(room().available,3);
      const first=s.claim('measured-one','first','measured-muse',8,null,'muse','first-acquisition');
      s.claim('measured-two','second','measured-muse',8,null,'muse');
      s.claim('measured-three','third','measured-muse',8,null,'muse');
      assert.equal(room().available,0);
      assert.throws(()=>s.claim('measured-four','fourth','measured-muse',8,null,'muse'),
        error=>JSON.parse(error.message).error==='capacity_full');
      assert.equal(s.claim('measured-one','first','measured-muse',8,null,'muse','first-acquisition').claim_id,
        first.claim_id,'exact retries survive a full measured ceiling');
      s.finish('measured-one',first.claim_id,'completed','done','done','measured-muse',null,'muse');
      assert.equal(room().available,1);
    } finally { s.db.close(); }
  }
  pass('an operator-configured measured ceiling bounds offers and new grants without changing implicit defaults');

  // Isolated policy: count worker lanes, not principals or the candidate itself.
  {
    let cap=1, occupied=0, reservation=null;
    const fixture=Object.assign(Object.create(Store.prototype),{
      db:{isTransaction:true},
      workerMaxClaims(worker) { assert.equal(worker,'fixture'); return cap; },
      admissionReservation(worker) { assert.equal(worker,'fixture'); return reservation; },
      workerOccupiedClaims(worker,except) {
        assert.equal(worker,'fixture');
        assert.equal(except,'fixture-job');
        return occupied;
      },
      cancelledPlaces:()=>'',
    });
    const enforce=()=>Store.prototype.assertWorkerClaimSlot.call(fixture,'fixture','fixture-job');
    assert.doesNotThrow(enforce);
    reservation={request_id:'other-fixture-job'};
    assert.throws(enforce,error=>JSON.parse(error.message).error==='capacity_full');
    reservation={request_id:'fixture-job'};
    assert.doesNotThrow(enforce);
    occupied=1;
    assert.throws(enforce,error=>JSON.parse(error.message).error==='capacity_full');
    cap=null;
    assert.doesNotThrow(enforce);
    fixture.db.isTransaction=false;
    assert.throws(enforce,/transaction_required/);
  }

  // Exercise the named cap through actual grant transitions and a fake clock.
  {
    const full=err=>{ try { const r=JSON.parse(err.message); return r.error==='capacity_full'&&r.worker==='dot'; } catch { return false; } };
    const grant=(s,id,subject,run)=>s.claim(id,subject,subject,CAP,null,'dot',run);
    for(const mode of ['resume','regrant']) {
      const s=open('named-'+mode,{resumeIdleMs:MIN});
      try {
        s.limits={...s.limits,workerMaxClaims:{dot:1}};
        submit(s,'expired_a','occupying_b','waiting_c');
        const a=grant(s,'expired_a','subject_a','original-a');
        const retry=grant(s,'expired_a','subject_a','original-a');
        assert.equal(retry.duplicate,true);
        assert.equal(retry.claim_id,a.claim_id);
        assert.equal(retry.epoch,a.epoch);
        assert.equal(s.liveWorkerClaims('dot'),1);
        assert.throws(()=>grant(s,'occupying_b','subject_b','before-expiry'),full);
        assert.equal(s.laneState('subject_b','dot',6,CAP).free_lanes,0);
        now+=LEASE+1;
        const b=grant(s,'occupying_b','subject_b','original-b');
        assert.equal(s.liveWorkerClaims('dot'),1,'expiry released the lane once');
        assert.throws(()=>grant(s,'waiting_c','subject_c','when-b-occupies'),full);
        const current=()=>s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('expired_a');
        const before=current();
        const reactivate=mode==='resume'?()=>s.resume('expired_a','subject_a'):
          ()=>grant(s,'expired_a','subject_a','new-a');
        assert.throws(reactivate,full,mode+' cannot overfill the named worker cap');
        assert.deepEqual(current(),before,mode+' refusal must not mutate the old grant');
        assert.equal(s.liveWorkerClaims('dot'),1,mode+' refusal must leave the occupant holding the slot');
        s.finish('occupying_b',b.claim_id,'completed','done','done','subject_b');
        {
          // v3 W1.1 (lines 191, 193; audit ruling): the expired grant used up its queue position, so its rotation (the claim route) or
          // its Store.resume (W1-08 gap C) takes a new tail sequence and the older waiting job is served first.
          assert.equal(JSON.parse((()=>{ try { reactivate(); } catch(error) { return error.message; } return '{}'; })()).error,'allocation_order');
          assert.deepEqual(current(),before,'a chooser refusal must not mutate the old grant');
          const c=grant(s,'waiting_c','subject_c','served-first');
          s.finish('waiting_c',c.claim_id,'completed','done','done','subject_c');
        }
        const renewed=reactivate();
        assert.equal(renewed.epoch,a.epoch+1);
        if(mode==='regrant') assert.equal(renewed.resumed,true,'exercise rotateIdleClaim, not plain reclaim');
        assert.notEqual(renewed.claim_id,a.claim_id);
        assert.equal(s.liveWorkerClaims('dot'),1);
        if(mode==='resume') { submit(s,'waiting_d'); assert.throws(()=>grant(s,'waiting_d','subject_c','when-a-occupies'),full); }
        s.finish('expired_a',renewed.claim_id,'completed','done','done','subject_a');
        assert.equal(s.liveWorkerClaims('dot'),0);
        assert.equal(s.laneState('subject_c','dot',6,CAP).free_lanes,1,'finish frees exactly one lane');
      } finally { s.db.close(); }
    }
  }

  // The operator sees the same gap as the claimant and sees old skip marks as history in modern mode.
  {
    const identity={issuer:'https://fixture.invalid',subject:'fixture worker',client_id:'fixture client'};
    const workers=parseWorkers({workers:{muse:{connections:[identity]}}});
    const s=new Store(':memory:',{now:()=>now,workers,capacity:3});
    try {
      s.limits={...s.limits,workerClaimMinGapMs:{muse:60_000},workerMaxClaims:{muse:8}};
      const held='req_ready_claim', skipped='req_skipped_claim';
      s.subscribe('fixture-subscription','http://127.0.0.1:1/hook','local fixture material',
        new Date(now+60_000).toISOString(),identity.subject,'muse',identity);
      for(const id of [held,skipped]) {
        const work={schema_version:1,request_id:id,brief:'fixture',inputs:[],expected_output:'test',execution_scope:'read-only'};
        s.submit(work,{mode:'none'},'','owner',false,null,'normal',null,work,null,'muse');
      }
      s.db.prepare('UPDATE assignments SET skipped_at=?,passed_over=3 WHERE request_id=?')
        .run(new Date(now-7*3_600_000).toISOString(),skipped);
      const grant=s.claim(held,'fixture',identity.subject,3,null,'muse');
      const status=s.status().dispatch.by_worker.muse;
      assert.equal(status.free_lanes,2);
      assert.equal(status.free_lanes_for_callers,0);
      assert.equal(s.batchClaimRoom(identity.subject,'muse',3,3).available,0);
      assert.throws(()=>s.claim(skipped,'fixture',identity.subject,3,null,'muse'),/claim_throttled/);
      assert.deepEqual(s.listPending('muse',{batch:true}).map(row=>row.request_id),[skipped]);
      assert.equal(status.queued_live,1);
      assert.equal(status.oldest_unclaimed_request_id,skipped);
      assert.deepEqual(s.sweepSkipped(),[]);
      s.finish(held,grant.claim_id,'completed','done','done',identity.subject,null,'muse');
      assert.equal(s.status().dispatch.by_worker.muse.free_lanes_for_callers,1);
      assert.ok(s.claim(skipped,'fixture',identity.subject,3,null,'muse').claim_id);
      console.log('PASS gap-limited caller capacity and historical skip marks match modern claim behavior');
    } finally {s.db.close();}
  }

  // BEGIN caller reserve fixture
  // These cases exercise aggregate capacity, not the unstarted-grant cap.
  // Record inert successful work on the exact grant before filling another lane.
  const startedGrant=(store,worker)=>id=>{
    const held=store.claim(id,'fixture-worker','fixture-subject',8,null,worker,'fixture-run');
    assert.equal(store.recordSuccessfulClaimWork(id,held.claim_id,'fixture-subject',worker),true,'fixture grant must have successful work evidence');
    return held;
  };
  for (const named of [true,false]) {
    const s=new Store(join(dir,`caller-reserve-${named}.db`),{now:()=>now,capacity:8,limits:{...limits,laneCapacity:8}});
    const [worker]=s.workers.workers.keys();
    s.limits={...s.limits,workerCallerReserve:{[worker]:2},...(named?{workerMaxClaims:{[worker]:8}}:{})};
    const invalid=join(dir,'invalid-reserve.json');
    writeFileSync(invalid,JSON.stringify({worker_caller_reserve:{[worker]:10}}),{mode:0o600});
    assert.throws(()=>loadRedeliveryLimits(invalid),/invalid worker_caller_reserve/);
    const grant=startedGrant(s,worker);
    try {
      submit(s,'f1','f2','f3','f4','f5','f6','f7','f8');
      const ids=()=>s.listPending(worker).filter(x=>x.kind==='assignment').map(x=>x.request_id);
      const cap=()=>s.status().by_worker[worker].capacity;
      // No waiting caller queued: the reserve holds nothing back, so all 8 lanes are claimable by normal jobs.
      assert.equal(cap().caller_reserve,2);
      const holds=['f1','f2','f3','f4','f5','f6'].map(grant);
      assert.ok(ids().includes('f7')&&ids().includes('f8'),'with no waiting caller, normal jobs may take the reserved lanes');
      grant('f7');
      grant('f8');
      assert.equal(cap().free_lanes_for_callers,0);
      // A waiting caller queued while every lane is busy: no normal job may take the next lane that frees; the caller gets it.
      submitWaiting(s,'c1');submit(s,'f9','f10');
      assert.deepEqual(ids().slice(0,1),['c1'],'the waiting caller is listed first');
      s.finish('f1',holds[0].claim_id,'completed','done','done','fixture-subject');
      assert.ok(!ids().includes('f9'),'the freed lane is held for the waiting caller');
      assert.equal(s.listPending(worker,{batch:true,signalCount:true}),1);
      assert.equal(s.listPending(worker,{batch:true,signalCount:true,includeDeferred:true}),3,
        'queued eligibility includes ready work deferred by the reserve');
      assert.throws(()=>grant('f9'),/caller reserve/);
      grant('c1');
      // The caller is served: no waiting caller is left, so the next free lane goes to a normal job again.
      s.finish('f2',holds[1].claim_id,'completed','done','done','fixture-subject');
      assert.ok(ids().includes('f9'));
      grant('f9');
      // Two waiting callers hold two lanes (the reserve), not more.
      submitWaiting(s,'c2');submitWaiting(s,'c3');
      s.finish('f3',holds[2].claim_id,'completed','done','done','fixture-subject');
      s.finish('f4',holds[3].claim_id,'completed','done','done','fixture-subject');
      assert.equal(s.activeCallerReserve(worker),2);
      assert.ok(!ids().includes('f10'));
      assert.throws(()=>grant('f10'),/caller reserve/);
      grant('c2');grant('c3');
      // A caller that is already running holds a lane too: with it running and every lane busy, a second waiting caller still gets the next freed lane.
      const t=new Store(join(dir,`caller-reserve-running-${named}.db`),{now:()=>now,capacity:8,limits:{...limits,laneCapacity:8}});
      try {
        const [w2]=t.workers.workers.keys();
        t.limits={...t.limits,workerCallerReserve:{[w2]:2},...(named?{workerMaxClaims:{[w2]:8}}:{})};
        const g=startedGrant(t,w2);
        submitWaiting(t,'rc1');
        submit(t,'rn1','rn2','rn3','rn4','rn5','rn6','rn7','rn8');
        g('rc1');
        const rn=['rn1','rn2','rn3','rn4','rn5','rn6','rn7'].map(g);
        submitWaiting(t,'rc2');
        t.finish('rn1',rn[0].claim_id,'completed','done','done','fixture-subject');
        assert.throws(()=>g('rn8'),/caller reserve/,'a running caller holds a lane: the freed lane is not a normal job\'s');
        g('rc2');
      } finally {t.db.close();}
    } finally {s.db.close();}
  }
  // END caller reserve fixture

  {
    const s=open('caller-lease-requeue');
    try {
      const [worker]=s.workers.workers.keys();
      s.limits={...s.limits,workerCallerReserve:{[worker]:1},workerMaxClaims:{[worker]:CAP}};
      const grant=(id,acquisition,lease=LEASE)=>s.claim(id,'fixture-worker','fixture-subject',CAP,null,worker,acquisition,lease);
      const listed=()=>s.listPending(worker).map(item=>item.request_id);
      submitWaiting(s,'requeued');
      grant('requeued','original',MIN);
      now+=MIN+1;
      assert.deepEqual(s.sweepStaleLeases(),['requeued']);
      assert.equal(s.activeCallerReserve(worker),0);
      assert.equal(submitWaiting(s,'requeued').duplicate,true,'retry keeps the original waiting intent');
      submit(s,'running');
      // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the requeued job took a new tail sequence ahead of 'running', so move it to its own profile so 'running' can be claimed.
      s.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run('["w1-fixture-other"]','requeued');
      grant('running','running');
      const protocol={profile:'job-v0',source:'fixture',scope:'fixture',policy:'fixture',destination:'fixture',
        retain_until_ms:now+LEASE};
      submitWaiting(s,'protocol-caller',{...payload('protocol-caller'),protocol});
      assert.equal(s.activeCallerReserve(worker),1);
      assert.deepEqual(listed(),['protocol-caller']);
      assert.throws(()=>grant('requeued','next'),/caller reserve/);
      assert.ok(s.claim('protocol-caller','fixture-worker','fixture-subject',CAP,null,worker,'protocol',LEASE,
        {key:'claim',revision:1}).claim_id);
    } finally {s.db.close();}
  }
  pass('a lease-requeued caller cannot take a fresh protocol caller’s reserved lane');

  {
    const file=join(dir,'reserve-migration.db');
    let s=new Store(file);
    try {
      // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; 'claimed' is submitted first so it is the head when claimed.
      submitWaiting(s,'claimed');
      submitWaiting(s,'queued');
      s.claim('claimed','fixture-worker');
      submit(s,'normal');
      s.db.exec('ALTER TABLE assignments DROP COLUMN reserve_hold; PRAGMA user_version=75');
      s.settlement.drain();s.db.close();
      s=new Store(file);
      assert.deepEqual(s.db.prepare('SELECT reserve_hold FROM assignments ORDER BY request_id').all().map(row=>row.reserve_hold),
        [0,0,1],'only queued waiting callers receive a migrated hold');
    } finally {if(s.db.isOpen)s.db.close();}
  }

  // BEGIN reserve idle minutes fixture
  {
    // A worker with reserve 2 and no caller job for a simulated hour reports 60 idle minutes for that hour;
    // the same hour with a caller job waiting reports 0; a worker with reserve 0 has no field.
    const reserveIdle=(name,reserve)=>{
      const s=new Store(join(dir,`${name}.db`),{now:()=>now,capacity:8,limits:{...limits,laneCapacity:8}});
      const [worker]=s.workers.workers.keys();
      s.limits={...s.limits,workerCallerReserve:{[worker]:reserve}};
      return {s,worker,grant:startedGrant(s,worker),
        idle:()=>s.status().by_worker[worker].capacity.reserve_idle_minutes_24h};
    };
    {
      const {s,worker,grant}=reserveIdle('reserve-idle-cache',2);
      try {
        submit(s,'cache');grant('cache');
        const prepare=s.db.prepare.bind(s.db);let prepares=0;
        s.db.prepare=(...args)=>{prepares++;return prepare(...args);};
        s.reserveIdleMinutes24h(worker);
        assert.ok(prepares>0,'first reserve-idle call must read history');
        prepares=0;
        s.reserveIdleMinutes24h(worker);
        assert.equal(prepares,0,'cached reserve-idle call must issue no queries');
        now+=61*1000;prepares=0;
        s.reserveIdleMinutes24h(worker);
        assert.ok(prepares>0,'reserve-idle call after 61 seconds must recompute');
      } finally { s.db.close(); }
    }
    {
      const {s,grant,idle}=reserveIdle('reserve-idle',2);
      try {
        submit(s,'i1','i2','i3','i4','i5','i6');
        ['i1','i2','i3','i4','i5','i6'].forEach(grant);
        now+=60*MIN;
        assert.equal(idle(),60,'reserve 2 with no caller job for an hour reports 60 idle minutes');
      } finally { s.db.close(); }
    }
    {
      const {s,grant,idle}=reserveIdle('reserve-idle-waiting',2);
      try {
        submit(s,'w1','w2','w3','w4','w5','w6','wc1');
        s.db.prepare("UPDATE assignments SET caller_waiting=1 WHERE request_id='wc1'").run();
        ['w1','w2','w3','w4','w5','w6'].forEach(grant);
        now+=60*MIN;
        assert.equal(idle(),0,'reserve 2 with a caller job queued for the hour reports 0 idle minutes');
      } finally { s.db.close(); }
    }
    {
      const {s,grant,idle}=reserveIdle('reserve-idle-half',2);
      try {
        submit(s,'h1','h2','h3','h4','h5','h6');
        ['h1','h2','h3','h4','h5','h6'].forEach(grant);
        now+=30*MIN;
        submit(s,'hc1');
        s.db.prepare("UPDATE assignments SET caller_waiting=1 WHERE request_id='hc1'").run();
        now+=30*MIN;
        assert.equal(idle(),30,'a caller job queued for the second half of the hour leaves 30 idle minutes');
      } finally { s.db.close(); }
    }
    {
      const {s,grant,idle}=reserveIdle('reserve-idle-full',2);
      try {
        submit(s,'u1','u2','u3','u4','u5','u6','uc1','uc2');
        s.db.prepare("UPDATE assignments SET caller_waiting=1 WHERE request_id IN ('uc1','uc2')").run();
        ['u1','u2','u3','u4','u5','u6','uc1','uc2'].forEach(grant);
        now+=60*MIN;
        assert.equal(idle(),0,'all lanes held for the hour leaves no idle reserved minute');
      } finally { s.db.close(); }
    }
    {
      const {s,idle}=reserveIdle('reserve-idle-zero',0);
      try {
        assert.equal(idle(),undefined,'reserve 0 has no reserve_idle_minutes_24h field');
      } finally { s.db.close(); }
    }
  }
  // END reserve idle minutes fixture

  // W1 off (v3 W1.1 lines 191, 193 apply only when W1 is live): the same expired grant is resumed at once, though an older job waits.
  setW1(false);
  {
    const s=open('named-off',{resumeIdleMs:MIN});
    try {
      s.limits={...s.limits,workerMaxClaims:{dot:1}};
      submit(s,'off_a','off_b','off_waiting');
      const a=s.claim('off_a','subject_a','subject_a',CAP,null,'dot','off-original-a');
      now+=LEASE+1;
      const b=s.claim('off_b','subject_b','subject_b',CAP,null,'dot','off-original-b'); // takes the lane the expired grant released
      s.finish('off_b',b.claim_id,'completed','done','done','subject_b');
      const renewed=s.resume('off_a','subject_a');
      assert.equal(renewed.epoch,a.epoch+1,'resume is granted with no allocation_order while W1 is off');
      assert.equal(s.liveWorkerClaims('dot'),1);
    } finally { s.db.close(); }
  }
  pass('with W1 off a resume of an expired claim is not made to wait behind older jobs');

  console.log('PASS claim capacity test');
} catch(error) { console.error(`FAIL ${error.stack||error}`); process.exitCode=1; }
finally { if(w1Before===undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE=w1Before; rmSync(dir,{recursive:true,force:true}); }
