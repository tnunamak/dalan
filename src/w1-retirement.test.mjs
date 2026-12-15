// v3 W1.2 explicit retirement (rows W1-24..W1-32): the owner's audited, opt-in, non-proof release of one held charge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, loadRedeliveryLimits } from './store.mjs';

import { scratchDir } from './test-support/scratch.mjs';
const home=scratchDir('dalan-w1-retire-');
const MIN=60000,HOUR=3600000;
const base={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR,laneCapacity:3,rewakeMs:90000,rewakeWindowMs:2*HOUR,breakSilenceMs:20*MIN,breakProbeMs:30*MIN,maxClaimsPerHour:30,maxToolCallsPerHour:330,maxResponseBytesPerHour:2500000};
const payload=id=>({schema_version:1,request_id:id,brief:`retire ${id}`,inputs:[],expected_output:'findings',execution_scope:'read-only'});
let n=0;
function grantTool(s,name) {
  s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
    .run(name,'fixture tool','{}',JSON.stringify({kind:'http'}),'0'.repeat(64),s.stamp());
  s.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,?,?)').run(name,'dot',s.stamp(),null,null);
}
// opaque: the hold's only fence refusal is one the bridge cannot clear by revoking a grant (as for a native protocol job),
// so the charge is a candidate for retirement. outside: the worker holds a live write tool the bridge cannot observe, so the old epoch is unfenced.
function fixture({opaque=true,outside=false,limits=base}={}) {
  const clock={now:Date.parse('2026-12-14T00:00:00.000Z')};
  const s=new Store(join(home,`s${n++}.db`),{now:()=>clock.now,capacity:3,limits});
  if(opaque) s.fenceRefusal=()=>'native_protocol_job';
  if(outside) grantTool(s,'fixture_publish');
  s.startedMs=clock.now-HOUR;
  return {s,clock};
}
const claim=(s,id,acq)=>s.claim(id,'dot','local-principal',3,null,'dot',acq);
function held(s,clock,id) {
  s.submit(payload(id),{mode:'none'},'','owner');
  const c=claim(s,id,`acq-${id}`);
  clock.now+=HOUR+MIN;
  assert.deepEqual(s.sweepStaleLeases().held,[id]);
  return c;
}
const status=(s,id)=>s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status;
const hold=(s,id)=>s.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=? ORDER BY epoch DESC LIMIT 1').get(id);
const review=(s,id)=>s.db.prepare('SELECT * FROM w1_debt_reviews WHERE request_id=? ORDER BY opened_at DESC,rowid DESC LIMIT 1').get(id);
const lane=s=>s.freeLanes('local-principal','dot',3,3);
const typed=fn=>{try {fn();} catch(error) {try {return JSON.parse(error.message).error;} catch {return error.message;}} return null;};
const enable=(s,changes={})=>s.setRetirementPolicy('dot',{generation:s.retirementPolicy('dot').generation,actor:'operator',enabled:true,...changes});

test('a hold opens one debt review; retirement is off by default and the hold stays', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a');
  const r=review(s,'a');
  assert.equal(r.state,'open'); assert.equal(r.pool,'dot');
  assert.equal(Date.parse(r.cooling_until)-Date.parse(hold(s,'a').held_at),30*MIN);
  assert.equal(Date.parse(r.cutoff_at)-Date.parse(r.opened_at),24*HOUR);
  assert.equal(s.retirementPolicy('dot').enabled,false);
  clock.now+=HOUR;
  assert.equal(typed(()=>s.abandon('a',{actor:'operator',reason:'owner wants it back'})),'disabled','operator abandon of a held claim is refused');
  assert.equal(typed(()=>s.retire(r.review_id,{actor:'operator',generation:0})),'disabled');
  assert.equal(hold(s,'a').resolved_at,null); assert.equal(status(s,'a'),'claimed'); assert.equal(lane(s),2,'the lane stays charged');
  assert.equal(review(s,'a').state,'open');
});

