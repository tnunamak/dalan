#!/usr/bin/env node
// v3 W1.2 (rows W1-15, W1-21): lease or silence expiry is not proof that a run stopped. An expired claim without stop proof
// stays with its run (stop_unproved): its lane stays charged and no other run gets the job. The hold ends only on the held
// run's own release, the held run coming back under its own claim, an owner abandon (recorded), or the owner's standing
// per-worker policy worker_recover_without_stop_proof (each use recorded, and the next run is told to reconcile).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile as write, chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, loadRedeliveryLimits } from '../src/store.mjs';

const writeFile=async(file,text)=>{await write(file,text,{mode:0o600});await chmod(file,0o600);};
const home=await mkdtemp(join(tmpdir(),'dalan-stop-unproved-'));
const MIN=60000,HOUR=3600000;
const base={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR,laneCapacity:2,rewakeMs:90000,rewakeWindowMs:2*HOUR,breakSilenceMs:20*MIN,breakProbeMs:30*MIN,maxClaimsPerHour:30,maxToolCallsPerHour:330,maxResponseBytesPerHour:2500000};
const payload=id=>({schema_version:1,request_id:id,brief:`stop proof ${id}`,inputs:[],expected_output:'findings',execution_scope:'read-only'});
let n=0;
function fixture(extra={}) {
  const clock={now:Date.parse('2026-12-14T00:00:00.000Z')};
  const s=new Store(join(home,`s${n++}.db`),{now:()=>clock.now,capacity:2,limits:{...base,...extra}});
  // A bridge start counts as activity; start the fixture clock after it.
  s.startedMs=clock.now-HOUR;
  return {s,clock};
}
const submit=(s,id)=>s.submit(payload(id),{mode:'none'},'','owner');
const claim=(s,id,acq=null)=>s.claim(id,'dot','local-principal',2,null,'dot',acq);
const status=(s,id)=>s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status;
const hold=(s,id)=>s.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=? ORDER BY epoch DESC LIMIT 1').get(id);
const lane=s=>s.freeLanes('local-principal','dot',2,2);
const refusal=fn=>{try {fn();} catch(error) {return error.message;} return null;};
function expire(s,clock,id) {
  const c=claim(s,id,'acq-first');
  clock.now+=HOUR+MIN;
  return c;
}

test('lease expiry holds the job for its run and keeps its lane', ()=>{
  const {s,clock}=fixture();
  submit(s,'held'); const c=expire(s,clock,'held');
  const swept=s.sweepStaleLeases();
  assert.deepEqual([...swept],[],'nothing is requeued');
  assert.deepEqual(swept.held,['held']);
  assert.equal(status(s,'held'),'claimed');
  assert.equal(s.db.prepare('SELECT state FROM claims WHERE request_id=?').get('held').state,'active');
  const row=hold(s,'held');
  assert.equal(row.claim_id,c.claim_id); assert.equal(row.resolved_at,null); assert.match(row.reason,/^lease_expired/);
  assert.equal(lane(s),1,'the expired run still occupies its lane');
  const revoke=s.db.prepare("SELECT * FROM lifecycle_events WHERE request_id=? AND type='revoke_grant'").get('held');
  assert.match(revoke.reason,/^stop_unproved: lease_expired/); assert.equal(revoke.actor,'system');
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='abandoned'").get('held').n,0);
  const view=s.get('held').claim.stop_unproved;
  assert.equal(view.epoch,1); assert.match(view.remedy,/dalan abandon held/);
  const listed=s.claims().find(row=>row.request_id==='held');
  assert.equal(listed.stop_unproved.epoch,1,'the owner claims list shows the hold');
  assert.deepEqual(s.sweepStaleLeases().held,[],'a held claim is recorded once');
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='revoke_grant'").get('held').n,1);
});

test('no other run gets a held job', ()=>{
  const {s,clock}=fixture();
  submit(s,'held'); expire(s,clock,'held'); s.sweepStaleLeases();
  assert.match(refusal(()=>claim(s,'held','acq-second'))??'',/stop_unproved/);
  assert.ok(!s.listPending('dot').some(item=>item.request_id==='held'),'not offered as queued or resume work');
  assert.equal(s.idleClaims('dot').length,0);
  // Before the sweep runs, a takeover is refused too.
  submit(s,'unswept'); claim(s,'unswept','acq-u'); clock.now+=HOUR+MIN;
  assert.match(refusal(()=>claim(s,'unswept','acq-u2'))??'',/stop_unproved/);
  assert.equal(status(s,'unswept'),'claimed');
});

test('an owner answer to a held run question does not count as the run coming back', ()=>{
  const {s,clock}=fixture();
  submit(s,'asked'); const c=claim(s,'asked','acq-q');
  s.askQuestion('asked',c.claim_id,'Q1','Which one?','local-principal');
  clock.now+=HOUR+MIN; s.sweepStaleLeases();
  assert.match(refusal(()=>s.answerQuestion('asked','Q1','this one'))??'',/lease_expired/);
  assert.equal(hold(s,'asked').resolved_at,null,'the hold stays open');
  assert.equal(s.leaseExpired(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('asked')),true,'the lease is not renewed');
});

