import assert from 'node:assert/strict';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {dotLivenessPolicy,migrateDotLiveness,observeDotLiveness,dotLivenessInbox,beginDotLivenessAlert,settleDotLiveness} from './dot-liveness.mjs';
import {migrateDispatchDeadlines} from './dispatch-deadlines.mjs';
import {Store} from './store.mjs';
import {parseWorkers} from './workers.mjs';
import {routingPolicy} from './pull-queue.mjs';
import {inboxItem} from './inbox.mjs';
import {recentOwnerRequestIds} from './w2-owner-inbox.mjs';

const policy=dotLivenessPolicy({alternate_ms:60_000,requester_ms:120_000,owner_ms:180_000});
const start=Date.parse('2026-12-15T12:00:00Z');
const capacity={state:'known',free_lanes:1};
const setup=(t,path=':memory:')=>{
  let db=new DatabaseSync(path);migrateDispatchDeadlines(db);migrateDotLiveness(db);t.after(()=>db.close());
  const fixture={db,now:start,ready:true,alternate:'muse',capacity};
  fixture.restart=()=>{db.close(); fixture.db=db=new DatabaseSync(path);};
  fixture.run=(ms=0,options={})=>{
    fixture.now+=ms; db.exec('BEGIN IMMEDIATE');
    try{return observeDotLiveness({db,nowMs:()=>fixture.now},{policy,capacity:fixture.capacity,
      ready:new Set(['req_dot_alpha']),recheck:()=>({ready:fixture.ready,alternate:fixture.alternate}),...options});}
    finally{db.exec('COMMIT');}
  };
  fixture.last=()=>db.prepare('SELECT * FROM worker_liveness ORDER BY id DESC LIMIT 1').get();
  return fixture;
};
test('owner must opt in with three spaced thresholds',()=>{
  assert.equal(dotLivenessPolicy(undefined),null);
  assert.equal(dotLivenessPolicy(false),null);
  assert.throws(()=>dotLivenessPolicy({alternate_ms:90000,requester_ms:120000,owner_ms:180000}),/one minute/);
  assert.throws(()=>dotLivenessPolicy({alternate_ms:60000,requester_ms:120000,owner_ms:180000,unknown:true}),/invalid/);
});

test('observed alternates, inbox, one alert, then recovery',t=>{
  const f=setup(t),id='req_dot_alpha';
  assert.equal(f.run(),null);
  assert.equal(f.last().alternate_checked_ms,null);
  f.run(60_000);
  assert.equal(f.last().alternate,'muse');
  assert.equal(dotLivenessInbox(f.db,id),null);
  f.run(60_000);
  const notice=dotLivenessInbox(f.db,id);
  assert.deepEqual(notice,{kind:'dot_pickup_stall',at:new Date(f.now).toISOString(),continuity:'unknown_between_samples',alternate_offer:'muse'});
  assert.equal(inboxItem({request_id:id,status:'queued',inbox:{target_worker:'dot',dot_pickup_stall:notice}}).group,'dot_pickup_stall');
  const page=f.run(60_000);
  assert.equal(page.request_id,id);
  // Held back by the limit of the day: nothing was sent, so the next sample tries again.
  assert.equal(beginDotLivenessAlert(f.db,page),true);
  settleDotLiveness(f.db,page.id,false,true);
  assert.equal(f.last().alert_state,'reserved');
  assert.equal(f.run(60_000).id,page.id);
  // Inert receiver. A lost acknowledgement is not resent and is not accepted.
  assert.equal(beginDotLivenessAlert(f.db,page),true);
  settleDotLiveness(f.db,page.id,false);
  assert.equal(f.run(60_000),null);
  assert.equal(f.last().alert_state,'unconfirmed');
  f.run(60_000,{ready:new Set()});
  assert.equal(f.last().closure,'not_ready_on_observation');
  assert.equal(dotLivenessInbox(f.db,id),null);
  f.run(60_000);
  assert.notEqual(f.last().id,page.id);
});