test('enabled but cooling refuses; after cooling one retirement frees exactly one lane, audited, with a notice', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a'); held(s,clock,'b');
  assert.equal(lane(s),1);
  const policy=enable(s);
  assert.equal(policy.generation,1);
  clock.now-=HOUR+MIN; // back inside a's cooling floor (b was held one hour later)
  const ra=review(s,'a');
  clock.now=Date.parse(ra.cooling_until)-MIN;
  assert.equal(typed(()=>s.retire(ra.review_id,{actor:'operator',generation:1})),'cooling');
  clock.now=Date.parse(review(s,'b').cooling_until)+MIN;
  const out=s.retire(ra.review_id,{actor:'operator',generation:1});
  assert.equal(out.replay,false); assert.equal(out.review.state,'retired_risk_accepted');
  assert.match(out.review.audit.roles,/single owner holds both roles; not independent approval/);
  assert.equal(out.review.audit.stop,'unknown');
  assert.equal(status(s,'a'),'queued'); assert.equal(lane(s),2,'exactly one lane is freed');
  assert.equal(hold(s,'a').resolution,'owner_released'); assert.match(hold(s,'a').resolved_by,/retired_risk_accepted/);
  const notice=s.db.prepare("SELECT * FROM lifecycle_events WHERE request_id='a' AND type='revoke_grant' AND reason LIKE 'retired_risk_accepted%'").all();
  assert.equal(notice.length,1); assert.match(notice[0].reason,/not independent approval/);
  // Exact replay reads the original decision and releases nothing more.
  const again=s.retire(ra.review_id,{actor:'operator',generation:1});
  assert.equal(again.replay,true); assert.equal(again.review.decided_at,out.review.decided_at);
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='a' AND type='abandoned'").get().n,1);
  // The next run of the job is warned that the old run may still be working.
  const next=claim(s,'a','acq-a2');
  assert.equal(next.previous_run.stop,'unproved');
  // A second debt in the same 24 hours gets allowance_exhausted and stays charged.
  assert.equal(typed(()=>s.retire(review(s,'b').review_id,{actor:'operator',generation:1})),'allowance_exhausted');
  assert.equal(typed(()=>s.abandon('b',{actor:'operator'})),'allowance_exhausted');
  assert.equal(hold(s,'b').resolved_at,null); assert.equal(status(s,'b'),'claimed');
  assert.equal(review(s,'b').disposition,'allowance_exhausted','the refusal is journaled on the open review');
  assert.equal(review(s,'b').state,'open');
  // Expiry of the allowance window retires nothing by itself: at b's cutoff it is retained with its journaled disposition.
  clock.now+=24*HOUR;
  s.sweepDebtReviews();
  assert.equal(review(s,'b').state,'retained'); assert.equal(review(s,'b').reason,'allowance_exhausted');
  assert.equal(status(s,'b'),'claimed');
});

test('a worker cannot decide, set policy or relink; a stale generation is refused', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a'); enable(s); clock.now+=HOUR;
  const id=review(s,'a').review_id;
  assert.equal(typed(()=>s.retire(id,{actor:'worker:local-principal',generation:1})),'not_owner');
  assert.equal(typed(()=>s.setRetirementPolicy('dot',{generation:1,actor:'worker:local-principal',allowance_per_24h:5})),'not_owner');
  assert.equal(typed(()=>s.retire(id,{actor:'operator',generation:0})),'stale_generation');
  assert.equal(typed(()=>s.setRetirementPolicy('dot',{generation:0,actor:'operator',enabled:false})),'stale_generation');
  assert.equal(typed(()=>s.retire('*',{actor:'operator',generation:1})),'review_not_found','no batch or wildcard');
  assert.equal(hold(s,'a').resolved_at,null);
});

