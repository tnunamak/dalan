#!/usr/bin/env node
// R-27: the same worker's next run continues (or, after continuing, releases) a held claim whose granting run
// stopped working, before lease expiry. Silence only arms the offer; the new run's claim with a different
// acquisition_id is the act that fences the old epoch, and only for a grant the fence can release
// (fenceRefusal null). A claim with recent work is never taken by a sibling run, and an outside-effect grant
// stays on the existing stop-proof path. Silence arms it only for a worker with an explicit per-worker limit
// (limits.json worker_resume_idle_ms); the 120 s default never does. Store level with a fake clock.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-silent-held-'));
process.env.HOME=home; // src/workspace.mjs reads HOME at import
// The bridge reads DALAN_RESUME_IDLE_MS (and its legacy DOT_BRIDGE_ name); neither may leak in from the caller.
delete process.env.DALAN_RESUME_IDLE_MS;
delete process.env.DOT_BRIDGE_RESUME_IDLE_MS;
const { Store, loadRedeliveryLimits } = await import('../src/store.mjs');
const { parseWorkers } = await import('../src/workers.mjs');
const MIN=60000, IDLE=2*MIN, LEASE=20*MIN;
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:LEASE};
const workers=parseWorkers({workers:{lark:{guidance:'resume',unmediated_effects:false},other:{unmediated_effects:false}}},{builtin:true});
const payload=id=>({schema_version:1,request_id:id,brief:`silent held ${id}`,inputs:[],expected_output:'one',execution_scope:'read-only'});
let n=0;
// workerResumeIdleMs is the parsed limits.json worker_resume_idle_ms map; the default here is an explicit limit for lark.
// Pass null for a bridge with no entry at all.
function fixture(workerResumeIdleMs={lark:IDLE}) {
  const clock={now:Date.parse('2026-12-16T00:00:00.000Z')};
  const s=new Store(path.join(home,`s${n++}.db`),{now:()=>clock.now,capacity:6,limits:{...limits,...(workerResumeIdleMs?{workerResumeIdleMs}:{})},workers});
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

// R-19: silence alone never takes a live claim from a worker without an explicit limit. Each case is held by run-1,
// silent for almost the whole lease, and claimed by the same worker's run-2 with a different acquisition_id.
function assertNotArmed(workerResumeIdleMs,label) {
  const {s,clock,submit,claim}=fixture(workerResumeIdleMs);
  try {
    submit('req_unarmed');
    const first=claim('req_unarmed','run-1','lark-run-1');
    s.progress('req_unarmed',first.claim_id,'started, then this run ends','sub',false,'lark');
    clock.now+=LEASE-MIN; // far past the 120 s default, lease still live
    assert.ok(Date.parse(s.get('req_unarmed').claim.lease_expires_at)>clock.now,`${label}: lease still live`);
    assert.equal(s.listPending('lark').some(x=>x.request_id==='req_unarmed'&&(x.held_silent||x.resume)),false,`${label}: no held_silent offer`);
    assert.equal(s.heldSilentClaims('lark').length,0,`${label}: not work-silent held`);
    const message=busyMessage(()=>claim('req_unarmed','run-2','lark-run-2'));
    assert.match(message,/no resume-idle limit/i,`${label}: the refusal names the missing limit`);
    assert.match(message,/worker_resume_idle_ms/,`${label}: and where to set it`);
    assert.doesNotMatch(message,/retry once it has been silent/i,`${label}: never promises that silence will free it`);
    assert.equal(s.get('req_unarmed').claim.epoch,1,`${label}: epoch unchanged`);
    assert.equal(s.get('req_unarmed').claim.claim_id,first.claim_id,`${label}: grant unchanged`);
    assert.equal(s.progress('req_unarmed',first.claim_id,'still mine','sub',false,'lark').recorded,true,`${label}: the holder keeps working`);
  } finally { s.db.close(); }
}

test('a worker with no explicit resume-idle limit keeps a live claim however long it is silent', ()=>{
  assertNotArmed(null,'no entry');
  assertNotArmed({other:IDLE},'only another worker has a limit');
});

test('an explicit 0 resume-idle limit disables pre-expiry takeover for that worker', ()=>{
  assertNotArmed({lark:0},'explicit 0');
});

test('two new runs claiming one silent held claim: exactly one continues it', ()=>{
  const {s,clock,submit,claim}=fixture();
  try {
    submit('req_race');
    const first=claim('req_race','run-1','lark-run-1');
    clock.now+=IDLE+MIN;
    // Store calls are synchronous transactions, so two racing claims reach the store one after the other.
    const results=[['run-2','lark-run-2'],['run-3','lark-run-3']].map(([acq,claimant])=>{
      try { return {acq,grant:claim('req_race',acq,claimant)}; } catch(error) { return {acq,error}; }
    });
    const won=results.filter(r=>r.grant), lost=results.filter(r=>r.error);
    assert.equal(won.length,1,'exactly one run continues it'); assert.equal(lost.length,1);
    assert.equal(JSON.parse(lost[0].error.message).error,'claim_busy','the other run is told the claim is busy');
    assert.equal(won[0].grant.epoch,2); assert.equal(won[0].grant.previous_epoch,1);
    const now=s.get('req_race').claim;
    assert.equal(now.epoch,2); assert.equal(now.claim_id,won[0].grant.claim_id);
    assert.throws(()=>s.progress('req_race',first.claim_id,'zombie','sub',false,'lark'),/claim_superseded/);
    assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='req_race' AND type='claimed' AND reason='resume'").get().n,1,'one resume recorded');
    // The winner's exact retry is still its own grant; the loser retrying is still busy.
    assert.equal(claim('req_race',won[0].acq,`lark-${won[0].acq}`).claim_id,won[0].grant.claim_id);
    busyMessage(()=>claim('req_race',lost[0].acq,`lark-${lost[0].acq}`));
  } finally { s.db.close(); }
});

test('the busy message names the reason a held claim is not continuable', ()=>{
  const {s,clock,submit,claim}=fixture();
  try {
    submit('req_reason');
    const first=claim('req_reason','run-1','lark-run-1');
    clock.now+=IDLE+MIN;
    assert.match(busyMessage(()=>claim('req_reason','run-1','lark-run-other')),/same acquisition_id|its own acquisition_id/i,'the holder’s own acquisition_id is named');
    s.callsInFlight.set(first.claim_id,1);
    assert.match(busyMessage(()=>claim('req_reason','run-2','lark-run-2')),/in flight/i);
    s.callsInFlight.delete(first.claim_id);
    assert.equal(s.get('req_reason').claim.epoch,1);
  } finally { s.db.close(); }
});

test('limits.json worker_resume_idle_ms is read per worker and validated', ()=>{
  const file=path.join(home,'limits.json');
  const load=value=>{ fs.writeFileSync(file,JSON.stringify(value),{mode:0o600}); fs.chmodSync(file,0o600); return loadRedeliveryLimits(file); };
  assert.equal(Object.hasOwn(load({}),'workerResumeIdleMs'),false,'absent: no limit for any worker');
  assert.deepEqual(load({worker_resume_idle_ms:{lark:120000,other:0}}).workerResumeIdleMs,{lark:120000,other:0});
  for(const bad of [null,[],{lark:1000},{lark:-1},{lark:604800001},{lark:'120000'},{Lark:120000}])
    assert.throws(()=>load({worker_resume_idle_ms:bad}),/invalid worker_resume_idle_ms/,JSON.stringify(bad));
});
