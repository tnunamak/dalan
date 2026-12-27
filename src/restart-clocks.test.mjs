import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {markSeen,watchTick} from './worker-rhythm.mjs';

// The clocks of a job stand still while Dalan is away for a restart or an update.
const LEASE=600000,START=Date.parse('2026-12-01T12:00:00Z'),iso=ms=>new Date(ms).toISOString();
function fixture(t,limits={}) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'restart-clocks-'));
  const clock={now:START}, opened=[];
  const open=()=>{
    opened.at(-1)?.db.close();
    const store=new Store(path.join(home,'bridge.db'),{now:()=>clock.now,limits:{leaseMs:LEASE,...limits}});
    opened.push(store);
    return store;
  };
  t.after(()=>{opened.at(-1)?.db.close();fs.rmSync(home,{recursive:true,force:true});});
  const job=(store,id,leaseMs=LEASE)=>{
    store.submit({schema_version:1,request_id:id,brief:'fixture',inputs:[],expected_output:'result',execution_scope:'read-only'},{mode:'none'},null,'owner');
    return store.claim(id,'worker','subject',9,null,'dot',null,leaseMs);
  };
  const row=(store,id)=>store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
  return {clock,open,job,row};
}

test('a lease ends later by exactly the time away, once',t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();
  watchTick(store.db,clock.now);
  job(store,'req_a');
  clock.now+=60000; markSeen(store.db,clock.now);
  clock.now+=95000; store=open();
  assert.deepEqual(store.creditAbsence(),{away_ms:95000,claims:1});
  assert.equal(row(store,'req_a').lease_deadline_at,iso(START+LEASE+95000));
  assert.deepEqual(store.creditAbsence(),{away_ms:0,claims:0},'the same absence is not added twice');
  // The time in which a new version runs but takes no call yet is a second absence.
  clock.now+=20000;
  assert.equal(store.creditAbsence().away_ms,20000);
  assert.equal(row(store,'req_a').lease_deadline_at,iso(START+LEASE+115000));
});

test('a long absence never gives more than one full lease, and an ended lease gets nothing',t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();
  watchTick(store.db,clock.now);
  job(store,'req_long'); job(store,'req_ended',1000);
  clock.now+=2000; markSeen(store.db,clock.now);
  clock.now+=5*LEASE; store=open();
  store.creditAbsence();
  assert.equal(row(store,'req_long').lease_deadline_at,iso(clock.now+LEASE-2000),'what was left before is left again');
  assert.equal(row(store,'req_ended').lease_deadline_at,iso(START+1000));
  assert.equal(watchTick(store.db,clock.now),clock.now,'a long absence still breaks the watch over the workers');
});

test('without a mark at the stop, the last saved look counts, and no job gets more than its lease',t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();
  watchTick(store.db,clock.now);
  clock.now+=120000; job(store,'req_crash');
  clock.now+=10000; store=open();
  store.creditAbsence();
  assert.equal(row(store,'req_crash').lease_deadline_at,iso(clock.now+LEASE));
});

test('a run limit moves with the lease, and the start window waits too',t=>{
  const {clock,open,job,row}=fixture(t,{workerStartWindowMs:{dot:60000}});
  let store=open();
  watchTick(store.db,clock.now);
  job(store,'req_run'); job(store,'req_window');
  store.db.prepare('UPDATE claims SET run_timeout_ms=? WHERE request_id=?').run(LEASE,'req_run');
  clock.now+=30000; markSeen(store.db,clock.now);
  clock.now+=90000; store=open(); store.creditAbsence();
  assert.equal(row(store,'req_run').run_timeout_ms,LEASE+90000);
  assert.equal(store.claimUnworked(row(store,'req_window')),false,'30 s of a 60 s window were used');
  clock.now+=30000;
  assert.equal(store.claimUnworked(row(store,'req_window')),true);
});