test('an old queue age or missing sample cannot synthesize continuous free readiness',t=>{
  const f=setup(t);
  f.run();
  f.run(240_000);
  assert.equal(f.last().opened_ms,start+240_000);
  assert.equal(f.last().alternate_checked_ms,null);
  f.capacity={state:'unknown',free_lanes:null};
  f.run(60_000);
  assert.equal(f.last().closure,'capacity_unknown');
  assert.equal(f.last().requester_ms,null);
});

test('Store rechecks immutable alternate authority and the queued row at the rung',t=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-dot-liveness-'));
  const workers=parseWorkers({workers:{dot:{unmediated_effects:false},muse:{unmediated_effects:false}}},{builtin:true});
  let now=start,denied=false;
  const store=new Store(join(root,'bridge.db'),{workers,now:()=>now,admitPolicyWorker:worker=>{
    if(denied&&worker==='muse')throw new Error('fixture route revision changed');
  }});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  const id='req_dot_liveness', payload={schema_version:1,request_id:id,brief:'Fixture',inputs:[],expected_output:'One report',execution_scope:'read-only'};
  const routing=routingPolicy({version:1,allowed_workers:['dot','muse'],deadline_at:new Date(now+600_000).toISOString()},payload);
  store.pullQueue.submit(payload,payload,{delivery:{mode:'none'},execution:'worker',priority:'normal',consumer:'owner-digest'},routing,{},'fixture-owner');
  store.deadlineCapacity=()=>capacity;
  const advance=(ms=0)=>{now+=ms;return store.sweepDispatchDeadlines(policy);};
  advance(); advance(60_000); advance(60_000);
  const seen=store.ownerInbox(id).dot_pickup_stall;
  assert.equal(seen.alternate_offer,'muse');
  assert.ok(recentOwnerRequestIds(store.db,{sinceMs:start+60_000}).ids.includes(id));
  assert.equal(store.pullQueue.row(id).state,'queued','neither liveness nor inbox acquired the order');
  denied=true;
  assert.equal(store.dotLivenessRecheck(id,false).alternate,undefined);
  // Simulate a legitimate competing acquire winning between discovery and the liveness writer.
  const recheck=store.dotLivenessRecheck.bind(store);
  store.dotLivenessRecheck=(candidate,ordinary)=>{
    if(candidate===id&&now>=start+180_000)
      store.db.prepare("UPDATE policy_work_orders SET state='acquired' WHERE request_id=?").run(id);
    return recheck(candidate,ordinary);
  };
  assert.equal(advance(60_000),null);
  assert.equal(store.db.prepare('SELECT alert_state FROM worker_liveness').get().alert_state,null);
  assert.equal(dotLivenessInbox(store.db,id),null);
});

test('a page that the limit of the day holds back is tried until it goes out, and then once',async t=>{
  const {sendDotLivenessAlert}=await import('./alerts.mjs');
  const f=setup(t);
  f.run(); f.run(60_000); f.run(60_000);
  const page=f.run(60_000);
  const store={db:f.db,nowMs:()=>f.now,inTransaction:fn=>fn(),deadlineEligibility:()=>null,
    dotLivenessSnapshot:()=>({capacity:{state:'known',free_lanes:1},ready:new Set([page.request_id])})};
  // The ledger names the limit the first time, and says only 'suppressed' while it still holds.
  const answers=['suppressed:suppressed:attention_cap_routine','suppressed','suppressed'],keys=[];
  const send=async(title,message,key)=>{keys.push(key);const held=answers.shift();return held?{ok:false,disposition:held}:{ok:true,disposition:'host_accepted'};};
  let next=page;
  for(let i=0;i<3;i++) {
    await sendDotLivenessAlert(store,next,policy,send,()=>{});
    assert.equal(f.last().alert_state,'reserved');
    next=f.run(60_000);assert.equal(next.id,page.id);
  }
  await sendDotLivenessAlert(store,next,policy,send,()=>{});
  assert.equal(f.last().alert_state,'accepted');
  assert.equal(f.run(60_000),null);
  assert.equal(keys.length,4);assert.equal(new Set(keys).size,1);
});