test('cutoff without a decision retains the charge; a linked re-review gets a new id and the old stays immutable', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a');
  const first=review(s,'a');
  clock.now=Date.parse(first.cutoff_at);
  assert.deepEqual(s.sweepDebtReviews().retained,[first.review_id]);
  const retained=review(s,'a');
  assert.equal(retained.state,'retained'); assert.equal(retained.reason,'disabled');
  assert.equal(status(s,'a'),'claimed'); assert.equal(lane(s),2,'reaching cutoff never frees the lane');
  assert.equal(s.sweepDebtReviews().opened.length,0,'no automatic new review');
  assert.throws(()=>s.db.prepare("UPDATE w1_debt_reviews SET reason='x' WHERE review_id=?").run(first.review_id),/immutable/);
  assert.throws(()=>s.db.prepare('DELETE FROM w1_debt_reviews WHERE review_id=?').run(first.review_id),/append-only/);
  assert.equal(typed(()=>s.abandon('a',{actor:'operator'})),'review_retained');
  enable(s);
  const linked=s.openLinkedReview(first.review_id,{actor:'operator',reason:'late_consent'});
  assert.notEqual(linked.review_id,first.review_id); assert.equal(linked.previous_review_id,first.review_id);
  assert.equal(linked.cooling_until,first.cooling_until,'cooling is never extended');
  assert.ok(Date.parse(linked.cutoff_at)>Date.parse(first.cutoff_at));
  assert.deepEqual(s.db.prepare('SELECT * FROM w1_debt_reviews WHERE review_id=?').get(first.review_id),retained,'the previous decision is unchanged');
  assert.equal(typed(()=>s.openLinkedReview(first.review_id,{actor:'operator',reason:'new_evidence'})),'review_open');
  const out=s.retire(linked.review_id,{actor:'operator',generation:1});
  assert.equal(out.review.state,'retired_risk_accepted'); assert.equal(status(s,'a'),'queued');
});

test('a live write tool grant leaves the old epoch unfenced', ()=>{
  const {s,clock}=fixture({opaque:false,outside:true});
  held(s,clock,'a'); enable(s); clock.now+=HOUR;
  assert.equal(typed(()=>s.abandon('a',{actor:'operator'})),'old_epoch_unfenced');
  assert.equal(hold(s,'a').resolved_at,null);
});

// Review P2-3 (W1-20/22): after the disclosure mark, revoking a grant no longer frees the lane by itself. The owner guidance names
// the two real exits, in the words of the held_stop_unproved notice (src/alerts.mjs).
test('the guidance for a live tool grant names the real exits: the host shows the run stopped, or the owner retires the charge',()=>{
  const {s,clock}=fixture({opaque:false,outside:true});
  held(s,clock,'a'); enable(s); clock.now+=HOUR;
  let message='';
  try { s.abandon('a',{actor:'operator'}); } catch(error) { message=JSON.parse(error.message).message; }
  assert.match(message,/host shows the run stopped/);
  assert.match(message,/dalan retire/);
  assert.match(message,/off by default/);
  assert.doesNotMatch(message,/the bridge then releases the lane/,'the stale promise that revoking frees the lane');
  assert.doesNotMatch(message,/needs no retirement/);
});

test('the run releasing or coming back is unchanged, and closes the review', ()=>{
  const {s,clock}=fixture();
  const c=held(s,clock,'a'), d=held(s,clock,'b');
  const receipt=s.releaseWorkerClaim('a',c.claim_id,c.epoch,'giving it back');
  assert.ok(receipt.released); assert.equal(hold(s,'a').resolution,'worker_released'); assert.equal(status(s,'a'),'queued');
  s.progress('b',d.claim_id,'still here');
  assert.equal(hold(s,'b').resolution,'holder_returned');
  s.sweepDebtReviews();
  assert.equal(review(s,'a').reason,'charge_resolved: worker_released');
  assert.equal(review(s,'b').reason,'charge_resolved: holder_returned');
  assert.equal(s.db.prepare("SELECT count(*) n FROM w1_debt_reviews WHERE state='retired_risk_accepted'").get().n,0);
});

