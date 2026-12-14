#!/usr/bin/env node
// v3 W1.2 (rows W1-15, W1-21): lease or silence expiry is not proof that a run stopped. The claim fence can be: an abandoned
// epoch's every later call and finish is refused. So a job whose grant opens no effect outside those fenced calls requeues
// on expiry, recorded as credential_fenced. A native protocol job, or one whose worker holds a write tool that acts outside
// the claim, is held (stop_unproved): its lane stays charged and no other run gets the job until the held run releases or
// comes back, or the owner abandons it (recorded, and the next run is told to reconcile).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';

const home=await mkdtemp(join(tmpdir(),'dalan-stop-unproved-'));
const MIN=60000,HOUR=3600000;
const base={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR,laneCapacity:2,rewakeMs:90000,rewakeWindowMs:2*HOUR,breakSilenceMs:20*MIN,breakProbeMs:30*MIN,maxClaimsPerHour:30,maxToolCallsPerHour:330,maxResponseBytesPerHour:2500000};
const payload=id=>({schema_version:1,request_id:id,brief:`stop proof ${id}`,inputs:[],expected_output:'findings',execution_scope:'read-only'});
let n=0;
// outside: the worker holds a write tool whose effect does not pass through a claim-fenced bridge call.
function grantTool(s,name,kind,expiresAt=null,job=null) {
  s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
    .run(name,'fixture tool','{}',JSON.stringify({kind}),'0'.repeat(64),s.stamp());
  s.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,?,?)').run(name,job?'@dot':'dot',s.stamp(),expiresAt,
    job?JSON.stringify({request_id:job,expires_at:new Date(Date.parse(s.stamp())+30*86400000).toISOString()}):null);
}
function fixture({outside=false}={}) {
  const clock={now:Date.parse('2026-12-14T00:00:00.000Z')};
  const s=new Store(join(home,`s${n++}.db`),{now:()=>clock.now,capacity:2,limits:base});
  if(outside) grantTool(s,'fixture_publish','command');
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
  const {s,clock}=fixture({outside:true});
  submit(s,'held'); const c=expire(s,clock,'held');
  const swept=s.sweepStaleLeases();
  assert.deepEqual([...swept],[],'nothing is requeued');
  assert.deepEqual(swept.held,['held']);
  assert.equal(status(s,'held'),'claimed');
  assert.equal(s.db.prepare('SELECT state FROM claims WHERE request_id=?').get('held').state,'active');
  const row=hold(s,'held');
  assert.equal(row.claim_id,c.claim_id); assert.equal(row.resolved_at,null); assert.match(row.reason,/^lease_expired/);
  assert.equal(row.fence_refused,'outside_effect_tools: fixture_publish','the hold records why the fence was not proof');
  assert.equal(lane(s),1,'the expired run still occupies its lane');
  const revoke=s.db.prepare("SELECT * FROM lifecycle_events WHERE request_id=? AND type='revoke_grant'").get('held');
  assert.match(revoke.reason,/^stop_unproved: lease_expired/); assert.equal(revoke.actor,'system');
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='abandoned'").get('held').n,0);
  const view=s.get('held').claim.stop_unproved;
  assert.equal(view.epoch,1); assert.match(view.remedy,/retirement policy/);
  const listed=s.claims().find(row=>row.request_id==='held');
  assert.equal(listed.stop_unproved.epoch,1,'the owner claims list shows the hold');
  assert.deepEqual(s.sweepStaleLeases().held,[],'a held claim is recorded once');
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='revoke_grant'").get('held').n,1);
});

test('no other run gets a held job', ()=>{
  const {s,clock}=fixture({outside:true});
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
  const {s,clock}=fixture({outside:true});
  submit(s,'asked'); const c=claim(s,'asked','acq-q');
  s.askQuestion('asked',c.claim_id,'Q1','Which one?','local-principal');
  clock.now+=HOUR+MIN; s.sweepStaleLeases();
  // v3 W2.3: the question parked the job, so the answer is accepted for a later run; it does not revive the held run.
  assert.equal(s.answerQuestion('asked','Q1','this one').answered,true);
  assert.equal(hold(s,'asked').reason,'question_parked');
  assert.equal(hold(s,'asked').resolved_at,null,'the hold stays open');
  assert.equal(s.leaseExpired(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('asked')),true,'the lease is not renewed');
});