test('a known pre-send loss of readiness or capacity closes the unsent episode',async t=>{
  const {sendDotLivenessAlert}=await import('./alerts.mjs');
  for(const noSlot of [false,true]){
    const f=setup(t);
    f.run(); f.run(60_000); f.run(60_000);
    const first=f.run(60_000);
    const store={db:f.db,nowMs:()=>f.now,inTransaction:fn=>fn(),deadlineEligibility:()=>null,
      dotLivenessSnapshot:()=>({capacity:{state:'known',free_lanes:noSlot?0:1},
        ready:new Set(noSlot?[first.request_id]:[])})};
    const sent=[];
    const send=async(...args)=>{sent.push(args);return {ok:false};};
    await sendDotLivenessAlert(store,first,policy,send,()=>{});
    assert.equal(sent.length,0);
    assert.equal(f.last().closure,noSlot?'no_free_lane_before_alert':'not_ready_before_alert');
    assert.equal(f.last().alert_state,'not_attempted');
    assert.equal(dotLivenessInbox(f.db,first.request_id),null);
    assert.equal(f.run(60_000),null);
    assert.notEqual(f.last().id,first.id);
    f.run(60_000); f.run(60_000);
    const next=f.run(60_000);
    store.dotLivenessSnapshot=()=>({capacity,ready:new Set([next.request_id])});
    let finish;
    const pending=sendDotLivenessAlert(store,next,policy,(...args)=>{
      sent.push(args);return new Promise(resolve=>{finish=resolve;});
    },()=>{});
    await sendDotLivenessAlert(store,next,policy,send,()=>{});
    finish({ok:false}); await pending;
    assert.equal(sent.length,1);
    assert.equal(f.last().alert_state,'unconfirmed');
    assert.equal(f.run(60_000),null);
  }
});

test('a failed pre-send observation is not an attempted delivery',async t=>{
  const {sendDotLivenessAlert}=await import('./alerts.mjs');
  const f=setup(t);
  f.run(); f.run(60_000); f.run(60_000);
  const page=f.run(60_000), logs=[];
  const store={db:f.db,nowMs:()=>f.now,inTransaction:fn=>fn(),deadlineEligibility:()=>null,
    dotLivenessSnapshot:()=>{throw new Error('fixture observation unavailable');}};
  await sendDotLivenessAlert(store,page,policy,async()=>assert.fail('must not send'),entry=>logs.push(entry));
  assert.equal(f.last().closure,'observation_failed_before_alert');
  assert.equal(f.last().alert_state,'not_attempted');
  assert.deepEqual(logs,[{kind:'dot_liveness_alert_recheck_failed'}]);
});

test('a delayed sample still advances at most one rung of the ladder',t=>{
  const f=setup(t);
  const tight=dotLivenessPolicy({alternate_ms:60_000,requester_ms:120_000,owner_ms:180_000});
  f.run(0,{policy:tight});
  f.run(59_000,{policy:tight}); // compatible sample just before the first rung
  assert.equal(f.run(70_000,{policy:tight}),null); // both first and second thresholds now due
  assert.equal(f.last().alternate_checked_ms,f.now);
  assert.equal(f.last().requester_ms,null);
  assert.equal(f.run(60_000,{policy:tight}),null); // requester gets its own sample, even with owner now due
  assert.equal(f.last().requester_ms,f.now);
  assert.equal(f.run(60_000,{policy:tight}).request_id,'req_dot_alpha');
});