test('the start window counts every absence, also the ones before an earlier restart',t=>{
  const {clock,open,job,row}=fixture(t,{workerStartWindowMs:{dot:60000}});
  let store=open();
  watchTick(store.db,clock.now); job(store,'req_twice');
  clock.now+=10000; markSeen(store.db,clock.now);
  clock.now+=300000; store=open(); store.creditAbsence();
  clock.now+=10000; markSeen(store.db,clock.now);
  clock.now+=5000; store=open(); store.creditAbsence();
  assert.equal(store.absentSince(START),305000);
  clock.now+=39000;
  assert.equal(store.claimUnworked(row(store,'req_twice')),false,'59 s of a 60 s window were used');
  clock.now+=1000;
  assert.equal(store.claimUnworked(row(store,'req_twice')),true);
});

test('a Dalan that keeps crashing cannot hold a claim forever',t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();
  watchTick(store.db,clock.now); job(store,'req_loop');
  // No mark at the stop, and each run ends before the next look is saved: all of the time looks like an absence.
  for(let i=0;i<20;i++) { clock.now+=120000; store=open(); store.creditAbsence(); }
  assert.equal(row(store,'req_loop').lease_deadline_at,iso(START+2*LEASE),'its lease, and one more in all');
  assert.equal(store.leaseExpired(row(store,'req_loop')),true);
  // A claim made later has its own allowance.
  job(store,'req_new'); clock.now+=5000; store=open(); store.creditAbsence();
  assert.equal(row(store,'req_new').lease_deadline_at,iso(clock.now+LEASE));
});

test('a claim that a promised heartbeat made 30 minutes long has 30 minutes of allowance',t=>{
  const MIN=60000,{clock,open,job,row}=fixture(t,{leaseMs:60*MIN,workerClaimSilenceMs:{dot:30*MIN}});
  let store=open();
  watchTick(store.db,clock.now); job(store,'req_beat',store.promisedHeartbeatLeaseMs('dot',MIN));
  assert.equal(row(store,'req_beat').lease_ms,30*MIN);
  for(let i=0;i<40;i++) { clock.now+=2*MIN; store=open(); store.creditAbsence(); }
  assert.equal(store.absentSince(START)>=30*MIN,true);
  assert.equal(row(store,'req_beat').lease_deadline_at,iso(START+60*MIN));
});

test('a never-started handoff has a fixed window after repeated crashes',t=>{
  const {clock,open,job,row}=fixture(t);let store=open();
  watchTick(store.db,clock.now);job(store,'req_handoff');
  store.inTransaction(()=>store.setClaimDeadlineInTransaction('req_handoff',LEASE,null,90000));
  for(let i=0;i<20;i++){clock.now+=60000;store=open();store.creditAbsence();}
  assert.equal(row(store,'req_handoff').lease_deadline_at,iso(START+180000));
});

test('genuinely renewed work keeps its lease through five four-minute restarts',t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();watchTick(store.db,clock.now);
  const id='req_working',grant=job(store,id);
  for(let i=0;i<5;i++) {
    clock.now+=60_000;
    store.progress(id,grant.claim_id,`Finished a distinct portion of the work ${i}`,'subject');
    const renewed=row(store,id).lease_deadline_at;
    markSeen(store.db,clock.now);
    clock.now+=240_000;store=open();
    const receipt=store.creditAbsence();
    assert.equal(row(store,id).lease_deadline_at,iso(Date.parse(renewed)+240_000),`restart ${i+1} did not credit four minutes`);
    assert.equal(receipt.claims,1);
    assert.equal(store.leaseExpired(row(store,id)),false);
    assert.deepEqual(store.creditAbsence(),{away_ms:0,claims:0},'restart credit is not a second renewal');
  }
});

test('passive observations and repeated progress do not replenish the restart allowance',t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();watchTick(store.db,clock.now);
  const id='req_passive',grant=job(store,id);
  clock.now+=60_000;
  store.progress(id,grant.claim_id,'One substantive observation','subject');
  const renewal=clock.now;
  markSeen(store.db,clock.now);
  clock.now+=LEASE;store=open();store.creditAbsence();
  const credited=row(store,id).lease_deadline_at;
  clock.now+=1000;
  store.touchClaim(id,grant.claim_id,'subject','dot');
  store.progress(id,grant.claim_id,'One substantive observation','subject');
  assert.equal(row(store,id).lease_deadline_at,credited,'a touch and a duplicate do not extend the lease');
  assert.equal(row(store,id).lease_renewed_at,iso(renewal));
  markSeen(store.db,clock.now);
  clock.now+=60_000;store=open();store.creditAbsence();
  assert.equal(row(store,id).lease_deadline_at,credited,'the previous genuine renewal spent its allowance');
});

