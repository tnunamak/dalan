#!/usr/bin/env node
// v3 W1.2 (rows W1-15, W1-21): lease or silence expiry is not proof that a run stopped. The claim fence can be: an abandoned
// epoch's every later call and finish is refused. So a job whose grant opens no effect outside those fenced calls requeues
// on expiry, recorded as epoch_fenced_no_outside_effect. A native protocol job, or one whose worker holds a write tool that acts outside
// the claim, is held (stop_unproved): its lane stays charged and no other run gets the job until the held run releases or
// comes back, stop proof is recorded, or the retirement policy retires it. The worker record must declare
// unmediated_effects: a workers.json entry without it counts as true, and a release for a worker that declares true records the
// residual worker_unmediated_effects_possible.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { readFileSync } from 'node:fs';
import { LEGACY_PROFILE, writeGenericProfile, parseWorkers } from '../src/workers.mjs';
import { buildDoctorLayers, formatDoctorLayers } from '../src/doctor-layers.mjs';

import { scratchDir } from '../src/test-support/scratch.mjs';
const home=scratchDir('dalan-stop-unproved-');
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
// What the parser makes of one workers.json entry for the fixture worker.
const parsed=entry=>({...LEGACY_PROFILE,workers:new Map([['dot',parseWorkers({workers:{dot:entry}},{builtin:true}).workers.get('dot')]])});
// A record that says nothing: what earlier releases read from an entry with no unmediated_effects.
const silent=()=>{const {unmediatedEffects:_,...dot}=LEGACY_PROFILE.workers.get('dot');return {...LEGACY_PROFILE,workers:new Map([['dot',dot]])};};
// declared: the fixture worker record's unmediated_effects (true or false), 'missing' for a workers.json entry without it, or
// 'before' for a record that says nothing. The default is the legacy profile's built-in hosted worker, which declares true.
function fixture({outside=false,declared='legacy',resumeIdleMs}={}) {
  const clock={now:Date.parse('2026-12-14T00:00:00.000Z')};
  const workers=declared==='legacy'?undefined:declared==='before'?silent():parsed(declared==='missing'?{}:{unmediated_effects:declared});
  const s=new Store(join(home,`s${n++}.db`),{now:()=>clock.now,capacity:2,limits:{...base,workerClaimSilenceMs:{dot:HOUR}},...(workers?{workers}:{}),...(resumeIdleMs?{resumeIdleMs}:{})});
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

// No lease sweep runs in these tests: the held run's own return applies the sweep's hold, then revives (v3:193).
test('a held run that returns before the lease sweep continues under the same epoch', ()=>{
  for(const [kind,options] of [['outside',{outside:true}],['before',{declared:'before'}]]) {
    const {s,clock}=fixture(options);
    const id=`early-${kind}`;
    submit(s,id); const c=expire(s,clock,id);
    assert.equal(hold(s,id),undefined,`${kind}: no sweep has held the job yet`);
    const again=claim(s,id,'acq-first');
    assert.equal(again.claim_id,c.claim_id,kind); assert.equal(again.epoch,c.epoch,kind); assert.equal(again.duplicate,true,kind);
    assert.equal(hold(s,id).resolution,'holder_returned',kind);
    assert.equal(lane(s),1,`${kind}: the run keeps its lane`);
  }
});

test('a held run that continues with its claim ID before the lease sweep is revived and finishes', ()=>{
  const {s,clock}=fixture({outside:true});
  submit(s,'early-id'); const c=expire(s,clock,'early-id');
  s.progress('early-id',c.claim_id,'still here');
  assert.equal(hold(s,'early-id').resolution,'holder_returned');
  assert.equal(s.get('early-id').claim.epoch,c.epoch);
  assert.ok(s.finish('early-id',c.claim_id,'completed','done','result').receipt_id);
});

test('a new run with the same credential before the lease sweep is still refused', ()=>{
  const {s,clock}=fixture({outside:true,resumeIdleMs:MIN});
  submit(s,'early-new'); const c=expire(s,clock,'early-new');
  assert.match(refusal(()=>claim(s,'early-new','acq-second')),/stop_unproved/);
  assert.equal(status(s,'early-new'),'claimed'); assert.equal(lane(s),1,'the lane stays with the held run');
  assert.equal(claim(s,'early-new','acq-first').claim_id,c.claim_id,'the held run still gets back in');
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

test('a job whose grant opens no outside effect is freed by the fence, which refuses the old epoch', ()=>{
  const {s,clock}=fixture();
  grantTool(s,'fixture_t3_send','t3_control'); grantTool(s,'fixture_ask','worker_question');
  submit(s,'fenced'); const old=expire(s,clock,'fenced');
  const swept=s.sweepStaleLeases();
  assert.deepEqual([...swept],['fenced']); assert.deepEqual(swept.held,[]);
  assert.equal(status(s,'fenced'),'queued'); assert.equal(lane(s),2,'the fence frees the lane');
  const row=hold(s,'fenced');
  assert.equal(row.resolution,'epoch_fenced_no_outside_effect','the basis of the recovery is recorded'); assert.equal(row.resolved_by,'system');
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
  assert.equal(hold(s,'inline').resolution,'epoch_fenced_no_outside_effect');
});

test('an expired outside-effect grant no longer blocks the fence', ()=>{
  const {s,clock}=fixture();
  grantTool(s,'fixture_old_publish','command',new Date(clock.now+MIN).toISOString());
  assert.equal(s.fenceRefusal({request_id:'none',worker:'dot'}),'outside_effect_tools: fixture_old_publish');
  submit(s,'lapsed'); expire(s,clock,'lapsed');
  assert.deepEqual([...s.sweepStaleLeases()],['lapsed']);
  assert.equal(hold(s,'lapsed').resolution,'epoch_fenced_no_outside_effect');
});

test('a command tool attached to one job holds only that job', ()=>{
  const {s,clock}=fixture();
  submit(s,'attached'); submit(s,'plain');
  grantTool(s,'fixture_attached_command','command',null,'attached');
  claim(s,'attached','acq-a'); claim(s,'plain','acq-p'); clock.now+=HOUR+MIN;
  const swept=s.sweepStaleLeases();
  assert.deepEqual([...swept],['plain']); assert.deepEqual(swept.held,['attached']);
  assert.equal(hold(s,'attached').fence_refused,'outside_effect_tools: fixture_attached_command');
  assert.equal(hold(s,'plain').resolution,'epoch_fenced_no_outside_effect');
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

test('a workers.json entry without unmediated_effects reads as true and an owner value stays', ()=>{
  for(const [entry,value] of [[{},true],[{unmediated_effects:true},true],[{unmediated_effects:false},false]])
    assert.equal(parsed(entry).workers.get('dot').unmediatedEffects,value,JSON.stringify(entry));
});

test('a quiet job of a worker without the entry is freed with the residual', ()=>{
  const {s,clock}=fixture({declared:'missing'});
  submit(s,'quiet'); expire(s,clock,'quiet');
  assert.deepEqual([...s.sweepStaleLeases()],['quiet']);
  assert.equal(hold(s,'quiet').residual,'worker_unmediated_effects_possible');
});

// The update reads the same workers.json. A job held by an earlier release must not stay held.
test('a quiet job already held for a missing entry is freed by the next sweep', ()=>{
  for(const [entry,residual] of [[{},'worker_unmediated_effects_possible'],[{unmediated_effects:false},null]]) {
    const {s,clock}=fixture({declared:'before'});
    submit(s,'old'); expire(s,clock,'old');
    assert.deepEqual(s.sweepStaleLeases().held,['old']);
    assert.equal(hold(s,'old').fence_refused,'worker_unmediated_effects_undeclared');
    s.workers=parsed(entry);
    assert.deepEqual([...s.sweepStaleLeases()],['old']);
    const row=hold(s,'old');
    assert.deepEqual([row.resolution,row.fence_refused,row.residual],['epoch_fenced_no_outside_effect',null,residual]);
  }
});

// v3:193 and Amendment 1 item 3: the hold keeps the lane from being freed or granted again; it does not stop the held run.
// The returning poll is reached only after the lease expired and always opens a new epoch, so it needs stop proof.
test('a worker resumes its own held job under the same epoch, and a new run with the same credential is refused', ()=>{
  const {s,clock}=fixture({outside:true,resumeIdleMs:MIN});
  submit(s,'held-back'); const c=expire(s,clock,'held-back');
  assert.deepEqual(s.sweepStaleLeases().held,['held-back']);
  assert.match(refusal(()=>claim(s,'held-back','acq-second')),/stop_unproved/,'a returning poll would open a new epoch');
  assert.equal(lane(s),1,'the refused poll leaves the lane with the held run');
  const back=claim(s,'held-back','acq-first');
  assert.equal(back.claim_id,c.claim_id); assert.equal(back.epoch,c.epoch); assert.equal(back.duplicate,true);
  assert.equal(hold(s,'held-back').resolution,'holder_returned');
  s.progress('held-back',c.claim_id,'still here');
  assert.ok(s.finish('held-back',c.claim_id,'completed','done','result').receipt_id);
});

test('a worker that declares unmediated effects is freed by the fence with the residual recorded and shown', ()=>{
  const {s,clock}=fixture({declared:true});
  submit(s,'hosted'); const old=expire(s,clock,'hosted');
  assert.deepEqual([...s.sweepStaleLeases()],['hosted']);
  const row=hold(s,'hosted');
  assert.equal(row.resolution,'epoch_fenced_no_outside_effect'); assert.equal(row.residual,'worker_unmediated_effects_possible');
  assert.notEqual(row.resolution,'stop_proved','the fence is never stop proof');
  assert.ok(refusal(()=>s.progress('hosted',old.claim_id,'late note')),'the fenced epoch is still refused');
  const shown=s.status().lease_recovery.by_worker.dot;
  assert.equal(shown.unmediated_effects,'true'); assert.equal(shown.fenced_releases_with_residual_7d,1);
  assert.equal(shown.note,'this worker can act outside Dalan with its own credentials; a fenced run may still push to GitHub');
});

test('a worker that declares no unmediated effects is freed with no residual', ()=>{
  const {s,clock}=fixture({declared:false});
  submit(s,'mediated'); expire(s,clock,'mediated');
  assert.deepEqual([...s.sweepStaleLeases()],['mediated']);
  const row=hold(s,'mediated');
  assert.equal(row.resolution,'epoch_fenced_no_outside_effect'); assert.equal(row.residual,null);
  assert.equal(s.status().lease_recovery.by_worker.dot.fenced_releases_with_residual_7d,0);
});

test('a write grant still holds the job of a worker that declares unmediated effects', ()=>{
  const {s,clock}=fixture({outside:true,declared:true});
  submit(s,'writer'); expire(s,clock,'writer');
  assert.deepEqual(s.sweepStaleLeases().held,['writer']);
  assert.equal(hold(s,'writer').fence_refused,'outside_effect_tools: fixture_publish');
});

test('doctor shows the declaration in plain words', ()=>{
  const facts={homeSelected:true,running:true,snapshot:{port_bound:true},diskFree:null,resourceOrigin:null,hostReady:true,
    workers:[{name:'dot',last_activity_age_ms:0,unmediated_effects:true},{name:'quiet',last_activity_age_ms:0,unmediated_effects:false}]};
  const result=buildDoctorLayers(facts);
  const w2=result.layers.find(layer=>layer.name==='w2_readiness');
  assert.deepEqual(w2.findings.map(f=>f.id),['worker_unmediated_effects']);
  const text=formatDoctorLayers(result).join('\n');
  assert.match(text,/worker "dot": this worker can act outside Dalan with its own credentials; a fenced run may still push to GitHub/);
  assert.doesNotMatch(text,/stop proof|stop_proved/);
  const old=buildDoctorLayers({...facts,workers:[{name:'dot',last_activity_age_ms:0}]});
  assert.equal(old.layers.find(layer=>layer.name==='w2_readiness').findings.length,0,'an older snapshot without the field adds nothing');
});

// v3 Amendment 6 item 3: a cancel is a stop request, which never frees a lane by itself.
test('cancelling a held job ends it but keeps its lane charged until stop proof', ()=>{
  const {s,clock}=fixture({outside:true});
  submit(s,'cancel-held'); const old=expire(s,clock,'cancel-held');
  assert.deepEqual(s.sweepStaleLeases().held,['cancel-held']); assert.equal(lane(s),1);
  assert.match(s.stopUnprovedView({...old,state:'active'}).stop_unproved.remedy,/Cancelling the job ends it but does not free this lane, because the run may still be working\./);
  const result=s.cancel('cancel-held','owner stop');
  assert.equal(result.status,'cancelled'); assert.equal(result.compute_stopped,false,'a cancel does not claim the run stopped');
  assert.equal(lane(s),1,'the held run still charges its lane');
  assert.equal(hold(s,'cancel-held').resolved_at,null,'the hold stays open');
  assert.ok(refusal(()=>s.progress('cancel-held',old.claim_id,'late note')),'the cancelled run is refused');
  assert.equal(s.status().lease_recovery.by_worker.dot.held_stop_unproved,1);
  assert.match(result.stop_report,/lane remains charged while the stop is unverified/);
  assert.match(refusal(()=>s.finish('cancel-held',old.claim_id,'completed','expired fixture','not retained'))??'',/expired claim cannot submit/);
  assert.equal(s.get('cancel-held').late_evidence,null,'an expired old claim does not add evidence');
  assert.ok(!s.listPending('dot').some(item=>item.request_id==='cancel-held'));
  s.transaction(()=>s.resolveStopUnprovedInTransaction('cancel-held',old.claim_id,'stop_proved','observer:fixture: stopped'));
  assert.equal(lane(s),2,'stop proof frees the lane');
});

test('cancelling a running job with outside effects holds its run and keeps the lane', ()=>{
  const {s}=fixture({outside:true});
  submit(s,'cancel-live'); const c=claim(s,'cancel-live','acq-first');
  s.cancel('cancel-live','owner stop');
  const row=hold(s,'cancel-live');
  assert.equal(row.claim_id,c.claim_id); assert.match(row.reason,/^cancelled: owner stop/); assert.equal(row.resolved_at,null);
  assert.equal(row.fence_refused,'outside_effect_tools: fixture_publish');
  assert.equal(lane(s),1,'the cancel does not free the lane');
  assert.match(refusal(()=>s.finish('cancel-live',c.claim_id,'completed','foreign fixture','not retained','unrelated subject'))??'',/claim/);
  assert.equal(s.get('cancel-live').late_evidence,null);
  const data='x'.repeat(Store.lateEvidenceLimits.result+20);
  assert.match(refusal(()=>s.finish('cancel-live',c.claim_id,'completed','bounded fixture',data))??'',/audit evidence only/);
  assert.equal(s.get('cancel-live').report,null);
  assert.equal(s.get('cancel-live').late_evidence.truncated,true);
  assert.equal(s.db.prepare('SELECT length(result) n FROM late_evidence WHERE request_id=?').get('cancel-live').n,Store.lateEvidenceLimits.result);
  assert.equal(lane(s),1,'late evidence does not prove physical stop');
  assert.throws(()=>s.owner('cancel-live','unrelated fixture'));
  assert.ok(!s.listPending('dot').some(item=>item.request_id==='cancel-live'));

});

test('cancelling a running native protocol job holds its run too', ()=>{
  const {s}=fixture();
  submit(s,'native-cancel'); claim(s,'native-cancel','acq-first');
  s.isProtocolJob=id=>id==='native-cancel';
  // The protocol cancel command runs this same transaction step after its owner-token checks.
  s.transaction(()=>s.cancelInTransaction('native-cancel','owner stop'));
  assert.equal(hold(s,'native-cancel').fence_refused,'native_protocol_job'); assert.equal(lane(s),1);
});

test('cancelling a running no-effect job frees its lane on the fence, with the basis and residual recorded', ()=>{
  const {s}=fixture({declared:true});
  submit(s,'cancel-plain'); const c=claim(s,'cancel-plain','acq-first');
  s.cancel('cancel-plain','owner stop');
  assert.equal(lane(s),2);
  const row=hold(s,'cancel-plain');
  assert.equal(row.resolution,'epoch_fenced_no_outside_effect'); assert.equal(row.residual,'worker_unmediated_effects_possible');
  assert.match(row.reason,/^cancelled: owner stop/); assert.equal(row.resolved_by,'owner');
  assert.ok(refusal(()=>s.progress('cancel-plain',c.claim_id,'late note')),'the fenced run is refused');
});

test('cancelling a running job of a worker without the entry frees its lane at once', ()=>{
  const {s}=fixture({declared:'missing'});
  submit(s,'cancel-missing'); claim(s,'cancel-missing','acq-first');
  s.cancel('cancel-missing','owner stop');
  assert.equal(hold(s,'cancel-missing').residual,'worker_unmediated_effects_possible'); assert.equal(lane(s),2);
});

test('a held return earns one silence interval, and bare repeats do not extend it', ()=>{
  const {s,clock}=fixture({outside:true});
  submit(s,'bounded'); const c=expire(s,clock,'bounded'); s.sweepStaleLeases();
  const back=claim(s,'bounded','acq-first'); // the legitimate held return, at T
  assert.equal(back.claim_id,c.claim_id); assert.equal(back.duplicate,true);
  assert.equal(hold(s,'bounded').resolution,'holder_returned');
  const resumes=()=>s.db.prepare("SELECT at FROM lifecycle_events WHERE request_id='bounded' AND type='claimed' AND reason='resume' ORDER BY rowid").all();
  assert.equal(resumes().length,1,'the return records exactly one resume');
  assert.equal(s.db.prepare('SELECT last_successful_work_at FROM claims WHERE request_id=?').get('bounded').last_successful_work_at,null,'returning is not stamped as work');
  const row=()=>s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('bounded');
  const resumeAt=resumes()[0].at;
  clock.now+=30*MIN;
  assert.equal(claim(s,'bounded','acq-first').duplicate,true,'a bare repeat claim within the interval');
  assert.equal(resumes().length,1,'the bare repeat records no new resume'); assert.equal(resumes()[0].at,resumeAt,'and does not move the baseline');
  clock.now+=29*MIN; // T+59min: still inside the one interval the return earned
  assert.equal(s.silenceExpired(row()),false,'the returned run keeps its slot for one interval');
  clock.now+=2*MIN; // T+61min: the interval is over; the T+30 bare repeat did not extend it to T+90
  assert.equal(s.silenceExpired(row()),true,'one interval only, then silence expires again');
  assert.deepEqual(s.sweepStaleLeases().held,['bounded'],'and the sweep holds it again');
});

// Seen on a new install: one cancel of a running job, and the only worker could take nothing else, for good.
function cancelledRun(declared) {
  const {s,clock}=fixture({declared}); s.capacity=1; s.limits.laneCapacity=1;
  const take=id=>s.claim(id,'dot','local-principal',1,null,'dot','acq-'+id);
  submit(s,'dropped'); take('dropped');
  const cancelled=s.cancel('dropped','not needed'); submit(s,'next');
  return {s,clock,take,cancelled};
}

test('a worker entry written at install gives its only place back at the cancel itself', ()=>{
  const file=join(home,'installed','workers.json'); writeGenericProfile(file,'dot');
  const f=cancelledRun(JSON.parse(readFileSync(file,'utf8')).workers.dot.unmediated_effects);
  assert.ok(f.take('next').claim_id);
});

// The hold was made before a missing entry counted as true. The cancelled run's place must come back after the update.
test('a cancelled job already held for a missing entry gets its place back when that run is out of time', ()=>{
  for(const [entry,residual] of [[{},'worker_unmediated_effects_possible'],[{unmediated_effects:false},null],[null,'worker_unmediated_effects_possible']]) {
    const f=cancelledRun('before');
    assert.equal(hold(f.s,'dropped').fence_refused,'worker_unmediated_effects_undeclared');
    assert.match(f.cancelled.stop_report,/The lane remains charged until that claim's lease is over\./);
    if(entry) f.s.workers=parsed(entry); // null: the worker still says nothing, as one removed from workers.json does
    f.clock.now+=MIN; f.s.sweepStaleLeases();
    assert.throws(()=>f.take('next'),error=>error.code==='capacity_full','the cancelled run may still be working');
    f.clock.now+=HOUR; f.s.sweepStaleLeases();
    assert.ok(f.take('next').claim_id,JSON.stringify(entry));
    const row=hold(f.s,'dropped');
    assert.deepEqual([row.resolution,row.residual],['epoch_fenced_no_outside_effect',residual],JSON.stringify(entry));
  }
});

test('a cancelled job keeps its place when its run could still act through Dalan', ()=>{
  const {s,clock}=fixture({declared:'before',outside:true});
  submit(s,'dropped'); claim(s,'dropped'); s.cancel('dropped','not needed');
  clock.now+=3*HOUR; s.sweepStaleLeases();
  assert.equal(hold(s,'dropped').resolved_at,null); assert.equal(lane(s),1);
});