test('restart recovers the exact unsent reservation but never replays an ambiguous send',async t=>{
  const {sendDotLivenessAlert}=await import('./alerts.mjs');
  const root=mkdtempSync(join(tmpdir(),'dalan-dot-reservation-'));
  const f=setup(t,join(root,'bridge.db'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  f.run(); f.run(60_000); f.run(60_000);
  const first=f.run(60_000);
  f.restart();
  const recovered=f.run(60_000);
  assert.deepEqual(recovered,{...first,observed_ms:240_000});
  let sends=0;
  const store={db:f.db,nowMs:()=>f.now,inTransaction:fn=>{
    f.db.exec('BEGIN IMMEDIATE');try{return fn();}finally{f.db.exec('COMMIT');}
  },deadlineEligibility:()=>null,
    dotLivenessSnapshot:()=>({capacity,ready:new Set([first.request_id])})};
  const send=async()=>{sends++;return {ok:false};};
  await sendDotLivenessAlert(store,recovered,policy,send,()=>{});
  await sendDotLivenessAlert(store,first,policy,send,()=>{});
  f.restart();
  assert.equal(f.last().alert_state,'unconfirmed');
  assert.equal(f.run(60_000),null);
  assert.equal(sends,1);
});

test('an invalid fresh observation closes an unsent reservation without changing its generation',t=>{
  const f=setup(t);
  f.run(); f.run(60_000); f.run(60_000);
  const page=f.run(60_000);
  f.ready=false;
  assert.equal(f.run(60_000),null);
  assert.equal(f.last().id,page.id);
  assert.equal(f.last().alert_state,'not_attempted');
  assert.equal(f.last().closure,'queue_changed_before_rung');
});

test('a job claimed and handed back between samples starts a new wait',t=>{
  const f=setup(t);
  f.run();f.run(60_000);f.run(60_000);
  f.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,closed_at,closed_reason) VALUES(?,'dot','fixture','known',?,1200000,?,'claimed')")
    .run('req_dot_alpha',new Date(start).toISOString(),new Date(f.now+1000).toISOString());
  assert.equal(f.run(60_000),null,'no page about the wait that just ended');
  assert.equal(f.last().opened_ms,f.now);
  f.run(60_000);f.run(60_000);
  assert.equal(f.run(60_000).observed_ms,180_000);
});

test('a definite refusal retries the alert, an uncertain answer never does',async t=>{
  const {sendDotLivenessAlert}=await import('./alerts.mjs');
  const f=setup(t);
  f.run();f.run(60_000);f.run(60_000);
  let page=f.run(60_000);
  const store={db:f.db,nowMs:()=>f.now,inTransaction:fn=>fn(),deadlineEligibility:()=>null,
    dotLivenessSnapshot:()=>({capacity,ready:new Set(['req_dot_alpha'])})};
  const keys=[];
  for(const disposition of ['rejected_before_accept','refused:retry_backoff','rejected_before_accept','uncertain']) {
    assert.ok(page,disposition);
    await sendDotLivenessAlert(store,page,policy,async(_title,_text,key)=>{keys.push(key);return {ok:false,disposition};},()=>{});
    page=f.run(60_000);
  }
  assert.equal(page,null);
  assert.equal(new Set(keys).size,1);
  assert.equal(f.last().alert_state,'unconfirmed');
});

test('when the receiver refused every try a fresh sequence of observations can alert again',async t=>{
  const {sendDotLivenessAlert}=await import('./alerts.mjs');
  const f=setup(t);
  f.run();f.run(60_000);f.run(60_000);
  const page=f.run(60_000);
  const store={db:f.db,nowMs:()=>f.now,inTransaction:fn=>fn(),deadlineEligibility:()=>null,
    dotLivenessSnapshot:()=>({capacity,ready:new Set([page.request_id])})};
  await sendDotLivenessAlert(store,page,policy,async()=>({ok:false,disposition:'refused:retry_attempts_exhausted'}),()=>{});
  for(let i=0;i<3;i++)assert.equal(f.run(60_000),null);
  const next=f.run(60_000);
  assert.ok(next);
  assert.notEqual(next.id,page.id);
});
