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