test('the held run comes back under its own claim and finishes', ()=>{
  const {s,clock}=fixture({outside:true});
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
  const {s,clock}=fixture({outside:true});
  submit(s,'again'); const c=expire(s,clock,'again'); s.sweepStaleLeases();
  const again=claim(s,'again','acq-first');
  assert.equal(again.claim_id,c.claim_id); assert.equal(again.duplicate,true);
  assert.equal(hold(s,'again').resolution,'holder_returned');
});

test('the held run releasing the job is stop evidence', ()=>{
  const {s,clock}=fixture({outside:true});
  submit(s,'release'); const c=expire(s,clock,'release'); s.sweepStaleLeases();
  const receipt=s.releaseWorkerClaim('release',c.claim_id,c.epoch,'giving it back');
  assert.ok(receipt.released); assert.equal(status(s,'release'),'queued');
  assert.equal(hold(s,'release').resolution,'worker_released');
  assert.equal(lane(s),2,'released lane is free');
  const next=claim(s,'release','acq-next');
  assert.equal(next.epoch,2); assert.equal(next.previous_run,undefined,'a released run needs no warning');
});

test('an owner abandon without stop proof is refused while the retirement policy is off', ()=>{
  const {s,clock}=fixture({outside:true});
  submit(s,'refused'); expire(s,clock,'refused');
  // The W1 retirement policy (src/w1-retirement.test.mjs) refuses with a typed reason: before the sweep the cooling time
  // has not started, and after it retirement is off by default.
  assert.match(refusal(()=>s.abandon('refused',{actor:'operator',reason:'before the sweep'}))??'',/"error":"cooling"/);
  s.sweepStaleLeases();
  assert.match(refusal(()=>s.abandon('refused',{actor:'operator',reason:'owner accepts overlap'}))??'',/"error":"disabled".*Retirement is off/);
  assert.equal(status(s,'refused'),'claimed'); assert.equal(hold(s,'refused').resolved_at,null); assert.equal(lane(s),1);
});

test('a retirement the policy allows is recorded and the next run is told to reconcile', ()=>{
  const {s,clock}=fixture({outside:true});
  s.retirementDecisionInTransaction=()=>'policy: fixture';
  submit(s,'owner'); expire(s,clock,'owner'); s.sweepStaleLeases();
  s.abandon('owner',{actor:'operator',reason:'owner accepts overlap'});
  assert.equal(status(s,'owner'),'queued');
  const row=hold(s,'owner');
  assert.equal(row.resolution,'owner_released'); assert.match(row.resolved_by,/operator: owner accepts overlap; policy: fixture/);
  const next=claim(s,'owner','acq-next');
  assert.equal(next.previous_run.epoch,1); assert.equal(next.previous_run.stop,'unproved');
  assert.match(next.previous_run.note,/do not make the same change twice/);
  assert.equal(hold(s,'owner').successor_claim_id,next.claim_id);
});

test('a job whose grant opens no outside effect is freed by the fence, which refuses the old epoch', ()=>{
  const {s,clock}=fixture();
  grantTool(s,'fixture_t3_send','t3_control'); grantTool(s,'fixture_ask','worker_question');
  submit(s,'fenced'); const old=expire(s,clock,'fenced');
  const swept=s.sweepStaleLeases();
  assert.deepEqual([...swept],['fenced']); assert.deepEqual(swept.held,[]);
  assert.equal(status(s,'fenced'),'queued'); assert.equal(lane(s),2,'the fence frees the lane');
  const row=hold(s,'fenced');
  assert.equal(row.resolution,'credential_fenced','the basis of the recovery is recorded'); assert.equal(row.resolved_by,'system');
  assert.ok(refusal(()=>s.progress('fenced',old.claim_id,'late note')),'the fenced epoch cannot report progress');
  const next=claim(s,'fenced','acq-next');
  assert.equal(next.epoch,2); assert.equal(next.previous_run,undefined,'a fenced epoch needs no overlap warning');
  assert.ok(refusal(()=>s.finish('fenced',old.claim_id,'completed','late','late')),'the fenced epoch cannot finish');
  assert.equal(s.get('fenced').claim.epoch,2);
});

test('an inline takeover before the sweep records the fence basis', ()=>{
  const {s,clock}=fixture();
  submit(s,'inline'); claim(s,'inline','acq-1'); clock.now+=HOUR+MIN;
  const next=claim(s,'inline','acq-2');
  assert.equal(next.epoch,2); assert.equal(next.previous_run,undefined);
  assert.equal(hold(s,'inline').resolution,'credential_fenced');
});

