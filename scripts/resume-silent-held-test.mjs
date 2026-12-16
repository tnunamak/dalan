#!/usr/bin/env node
// R-27: the same worker's next run continues (or, after continuing, releases) a held claim whose granting run
// stopped working, before lease expiry. Silence only arms the offer; the new run's claim with a different
// acquisition_id is the act that fences the old epoch, and only for a grant the fence can release
// (fenceRefusal null). A claim with recent work is never taken by a sibling run, and an outside-effect grant
// stays on the existing stop-proof path. Store level with a fake clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-silent-held-'));
process.env.HOME=home; // src/workspace.mjs reads HOME at import
delete process.env.DOT_BRIDGE_RESUME_IDLE_MS;
const { Store } = await import('../src/store.mjs');
const { parseWorkers } = await import('../src/workers.mjs');
const MIN=60000, IDLE=2*MIN, LEASE=20*MIN;
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:LEASE};
const workers=parseWorkers({workers:{lark:{guidance:'resume',unmediated_effects:false},other:{unmediated_effects:false}}},{builtin:true});
const payload=id=>({schema_version:1,request_id:id,brief:`silent held ${id}`,inputs:[],expected_output:'one',execution_scope:'read-only'});
let n=0;
function fixture() {
  const clock={now:Date.parse('2026-12-16T00:00:00.000Z')};
  const s=new Store(path.join(home,`s${n++}.db`),{now:()=>clock.now,capacity:6,limits,workers});
  const submit=id=>s.submit(payload(id),{mode:'none'},'','owner',false,null,'normal',null,payload(id),null,'lark');
  const claim=(id,acq,claimant='lark-run')=>s.claim(id,claimant,'sub',6,null,'lark',acq);
  return {s,clock,submit,claim};
}
const busyMessage=fn=>{ try { fn(); } catch(error) { const e=JSON.parse(error.message); assert.equal(e.error,'claim_busy'); return e.message; } assert.fail('expected claim_busy'); };

test('a second run sees and continues a work-silent held claim before lease expiry', ()=>{
  const {s,clock,submit,claim}=fixture();
  try {
    submit('req_silent');
    const first=claim('req_silent','run-1','lark-run-1');
    s.progress('req_silent',first.claim_id,'started, then this run ends','sub',false,'lark');
    clock.now+=IDLE+MIN; // silent past the resume-idle threshold, lease (20m) still live
    assert.ok(Date.parse(s.get('req_silent').claim.lease_expires_at)>clock.now,'lease still live');
    const entry=s.listPending('lark').find(x=>x.request_id==='req_silent');
    assert.ok(entry,'list_pending names the held claim');
    assert.equal(entry.resume,true); assert.equal(entry.held_silent,true);
    assert.equal(entry.previous_epoch,1); assert.ok(entry.idle_seconds>=180);
    assert.match(entry.note,/silent/i);
    assert.match(entry.note,/claim\(request_id, claimant, acquisition_id\)/);
    assert.match(entry.note,/release/i,'the offer names the release step');
    assert.equal(s.listPending('other').some(x=>x.request_id==='req_silent'),false,'only the same worker sees it');
    assert.equal(s.hasWakeFor('lark'),true,'the silent held claim wakes the worker');
    const second=claim('req_silent','run-2','lark-run-2');
    assert.equal(second.epoch,2); assert.equal(second.previous_epoch,1);
    assert.equal(second.resumed,true); assert.equal(second.held_silent,true);
    assert.notEqual(second.claim_id,first.claim_id);
    assert.throws(()=>s.progress('req_silent',first.claim_id,'zombie','sub',false,'lark'),/claim_superseded/);
    assert.throws(()=>s.finish('req_silent',first.claim_id,'completed','x','y','sub',null,'lark'),/claim_superseded/);
    assert.equal(s.progress('req_silent',second.claim_id,'continuing','sub',false,'lark').recorded,true);
    assert.deepEqual(s.db.prepare("SELECT epoch,reason FROM lifecycle_events WHERE request_id='req_silent' AND type='claimed' ORDER BY id").all().map(e=>[e.epoch,e.reason]),
      [[1,'new'],[2,'resume']],'continuation is a resume, not a new admission');
    assert.match(s.get('req_silent').progress.map(p=>p.note).join('\n'),/silent/i);
    const hold=s.db.prepare("SELECT resolution,reason FROM stop_unproved_holds WHERE request_id='req_silent' AND epoch=1").get();
    assert.equal(hold?.resolution,'epoch_fenced_no_outside_effect','the fence basis is recorded');
    assert.equal(hold?.reason,'silent_held_resume');
    // Continue-then-release: the new run may explicitly release instead of working it.
    submit('req_release'); const held=claim('req_release','run-1','lark-run-1'); void held;
    clock.now+=IDLE+MIN;
    const taken=claim('req_release','run-2','lark-run-2');
    assert.equal(taken.epoch,2);
    assert.equal(s.releaseWorkerClaim('req_release',taken.claim_id,taken.epoch,'not continuing; released for the next run',{subject:'sub',worker:'lark'}).released,true);
    assert.equal(s.db.prepare("SELECT status FROM assignments WHERE request_id='req_release'").get().status,'queued');
  } finally { s.db.close(); }
});

