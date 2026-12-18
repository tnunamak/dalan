
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {grantTransportSession,issueTransportSession,endTransportSession} from './transport-sessions.mjs';
import {evaluateClock} from './w4-clock.mjs';

const issuer={worker:'dot',subject:'local-principal'};
const clockStart=1_800_000_000_000;
const add=(s,id)=>s.submit({schema_version:1,request_id:id,brief:'W6 isolated session and clock fixture',inputs:[],expected_output:'one test report',execution_scope:'read-only'},'fixture-thread','fixture-environment','fixture-owner-'+id);
const issue=s=>issueTransportSession(s.db,issuer,new Date(s.nowMs()));
const end=(s,id)=>endTransportSession(s.db,id,issuer,new Date(s.nowMs()));

test('an observed session that ends before a fresh grant cannot start it',()=>{
  const s=new Store(':memory:',{now:()=>clockStart});
  try {
    add(s,'t10_late');
    add(s,'t10_other');
    const ended=issue(s), other=issue(s);
    assert.ok(end(s,ended).ended_at);
    assert.throws(()=>grantTransportSession.run(ended,()=>s.claim('t10_late','fixture-worker','local-principal',4)),
      error=>error.code==='transport_session_ended');
    assert.equal(s.get('t10_late').status,'queued');
    assert.ok(grantTransportSession.run(other,()=>s.claim('t10_other','fixture-worker','local-principal',4)).claim_id);
    assert.equal(s.get('t10_other').claim.transport_session_id,other);
  } finally { s.db.close(); }
});

test('after reopen an exact replay does not replace or close the issuing session or claim',()=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-w6-session-'));
  const open=()=>new Store(join(dir,'store.db'),{now:()=>clockStart});
  let s=open();
  try {
    const id='t10_replay';
    add(s,id);
    const args=[id,'fixture-worker','local-principal',4,null,'dot','replay-1'];
    const one=issue(s);
    const first=grantTransportSession.run(one,()=>s.claim(...args));
    s.db.close();
    s=open();
    const two=issue(s);
    assert.ok(end(s,one).ended_at);
    const replay=grantTransportSession.run(two,()=>s.claim(...args));
    assert.equal(replay.duplicate,true);
    assert.equal(replay.claim_id,first.claim_id);
    assert.equal(s.get(id).claim.transport_session_id,one);
    assert.ok(s.get(id).claim.transport_session_ended_at);
    assert.equal(s.get(id).status,'claimed');
    assert.equal(s.db.prepare('SELECT ended_at FROM transport_sessions WHERE session_id=?').get(two).ended_at,null);
  } finally { try {s.db.close();} finally {rmSync(dir,{recursive:true,force:true});} }
});

test('a missing clock sample never grants or invents an anchor',()=>{
  const opts={uncertaintyMs:10, stepMs:100, driftPpm:10, witness:true};
  assert.equal(evaluateClock(null,{wall:NaN,mono:0,boot:'fixture'},opts).status,'unverified');
  const s=new Store(':memory:',{now:()=>clockStart,wallNow:()=>clockStart,elapsedNow:()=>1000,bootId:'fixture',
    settlement:{intervalMs:0,maxDrainAgeMs:1_000_000,maxOldestDueAgeMs:1_000_000}});
  try {
    s.wallClockNow=()=>NaN;
    assert.equal(s.settlement.readClock().reason,'clock_sample_unreadable');
    s.settlement.drain();
    assert.equal(s.db.prepare('SELECT 1 FROM settlement_clock').get(),undefined);
  } finally { s.db.close(); }
});

test('an armed Store with a bad time sample refuses fresh authority without moving the prior anchor',()=>{
  const c={wall:clockStart,mono:1000};
  const s=new Store(':memory:',{now:()=>c.wall,wallNow:()=>c.wall,elapsedNow:()=>c.mono,bootId:'fixture',
    settlement:{intervalMs:0,maxDrainAgeMs:1_000_000,maxOldestDueAgeMs:1_000_000}});
  try {
    s.settlement.drain();
    add(s,'w6_unreadable_clock');
    const before=s.db.prepare('SELECT * FROM settlement_clock WHERE id=1').get();
    c.mono=NaN;
    assert.equal(s.settlement.readClock().reason,'clock_sample_unreadable');
    assert.throws(()=>s.claim('w6_unreadable_clock','fixture-worker','local-principal',4),error=>error.code==='clock_unverified');
    assert.deepEqual(s.db.prepare('SELECT * FROM settlement_clock WHERE id=1').get(),before);
    assert.equal(s.db.prepare("SELECT status FROM assignments WHERE request_id='w6_unreadable_clock'").get().status,'queued');
    assert.equal(s.db.prepare("SELECT 1 FROM claims WHERE request_id='w6_unreadable_clock'").get(),undefined);
  } finally { s.db.close(); }
});

test('exact W6 time probes never grant a new interval after rollback, reboot, or missing time',()=>{
  const opts={uncertaintyMs:10,stepMs:100,driftPpm:0,witness:true};
  const row={anchor_boot:'fixture',anchor_mono_ms:1000,anchor_wall_ms:clockStart,high_water_ms:clockStart-10};
  const steady={wall:clockStart+1,mono:1001,boot:'fixture'};
  for(const [change,reason] of [
    [{wall:NaN},'clock_sample_unreadable'],
    [{mono:NaN},'clock_sample_unreadable'],
    [{mono:999},'elapsed_rollback'],
    [{boot:'different-boot'},'boot_changed'],
    [{wall:clockStart-1000},'wall_below_high_water'],
  ]){
    const probe=evaluateClock(row,{...steady,...change},opts);
    assert.deepEqual(probe,{status:'unverified',reason,L:row.high_water_ms,U:Infinity});
  }
  assert.equal(evaluateClock(row,steady,opts).status,'verified');
});
