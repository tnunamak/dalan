import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {checkAlerts} from '../src/alerts.mjs';
import {parseWorkers} from '../src/workers.mjs';

// Row CS-49 (v3 Rv3-I): eligible queued work with no verified live subscription
// raises one alert per worker. Blocked work alone does not; a poll or lease does not clear it.
const at=ms=>new Date(ms).toISOString();
const conn=worker=>({issuer:'inert',subject:worker+'_subject',client_id:'fixture'});
const job=id=>({schema_version:1,request_id:id,brief:'Inert alert input',inputs:[],execution_scope:'read-only',expected_output:'one observation'});

function fixture(names) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-push-alert-'));
  let now=Date.parse('2026-12-14T00:00:00.000Z');
  const workers=parseWorkers({workers:Object.fromEntries(names.map(w=>[w,{connections:[conn(w)]}])),default_execution:'none'});
  const store=new Store(join(dir,'bridge.db'),{workers,now:()=>now});
  const h={store,
    get now(){return now;},advance:ms=>{now+=ms;},
    submit:(id,w)=>store.submit(job(id),{mode:'none'},null,'fixture owner',false,null,'normal',null,job(id),null,w),
    subscribe:(w,ms)=>store.subscribe('sub_'+w,'https://fixture.invalid/hook','inert fixture secret',at(now+ms),conn(w).subject,w,conn(w)),
    tick:()=>checkAlerts(store,()=>{},{alert:async()=>false}),
    active:()=>store.db.prepare("SELECT condition FROM alert_episodes WHERE active=1 AND condition LIKE 'worker_push_missing:%' ORDER BY condition").all().map(r=>r.condition),
    done:()=>{store.db.close();rmSync(dir,{recursive:true,force:true});}};
  return h;
}

test('expired subscription with eligible queued work alerts that worker only',async()=>{
  const h=fixture(['expired','live','blocked','idle']);
  try {
    h.submit('j_expired','expired');h.submit('j_live','live');
    h.subscribe('expired',1_000);h.subscribe('live',3_600_000);
    h.submit('j_blocked','blocked');
    h.store.db.prepare('INSERT INTO pr_claim_blocks VALUES(?,?,?,?)').run('j_blocked','pinned','observed',at(h.now));
    h.advance(2_000);
    await h.tick();
    assert.deepEqual(h.active(),['worker_push_missing:expired']);
    const status=h.store.status().by_worker;
    assert.equal(status.blocked.event_subscription.eligible_queued,0);
    assert.equal(status.live.event_subscription.state,'live_verified');
  } finally {h.done();}
});

test('a poll or a valid lease alone does not clear the alert; a verified subscription does',async()=>{
  const h=fixture(['w']);
  try {
    h.submit('j1','w');h.submit('j2','w');
    h.store.recordWorkerCall(conn('w').subject,'list_pending','w');
    await h.tick();
    assert.deepEqual(h.active(),['worker_push_missing:w'],'poll does not establish push');
    h.store.claim('j1','claimer',conn('w').subject,8,undefined,'w');
    await h.tick();
    assert.deepEqual(h.active(),['worker_push_missing:w'],'a lease on one job does not establish push for the other');
    h.subscribe('w',3_600_000);
    await h.tick();
    assert.deepEqual(h.active(),[],'verified live subscription clears it');
  } finally {h.done();}
});

test('a signal-poll worker with eligible queued work and no subscription alerts',async()=>{
  const h=fixture(['muse']);
  try {
    h.store.signalPollSubject=worker=>worker==='muse';
    h.submit('j1','muse');
    await h.tick();
    assert.equal(h.store.status().by_worker.muse.event_subscription.state,'signal_poll');
    assert.deepEqual(h.active(),['worker_push_missing:muse']);
  } finally {h.done();}
});

test('the alert clears when the queue empties',async()=>{
  const h=fixture(['w']);
  try {
    h.submit('j1','w');
    await h.tick();
    assert.deepEqual(h.active(),['worker_push_missing:w']);
    h.store.claim('j1','claimer',conn('w').subject,8,undefined,'w');
    await h.tick();
    assert.deepEqual(h.active(),[]);
  } finally {h.done();}
});