test('a claim with recent work is not taken by a sibling run', ()=>{
  const {s,clock,submit,claim}=fixture();
  try {
    submit('req_recent');
    const first=claim('req_recent','run-1','lark-run-1');
    clock.now+=IDLE-1000; // just inside the threshold
    assert.equal(s.listPending('lark').some(x=>x.request_id==='req_recent'&&x.resume),false,'not offered while recent');
    assert.match(busyMessage(()=>claim('req_recent','run-2','lark-run-2')),/recent work|last claim activity/i);
    // Progress by the granting run re-arms the guard even after a long silence.
    clock.now+=10*MIN;
    s.progress('req_recent',first.claim_id,'still working','sub',false,'lark');
    assert.match(busyMessage(()=>claim('req_recent','run-2','lark-run-2')),/recent work|last claim activity/i);
    assert.equal(s.get('req_recent').claim.epoch,1,'epoch unchanged');
    assert.equal(s.get('req_recent').claim.claim_id,first.claim_id,'grant unchanged');
    // An omitted acquisition_id is not an observed new run, however silent the claim.
    clock.now+=IDLE+MIN;
    assert.match(busyMessage(()=>s.claim('req_recent','lark-run-2','sub',6,null,'lark')),/acquisition_id/i);
    assert.equal(s.get('req_recent').claim.epoch,1);
    // A running check is work in flight: silent on the clock, busy in fact.
    s.db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at) VALUES('chk_silent','req_recent',?,'default','x','running',?)")
      .run(first.claim_id,new Date(clock.now).toISOString());
    assert.equal(s.listPending('lark').some(x=>x.request_id==='req_recent'&&x.resume),false,'a running check is not offered');
    assert.match(busyMessage(()=>claim('req_recent','run-2','lark-run-2')),/check|recent work|last claim activity/i);
    assert.equal(s.get('req_recent').claim.epoch,1);
  } finally { s.db.close(); }
});

test('an outside-effect grant follows the existing stop-proof path', ()=>{
  const {s,clock,submit,claim}=fixture();
  try {
    // A write tool whose effect does not pass through a claim-fenced bridge call.
    s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES('fixture_publish','fixture','{}','write',?,?,1,?)")
      .run(JSON.stringify({kind:'command'}),'0'.repeat(64),s.stamp());
    s.db.prepare("INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES('fixture_publish','lark',?,NULL,NULL)").run(s.stamp());
    submit('req_outside');
    const first=claim('req_outside','run-1','lark-run-1');
    clock.now+=IDLE+MIN; // silent past the threshold, lease still live
    assert.match(s.fenceRefusal(s.db.prepare("SELECT * FROM claims WHERE request_id='req_outside'").get()),/outside_effect_tools/);
    const entry=s.listPending('lark').find(x=>x.request_id==='req_outside');
    assert.ok(entry,'list_pending still names the held claim');
    assert.equal(entry.held_silent,true);
    assert.equal(entry.blocked,true,'named as held, not offered as continuable');
    assert.match(entry.note,/stop proof/i);
    assert.match(busyMessage(()=>claim('req_outside','run-2','lark-run-2')),/stop proof/i);
    assert.equal(s.get('req_outside').claim.epoch,1,'no epoch change');
    assert.equal(s.get('req_outside').claim.claim_id,first.claim_id,'grant unchanged');
    // After lease expiry the existing path governs: held until stop proof or retirement.
    clock.now=Date.parse(s.get('req_outside').claim.lease_expires_at)+MIN;
    assert.throws(()=>claim('req_outside','run-2','lark-run-2'),/stop_unproved/);
    assert.equal(s.get('req_outside').claim.epoch,1);
  } finally { s.db.close(); }
});