test('the held run comes back under its own claim and finishes', ()=>{
  const {s,clock}=fixture();
  submit(s,'back'); const c=expire(s,clock,'back'); s.sweepStaleLeases();
  s.progress('back',c.claim_id,'still here');
  const row=hold(s,'back');
  assert.equal(row.resolution,'holder_returned'); assert.ok(row.resolved_at);
  assert.equal(s.get('back').claim.stop_unproved,undefined);
  assert.equal(s.get('back').claim.epoch,1,'same epoch continues');
  const receipt=s.finish('back',c.claim_id,'completed','done','result');
  assert.ok(receipt.receipt_id); assert.equal(status(s,'back'),'finished');
});

test('the held run repeating its own claim continues under the same epoch', ()=>{
  const {s,clock}=fixture();
  submit(s,'again'); const c=expire(s,clock,'again'); s.sweepStaleLeases();
  const again=claim(s,'again','acq-first');
  assert.equal(again.claim_id,c.claim_id); assert.equal(again.duplicate,true);
  assert.equal(hold(s,'again').resolution,'holder_returned');
});

test('the held run releasing the job is stop evidence', ()=>{
  const {s,clock}=fixture();
  submit(s,'release'); const c=expire(s,clock,'release'); s.sweepStaleLeases();
  const receipt=s.releaseWorkerClaim('release',c.claim_id,c.epoch,'giving it back');
  assert.ok(receipt.released); assert.equal(status(s,'release'),'queued');
  assert.equal(hold(s,'release').resolution,'worker_released');
  assert.equal(lane(s),2,'released lane is free');
  const next=claim(s,'release','acq-next');
  assert.equal(next.epoch,2); assert.equal(next.previous_run,undefined,'a released run needs no warning');
});

test('an owner abandon is recorded and the next run is told to reconcile', ()=>{
  const {s,clock}=fixture();
  submit(s,'owner'); expire(s,clock,'owner'); s.sweepStaleLeases();
  s.abandon('owner',{actor:'operator',reason:'owner accepts overlap'});
  assert.equal(status(s,'owner'),'queued');
  const row=hold(s,'owner');
  assert.equal(row.resolution,'owner_released'); assert.match(row.resolved_by,/operator: owner accepts overlap/);
  const next=claim(s,'owner','acq-next');
  assert.equal(next.previous_run.epoch,1); assert.equal(next.previous_run.stop,'unproved');
  assert.match(next.previous_run.note,/do not make the same change twice/);
  assert.equal(hold(s,'owner').successor_claim_id,next.claim_id);
});

test('the owner policy requeues for a new run of the same worker and records it', ()=>{
  const {s,clock}=fixture({workerRecoverWithoutStopProof:{dot:true}});
  submit(s,'policy'); expire(s,clock,'policy');
  const swept=s.sweepStaleLeases();
  assert.deepEqual([...swept],['policy']); assert.deepEqual(swept.held,[]);
  assert.equal(status(s,'policy'),'queued');
  const row=hold(s,'policy');
  assert.equal(row.resolution,'recovery_policy'); assert.equal(row.resolved_by,'system');
  const next=claim(s,'policy','acq-next');
  assert.equal(next.previous_run.epoch,1);
  const later=s.db.prepare("SELECT count(*) n FROM stop_unproved_holds WHERE request_id=? AND successor_claim_id IS NULL").get('policy').n;
  assert.equal(later,0,'the warning is given once');
});

test('the policy also records an inline takeover before the sweep', ()=>{
  const {s,clock}=fixture({workerRecoverWithoutStopProof:{dot:true}});
  submit(s,'inline'); claim(s,'inline','acq-1'); clock.now+=HOUR+MIN;
  const next=claim(s,'inline','acq-2');
  assert.equal(next.epoch,2); assert.equal(next.previous_run.epoch,1);
  assert.equal(hold(s,'inline').resolution,'recovery_policy');
});

test('limits.json names the policy per worker', async()=>{
  const file=join(home,'limits.json');
  await writeFile(file,JSON.stringify({worker_recover_without_stop_proof:{muse:true,dot:false}}));
  assert.deepEqual(loadRedeliveryLimits(file).workerRecoverWithoutStopProof,{muse:true,dot:false});
  await writeFile(file,JSON.stringify({worker_recover_without_stop_proof:{muse:'yes'}}));
  assert.throws(()=>loadRedeliveryLimits(file),/invalid worker_recover_without_stop_proof/);
  await writeFile(file,JSON.stringify({}));
  assert.equal(loadRedeliveryLimits(file).workerRecoverWithoutStopProof,undefined);
});