test('an expired outside-effect grant no longer blocks the fence', ()=>{
  const {s,clock}=fixture();
  grantTool(s,'fixture_old_publish','command',new Date(clock.now+MIN).toISOString());
  assert.equal(s.fenceRefusal({request_id:'none',worker:'dot'}),'outside_effect_tools: fixture_old_publish');
  submit(s,'lapsed'); expire(s,clock,'lapsed');
  assert.deepEqual([...s.sweepStaleLeases()],['lapsed']);
  assert.equal(hold(s,'lapsed').resolution,'credential_fenced');
});

test('a command tool attached to one job holds only that job', ()=>{
  const {s,clock}=fixture();
  submit(s,'attached'); submit(s,'plain');
  grantTool(s,'fixture_attached_command','command',null,'attached');
  claim(s,'attached','acq-a'); claim(s,'plain','acq-p'); clock.now+=HOUR+MIN;
  const swept=s.sweepStaleLeases();
  assert.deepEqual([...swept],['plain']); assert.deepEqual(swept.held,['attached']);
  assert.equal(hold(s,'attached').fence_refused,'outside_effect_tools: fixture_attached_command');
  assert.equal(hold(s,'plain').resolution,'credential_fenced');
});

test('a native protocol job needs real stop proof', ()=>{
  const {s,clock}=fixture();
  submit(s,'native'); expire(s,clock,'native');
  s.isProtocolJob=id=>id==='native';
  assert.equal(s.fenceRefusal({request_id:'native',worker:'dot'}),'native_protocol_job');
  assert.deepEqual(s.sweepStaleLeases().held,['native']);
  assert.equal(hold(s,'native').fence_refused,'native_protocol_job');
});

test('a qualified stop proof frees a held job, and the row keeps that basis', ()=>{
  const {s,clock}=fixture({outside:true});
  submit(s,'proved'); const c=expire(s,clock,'proved'); s.sweepStaleLeases();
  s.transaction(()=>s.resolveStopUnprovedInTransaction('proved',c.claim_id,'stop_proved','observer:host: pid 42 gone'));
  assert.deepEqual([...s.sweepStaleLeases()],['proved'],'the next sweep requeues it');
  assert.equal(status(s,'proved'),'queued'); assert.equal(lane(s),2);
  const row=hold(s,'proved');
  assert.equal(row.resolution,'stop_proved'); assert.match(row.resolved_by,/pid 42 gone/);
  const next=claim(s,'proved','acq-next');
  assert.equal(next.epoch,2); assert.equal(next.previous_run,undefined);
});

test('a held run that came back is held again at its next expiry', ()=>{
  const {s,clock}=fixture({outside:true});
  submit(s,'twice'); const c=expire(s,clock,'twice'); s.sweepStaleLeases();
  s.progress('twice',c.claim_id,'back');
  assert.equal(hold(s,'twice').resolution,'holder_returned');
  clock.now+=HOUR+MIN;
  assert.deepEqual(s.sweepStaleLeases().held,['twice']);
  const row=hold(s,'twice');
  assert.equal(row.resolved_at,null); assert.equal(row.resolution,null);
  assert.match(refusal(()=>claim(s,'twice','acq-other'))??'',/stop_unproved/);
  s.progress('twice',c.claim_id,'back again');
  assert.equal(hold(s,'twice').resolution,'holder_returned','the same run can come back again');
});

test('a refused call from a fenced epoch is stored', ()=>{
  const {s,clock}=fixture();
  submit(s,'late'); const old=expire(s,clock,'late'); s.sweepStaleLeases(); claim(s,'late','acq-next');
  const message=refusal(()=>s.progress('late',old.claim_id,'late note'));
  const error=JSON.parse(message).error;
  assert.equal(error,'claim_superseded');
  assert.equal(s.recordFencedCallRefusal({request_id:'late',claim_id:old.claim_id,worker:'dot',tool:'progress',error}),true);
  s.recordFencedCallRefusal({request_id:'late',claim_id:old.claim_id,worker:'dot',tool:'progress',error});
  const row=s.db.prepare('SELECT * FROM fenced_call_refusals WHERE request_id=?').get('late');
  assert.equal(row.claim_id,old.claim_id); assert.equal(row.epoch,1); assert.equal(row.count,2); assert.equal(row.tool,'progress');
  assert.equal(s.recordFencedCallRefusal({request_id:'late',claim_id:'clm_invented',worker:'dot',tool:'progress',error}),false,'an unknown claim is not stored');
  assert.equal(s.recordFencedCallRefusal({request_id:'late',claim_id:old.claim_id,worker:'muse',tool:'progress',error}),false,'another worker cannot write a row for this claim');
});