for(const version of [92,93])test(`schema ${version} without renewal column migrates null and preserves legacy credit`,t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();watchTick(store.db,clock.now);const id='req_legacy',grant=job(store,id);
  // Represent an older writer's claim and the absence of the new additive field.
  if(store.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='lease_renewed_at'").get())
    store.db.exec('ALTER TABLE claims DROP COLUMN lease_renewed_at');
  if(version===92)store.db.exec('DROP TABLE IF EXISTS finish_continuations');
  store.db.exec(`PRAGMA user_version=${version}`);
  store=open();
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,93);
  assert.ok(store.db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='lease_renewed_at'").get());
  assert.equal(row(store,id).lease_renewed_at,null);
  // Legacy rows keep the existing one-full-lease lifetime allowance.
  for(let i=0;i<20;i++){clock.now+=120_000;store=open();store.creditAbsence();}
  assert.equal(row(store,id).lease_deadline_at,iso(START+2*LEASE));
  assert.equal(store.leaseExpired(row(store,id)),true);
  assert.equal(row(store,id).lease_renewed_at,null);
  assert.equal(grant.claim_id,row(store,id).claim_id);
});

test('a successor grant has its own restart allowance and no new public claim field',t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();watchTick(store.db,clock.now);
  const id='req_successor',prior=job(store,id);
  clock.now+=60_000;store.progress(id,prior.claim_id,'Substantive work','subject');
  markSeen(store.db,clock.now);
  clock.now+=LEASE;store=open();store.creditAbsence();
  store.releaseWorkerClaim(id,prior.claim_id,prior.epoch,'Done for now.',{subject:'subject',worker:'dot'});
  clock.now+=LEASE+1000;markSeen(store.db,clock.now); // let the prior holder's real handback hold end
  const next=store.claim(id,'new-worker','other-subject',9,null,'dot','new-acquisition',LEASE);
  const at=clock.now;assert.notEqual(next.claim_id,prior.claim_id);assert.equal(next.epoch,prior.epoch+1);
  assert.equal(row(store,id).lease_renewed_at,iso(at));
  assert.equal(Object.hasOwn(store.get(id).claim,'lease_renewed_at'),false);
  markSeen(store.db,clock.now);clock.now+=60_000;store=open();store.creditAbsence();
  assert.equal(row(store,id).lease_deadline_at,iso(at+LEASE+60_000));
});

test('a pending handoff does not renew until it actually starts working',t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();watchTick(store.db,clock.now);
  const id='req_start',grant=job(store,id);
  store.inTransaction(()=>store.setClaimDeadlineInTransaction(id,LEASE,null,90000));
  clock.now+=10_000;store.touchClaim(id,grant.claim_id,'subject','dot');
  assert.equal(row(store,id).lease_renewed_at,iso(START));
  assert.equal(store.inTransaction(()=>store.startHandoff(row(store,id))),true);
  assert.equal(row(store,id).lease_renewed_at,iso(clock.now));
  assert.equal(row(store,id).lease_deadline_at,iso(clock.now+LEASE));
});

test('work at a fixed run deadline which cannot extend its lease does not reset credit',t=>{
  const {clock,open,job,row}=fixture(t);
  let store=open();watchTick(store.db,clock.now);
  const id='req_fixed',grant=job(store,id);
  store.inTransaction(()=>store.setClaimDeadlineInTransaction(id,LEASE,LEASE));
  clock.now+=60_000;
  store.progress(id,grant.claim_id,'Substantive work at a hard cap','subject');
  assert.equal(row(store,id).lease_deadline_at,iso(START+LEASE));
  assert.equal(row(store,id).lease_renewed_at,iso(START));
});