test('pending reviews are bounded per pool; the sweep opens the waiting one when room frees', ()=>{
  const {s,clock}=fixture();
  enable(s,{max_pending:1});
  const c=held(s,clock,'a'); held(s,clock,'b');
  assert.ok(review(s,'a')); assert.equal(review(s,'b'),undefined,'review_capacity: the hold stands without a review');
  assert.equal(hold(s,'b').resolved_at,null);
  s.releaseWorkerClaim('a',c.claim_id,c.epoch,'done');
  const swept=s.sweepDebtReviews();
  assert.equal(swept.opened.length,1); assert.equal(review(s,'b').state,'open');
});

test('an owner abandon of an expired claim the sweep has not held yet is refused: its cooling has not started', ()=>{
  const {s,clock}=fixture();
  enable(s);
  s.submit(payload('a'),{mode:'none'},'','owner'); claim(s,'a','acq-a');
  clock.now+=HOUR+MIN;
  assert.equal(typed(()=>s.abandon('a',{actor:'operator'})),'cooling');
  assert.equal(status(s,'a'),'claimed');
  assert.deepEqual(s.sweepStaleLeases().held,['a'],'the sweep still holds it');
  assert.equal(review(s,'a').state,'open');
});

test('a held run whose old epoch is now fenced with no outside effect needs no retirement', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a'); enable(s); clock.now+=HOUR;
  delete s.fenceRefusal; // the native-protocol stand-in is gone: nothing outside the fence remains
  assert.equal(typed(()=>s.abandon('a',{actor:'operator'})),'epoch_fenced_no_outside_effect');
  assert.equal(s.db.prepare("SELECT count(*) n FROM w1_debt_reviews WHERE state='retired_risk_accepted'").get().n,0);
});

test('one limits.json setting, held_run_retirement, turns retirement on for a worker without a code change', ()=>{
  const file=join(home,'limits.json');
  const write=value=>writeFileSync(file,JSON.stringify(value),{mode:0o600});
  for(const bad of [null,[],{'dot':'yes'},{'Bad Name':true}]) { write({held_run_retirement:bad}); assert.throws(()=>loadRedeliveryLimits(file),/invalid held_run_retirement/); }
  write({held_run_retirement:{'dot':true}});
  const limits={...base,heldRunRetirement:loadRedeliveryLimits(file).heldRunRetirement};
  const {s,clock}=fixture({limits});
  held(s,clock,'a');
  const policy=s.retirementPolicy('dot');
  assert.equal(policy.enabled,true); assert.equal(policy.enabled_source,'limits.json held_run_retirement'); assert.equal(policy.generation,0);
  assert.equal(typed(()=>s.setRetirementPolicy('dot',{generation:0,actor:'operator',enabled:false})),'enabled_by_limits_json');
  assert.equal(s.setRetirementPolicy('dot',{generation:0,actor:'operator',allowance_per_24h:2}).enabled,true,'other fields still change by CLI');
  assert.equal(s.db.prepare("SELECT enabled FROM w1_retirement_policy WHERE pool='dot'").get().enabled,0,'the stored switch is untouched');
  clock.now+=HOUR;
  const out=s.retire(review(s,'a').review_id,{actor:'operator',generation:1});
  assert.equal(out.review.state,'retired_risk_accepted'); assert.equal(out.review.audit.enabled_source,'limits.json held_run_retirement');
  assert.equal(status(s,'a'),'queued');
  // false pins it off even when the stored policy was turned on.
  const off=fixture({limits:{...base,heldRunRetirement:{'dot':false}}});
  held(off.s,off.clock,'b'); off.clock.now+=HOUR;
  assert.equal(off.s.retirementPolicy('dot').enabled,false);
  assert.equal(typed(()=>off.s.abandon('b',{actor:'operator'})),'disabled');
});
