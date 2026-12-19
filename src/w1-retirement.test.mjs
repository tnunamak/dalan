// v3 W1.2 explicit retirement (rows W1-24..W1-32): the owner's audited, opt-in, non-proof release of one held charge.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, loadRedeliveryLimits } from './store.mjs';
import { parseWorkers } from './workers.mjs';
import { ownerIssuerFingerprint } from './w1-retirement.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createToolRegistry } from './tool-registry.mjs';

import { scratchDir } from './test-support/scratch.mjs';
const home=scratchDir('dalan-w1-retire-');
const MIN=60000,HOUR=3600000;
const base={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:HOUR,laneCapacity:3,rewakeMs:90000,rewakeWindowMs:2*HOUR,breakSilenceMs:20*MIN,breakProbeMs:30*MIN,maxClaimsPerHour:30,maxToolCallsPerHour:330,maxResponseBytesPerHour:2500000,providerPhysicalCeiling:{['dot']:8}};
const payload=id=>({schema_version:1,request_id:id,brief:`retire ${id}`,inputs:[],expected_output:'findings',execution_scope:'read-only'});
let n=0;
function grantTool(s,name) {
  s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
    .run(name,'fixture tool','{}',JSON.stringify({kind:'http'}),'0'.repeat(64),s.stamp());
  s.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,?,?)').run(name,'dot',s.stamp(),null,null);
}
// opaque: the hold's only fence refusal is one the bridge cannot clear by revoking a grant (as for a native protocol job),
// so the charge is a candidate for retirement. outside: the worker holds a live write tool the bridge cannot observe, so the old epoch is unfenced.
// The owner issuer: what the server derives from the operator key it verified (src/server.mjs /retire/decide).
const ISSUER=ownerIssuerFingerprint('fixture-operator-key');
function fixture({opaque=true,outside=false,limits=base,horizonMs=null,capacity=3,issuer=ISSUER,file=join(home,`s${n++}.db`)}={}) {
  const clock={now:Date.parse('2026-12-14T00:00:00.000Z')};
  const s=new Store(file,{now:()=>clock.now,capacity,limits,ownerIssuer:issuer,...(horizonMs?{settlement:{intervalMs:0,horizonMs}}:{})});
  if(opaque) s.fenceRefusal=()=>'native_protocol_job';
  if(outside) grantTool(s,'fixture_publish');
  s.startedMs=clock.now-HOUR;
  return {s,clock};
}
const claim=(s,id,acq,cap=3)=>s.claim(id,'dot','local-principal',cap,null,'dot',acq);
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
  assert.equal(typed(()=>s.retire(r.review_id,{actor:'operator',issuer:ISSUER,generation:0})),'disabled');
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
  assert.equal(typed(()=>s.retire(ra.review_id,{actor:'operator',issuer:ISSUER,generation:1})),'cooling');
  clock.now=Date.parse(review(s,'b').cooling_until)+MIN;
  const out=s.retire(ra.review_id,{actor:'operator',issuer:ISSUER,generation:1});
  assert.equal(out.replay,false); assert.equal(out.review.state,'retired_risk_accepted');
  assert.match(out.review.audit.roles,/single owner holds both roles; not independent approval/);
  assert.equal(out.review.audit.stop,'unknown');
  assert.equal(status(s,'a'),'cancelled','the job ends (M-087)'); assert.equal(lane(s),2,'exactly one lane is freed');
  assert.equal(hold(s,'a').resolution,'owner_released'); assert.match(hold(s,'a').resolved_by,/retired_risk_accepted/);
  const notice=s.db.prepare("SELECT * FROM lifecycle_events WHERE request_id='a' AND type='revoke_grant' AND reason LIKE 'retired_risk_accepted%'").all();
  assert.equal(notice.length,1); assert.match(notice[0].reason,/not independent approval/);
  // Exact replay reads the original decision and releases nothing more.
  const again=s.retire(ra.review_id,{actor:'operator',issuer:ISSUER,generation:1});
  assert.equal(again.replay,true); assert.equal(again.review.decided_at,out.review.decided_at);
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='a' AND type='cancelled'").get().n,1);
  // The job is never granted to a new run while the old one may still be working (M-087).
  assert.throws(()=>claim(s,'a','acq-a2'),/cancelled|terminal/);
  // A second debt in the same 24 hours gets allowance_exhausted and stays charged.
  assert.equal(typed(()=>s.retire(review(s,'b').review_id,{actor:'operator',issuer:ISSUER,generation:1})),'allowance_exhausted');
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
  assert.equal(typed(()=>s.retire(id,{actor:'operator',issuer:ISSUER,generation:0})),'stale_generation');
  assert.equal(typed(()=>s.setRetirementPolicy('dot',{generation:0,actor:'operator',enabled:false})),'stale_generation');
  assert.equal(typed(()=>s.retire('*',{actor:'operator',issuer:ISSUER,generation:1})),'review_not_found','no batch or wildcard');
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
  const out=s.retire(linked.review_id,{actor:'operator',issuer:ISSUER,generation:1});
  assert.equal(out.review.state,'retired_risk_accepted'); assert.equal(status(s,'a'),'cancelled');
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
  const out=s.retire(review(s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1});
  assert.equal(out.review.state,'retired_risk_accepted'); assert.equal(out.review.audit.enabled_source,'limits.json held_run_retirement');
  assert.equal(status(s,'a'),'cancelled');
  // false pins it off even when the stored policy was turned on.
  const off=fixture({limits:{...base,heldRunRetirement:{'dot':false}}});
  held(off.s,off.clock,'b'); off.clock.now+=HOUR;
  assert.equal(off.s.retirementPolicy('dot').enabled,false);
  assert.equal(typed(()=>off.s.abandon('b',{actor:'operator'})),'disabled');
});

// ---- audit ruling 12-15 / v3 W1.2: a named terminal unknown, the R1 and R4 conditions, the rolling allowance, the pending bound ----
const T0=Date.parse('2026-12-14T00:00:00.000Z');
const envelope=(s,id)=>({...s.db.prepare("SELECT state,outcome FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id)});
const job=(s,id)=>({...s.db.prepare('SELECT status,cancelled_reason FROM assignments WHERE request_id=?').get(id)});
// Runs fn with the W1 go-live switch on or off, restoring it after.
function mode(on,fn) {
  const before=process.env.DALAN_W1_LIVE;
  if(on) process.env.DALAN_W1_LIVE='1'; else delete process.env.DALAN_W1_LIVE;
  try { return fn(); } finally { if(before===undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE=before; }
}
// A held job past its W4 deadline: ended as execution_unknown, the hold open, the lane charged.
function unknown(extra={}) {
  const f=fixture({horizonMs:3*HOUR,...extra});
  held(f.s,f.clock,'a'); enable(f.s);
  f.clock.now=T0+3*HOUR+MIN;
  assert.deepEqual(f.s.settlement.drain().ended,['a']);
  assert.deepEqual(job(f.s,'a'),{status:'cancelled',cancelled_reason:'execution_unknown'});
  return f;
}

test('W1-23/24: a job ended as execution_unknown is retired without reissue; the lane frees, the receipt stays', ()=>{
  const {s,clock}=unknown();
  assert.equal(lane(s),2,'the lane is charged after the deadline');
  clock.now+=31*MIN;
  const requeues=()=>s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='a' AND type IN ('queued','abandoned')").get().n;
  const before=requeues();
  const out=s.retire(review(s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1});
  assert.equal(out.review.state,'retired_risk_accepted');
  assert.equal(out.review.audit.stop,'unknown');
  assert.equal(lane(s),3,'exactly the one lane frees');
  assert.deepEqual(job(s,'a'),{status:'cancelled',cancelled_reason:'execution_unknown'},'the job stays ended; it is never reissued');
  assert.deepEqual(envelope(s,'a'),{state:'settled',outcome:'execution_unknown'},'the receipt is unchanged');
  assert.equal(hold(s,'a').resolution,'owner_released');
  assert.equal(requeues(),before,'nothing requeues it');
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='a' AND type='revoke_grant' AND reason LIKE 'retired_risk_accepted%'").get().n,1,'one notice intent');
  assert.throws(()=>claim(s,'a','acq-again'),/cancelled|terminal/);
  const again=s.retire(review(s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1});
  assert.equal(again.replay,true); assert.equal(lane(s),3,'a replay releases nothing more');
});

test('W1-25: cooling counts from the terminal settlement as well as from the hold', ()=>{
  const {s,clock}=unknown();
  clock.now+=10*MIN;
  assert.equal(typed(()=>s.retire(review(s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1})),'cooling');
  assert.equal(hold(s,'a').resolved_at,null); assert.equal(lane(s),2);
  clock.now+=21*MIN;
  assert.equal(s.retire(review(s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1}).review.state,'retired_risk_accepted');
});

test('W1-25: terminal settlement journals the debt review in its own transaction, with the 24 h cutoff and 30 min cooling', ()=>{
  const f=fixture({horizonMs:3*HOUR});
  const {s,clock}=f;
  enable(s,{max_pending:1});
  held(s,clock,'a'); held(s,clock,'b');
  assert.equal(review(s,'b'),undefined,'the hold of b found the pool full: no review yet');
  s.db.prepare("UPDATE w1_debt_reviews SET state='retained',reason='test',decided_at=?,decided_by='system' WHERE request_id='a'").run(s.stamp()); // room frees
  clock.now=T0+5*HOUR;
  assert.deepEqual(s.settlement.drain().ended.sort(),['a','b']);
  const r=review(s,'b');
  assert.ok(r,'the settlement of b opened its review');
  assert.equal(r.state,'open');
  assert.equal(Date.parse(r.cutoff_at)-Date.parse(r.opened_at),24*HOUR);
  assert.equal(Date.parse(r.cooling_until)-Date.parse(hold(s,'b').held_at),30*MIN);
  assert.equal(s.db.prepare("SELECT count(*) n FROM w1_debt_reviews WHERE request_id='b'").get().n,1,'exactly one');
});

test('W1-26/32 (audit ruling R4): with the switch on, no recorded provider ceiling makes retirement ineligible; a recorded one admits it', ()=>{
  const none={...base}; delete none.providerPhysicalCeiling;
  const off=fixture({limits:none}); held(off.s,off.clock,'a'); enable(off.s); off.clock.now+=HOUR;
  mode(false,()=>assert.equal(off.s.retire(review(off.s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1}).review.state,'retired_risk_accepted','switch off: as today, no ceiling needed'));
  const f=fixture({limits:none}); held(f.s,f.clock,'a'); enable(f.s); f.clock.now+=HOUR;
  mode(true,()=>{
    assert.equal(typed(()=>f.s.retire(review(f.s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1})),'physical_ceiling_unproven');
    assert.equal(hold(f.s,'a').resolved_at,null);
    assert.equal(review(f.s,'a').disposition,'physical_ceiling_unproven','journaled on the review');
  });
  // A ceiling that leaves no room for one more possibly running execution refuses; one with room admits it.
  const tight=fixture({limits:{...base,providerPhysicalCeiling:{['dot']:1}}}); held(tight.s,tight.clock,'a'); enable(tight.s); tight.clock.now+=HOUR;
  mode(true,()=>assert.equal(typed(()=>tight.s.retire(review(tight.s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1})),'physical_ceiling_exceeded'));
  // The retired charge may still run, and the seat it freed takes new work: the next retirement then has no headroom.
  const room=fixture({limits:{...base,providerPhysicalCeiling:{['dot']:3}}}); enable(room.s,{allowance_per_24h:5});
  held(room.s,room.clock,'a'); held(room.s,room.clock,'b'); room.clock.now+=HOUR;
  mode(true,()=>{
    assert.equal(room.s.retire(review(room.s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1}).review.state,'retired_risk_accepted');
    room.s.submit(payload('c'),{mode:'none'},'','owner'); claim(room.s,'c','acq-c'); // a new job takes the freed seat
    assert.equal(typed(()=>room.s.retire(review(room.s,'b').review_id,{actor:'operator',issuer:ISSUER,generation:1})),'physical_ceiling_exceeded');
  });
});

test('W1-26: the cutoff records the real blocker, never a caller flag', ()=>{
  const none={...base}; delete none.providerPhysicalCeiling;
  const {s,clock}=fixture({limits:none}); held(s,clock,'a'); enable(s);
  clock.now=Date.parse(review(s,'a').cutoff_at);
  mode(true,()=>s.sweepDebtReviews());
  assert.equal(review(s,'a').reason,'physical_ceiling_unproven'); assert.equal(hold(s,'a').resolved_at,null); assert.equal(lane(s),2);
});

test('W1-27 (audit ruling R1): with two enrolled tenants retirement is refused as tenant_partitions_unbuilt; with one the owner holds both roles', ()=>{
  const {s,clock}=fixture(); held(s,clock,'a'); enable(s); clock.now+=HOUR;
  s.pools(); // records the default pool and its one tenant
  const id=review(s,'a').review_id;
  s.withPoolWitness(()=>s.db.prepare("INSERT INTO w1_tenants(pool,tenant,cap_c,generation) VALUES('dot','second',NULL,1)").run());
  mode(true,()=>{
    assert.equal(typed(()=>s.retire(id,{actor:'operator',issuer:ISSUER,generation:1})),'tenant_partitions_unbuilt');
    assert.equal(hold(s,'a').resolved_at,null);
  });
  mode(false,()=>assert.equal(typed(()=>s.retire(id,{actor:'operator',issuer:ISSUER,generation:1})),'tenant_partitions_unbuilt','the switch does not change it (M-238)'));
  const one=fixture(); held(one.s,one.clock,'a'); enable(one.s); one.clock.now+=HOUR;
  mode(true,()=>assert.match(one.s.retire(review(one.s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1}).review.audit.roles,/not independent approval/));
});

test('W1-28: the allowance is per rolling 24 hours: it refills 24 h after the decision, and an expired window retires nothing itself', ()=>{
  const {s,clock}=fixture(); enable(s,{review_ms:7*24*HOUR}); held(s,clock,'a'); held(s,clock,'b'); clock.now+=HOUR;
  s.retire(review(s,'a').review_id,{actor:'operator',issuer:ISSUER,generation:1});
  assert.equal(typed(()=>s.retire(review(s,'b').review_id,{actor:'operator',issuer:ISSUER,generation:1})),'allowance_exhausted');
  const decided=Date.parse(s.db.prepare("SELECT decided_at FROM w1_debt_reviews WHERE request_id='a'").get().decided_at);
  clock.now=decided+24*HOUR-MIN;
  assert.equal(typed(()=>s.retire(review(s,'b').review_id,{actor:'operator',issuer:ISSUER,generation:1})),'allowance_exhausted','still inside the window');
  assert.equal(hold(s,'b').resolved_at,null,'the window never retires anything by itself');
  clock.now=decided+24*HOUR+MIN;
  assert.equal(s.retire(review(s,'b').review_id,{actor:'operator',issuer:ISSUER,generation:1}).review.state,'retired_risk_accepted','a new window, a new allowance');
});

test('W1-31: due decisions are taken in order of original cutoff, then stable sequence', ()=>{
  const {s,clock}=fixture({limits:{...base,laneCapacity:8},capacity:8});
  held(s,clock,'a'); enable(s,{review_ms:2*HOUR}); held(s,clock,'b'); held(s,clock,'c');
  const idOf=rid=>s.db.prepare('SELECT request_id FROM w1_debt_reviews WHERE review_id=?').get(rid).request_id;
  clock.now+=30*HOUR;
  assert.deepEqual(s.sweepDebtReviews().retained.map(idOf),['b','c','a'],'the earlier original cutoff first, though a was journaled first');
  // Reviews with one cutoff come out in the order they were journaled, not in random review-id order.
  const tie=fixture({limits:{...base,laneCapacity:8},capacity:8});
  const ids=[...'abcdefgh'];
  for(const id of ids) { tie.s.submit(payload(id),{mode:'none'},'','owner'); claim(tie.s,id,`acq-${id}`,8); }
  tie.clock.now+=HOUR+MIN;
  assert.equal(tie.s.sweepStaleLeases().held.length,8);
  const journaled=tie.s.db.prepare('SELECT request_id FROM w1_debt_reviews ORDER BY rowid').all().map(r=>r.request_id);
  assert.equal(new Set(tie.s.db.prepare('SELECT cutoff_at FROM w1_debt_reviews').all().map(r=>r.cutoff_at)).size,1,'one cutoff');
  tie.clock.now+=25*HOUR;
  assert.deepEqual(tie.s.sweepDebtReviews().retained.map(rid=>tie.s.db.prepare('SELECT request_id FROM w1_debt_reviews WHERE review_id=?').get(rid).request_id),journaled);
});

test('W1-29: an untrusted clock releases nothing and cannot say the cutoff passed; a trusted one retains at the cutoff', ()=>{
  const {s,clock}=fixture(); held(s,clock,'a'); enable(s); clock.now+=HOUR;
  const id=review(s,'a').review_id;
  const trusted=s.assessClock;
  s.assessClock=()=>({state:'unverified',verified:false,releasable:false,reason:'wall_below_high_water',lower_ms:null});
  assert.equal(typed(()=>s.retire(id,{actor:'operator',issuer:ISSUER,generation:1})),'clock_unverified');
  assert.equal(hold(s,'a').resolved_at,null);
  clock.now=Date.parse(review(s,'a').cutoff_at)+MIN;
  assert.deepEqual(s.sweepDebtReviews().retained,[],'no decision on an untrusted clock');
  assert.equal(review(s,'a').state,'open');
  s.assessClock=trusted;
  assert.deepEqual(s.sweepDebtReviews().retained,[id]);
  assert.equal(review(s,'a').state,'retained'); assert.equal(lane(s),2,'the lane stays charged');
});

test('W1-30: a retained terminal unknown can be re-reviewed once, linked, and an older review cannot be reopened', ()=>{
  const {s,clock}=unknown();
  const first=review(s,'a');
  clock.now=Date.parse(first.cutoff_at)+MIN;
  assert.deepEqual(s.sweepDebtReviews().retained,[first.review_id]);
  const retained=s.db.prepare('SELECT * FROM w1_debt_reviews WHERE review_id=?').get(first.review_id);
  assert.equal(typed(()=>s.retire(first.review_id,{actor:'operator',issuer:ISSUER,generation:1})),'review_retained','the retained decision is not reopened');
  const linked=s.openLinkedReview(first.review_id,{actor:'operator',reason:'late_consent'});
  assert.equal(linked.previous_review_id,first.review_id);
  assert.equal(typed(()=>s.openLinkedReview(first.review_id,{actor:'operator',reason:'new_evidence'})),'review_open','one open review at a time');
  assert.deepEqual(s.db.prepare('SELECT * FROM w1_debt_reviews WHERE review_id=?').get(first.review_id),retained,'the earlier decision is unchanged');
  assert.equal(s.retire(linked.review_id,{actor:'operator',issuer:ISSUER,generation:1}).review.state,'retired_risk_accepted');
  assert.deepEqual(job(s,'a'),{status:'cancelled',cancelled_reason:'execution_unknown'});
  assert.equal(lane(s),3);
});

test('W1-32 (audit ruling R4): limits.json provider_physical_ceiling is a worker -> whole number map, and nothing else is accepted', ()=>{
  const file=join(home,'ceiling-limits.json');
  const write=value=>writeFileSync(file,JSON.stringify(value),{mode:0o600});
  for(const bad of [null,[],{'dot':0},{'dot':'4'},{'dot':1.5},{'dot':1001},{'Bad Name':2}]) { write({provider_physical_ceiling:bad}); assert.throws(()=>loadRedeliveryLimits(file),/invalid provider_physical_ceiling/); }
  write({provider_physical_ceiling:{'dot':4}});
  assert.deepEqual(loadRedeliveryLimits(file).providerPhysicalCeiling,{'dot':4});
  write({});
  assert.equal(loadRedeliveryLimits(file).providerPhysicalCeiling,undefined,'none recorded: retirement is ineligible once W1 is live');
});

// v3 Amendment 12 item 3a: a held push lane is retired only under W1's own conditions. The cooling floor alone is not enough.
test('A12-4 retiring a held push lane is refused when only the cooling floor is met; every W1 condition frees exactly it', ()=>{
  const clock={now:Date.parse('2026-12-14T00:00:00.000Z')};
  const workers=parseWorkers({workers:{'dot':{repos:['owner/example'],worker_push:true,unmediated_effects:false}}},{builtin:true});
  const s=new Store(join(home,`s${n++}.db`),{now:()=>clock.now,capacity:3,limits:base,workers,ownerIssuer:ISSUER});
  s.startedMs=clock.now-HOUR;
  s.submit({schema_version:1,request_id:'a12_retire_job',brief:'change it',inputs:[{github_repo:'owner/example',base_sha:'a'.repeat(40)}],expected_output:'patch',execution_scope:'implementation'},
    {mode:'none'},null,'owner',false,undefined,'normal',{},undefined,null,'dot');
  s.recordWorkerPushAsk('a12_retire_job','owner');
  claim(s,'a12_retire_job','acq-a12');
  assert.equal(s.workerPushGuided('a12_retire_job'),true);
  clock.now+=HOUR+MIN;
  assert.deepEqual(s.sweepStaleLeases().held,['a12_retire_job']);
  const r=review(s,'a12_retire_job');
  assert.equal(Date.parse(r.cooling_until)-Date.parse(hold(s,'a12_retire_job').held_at),30*MIN);
  clock.now+=31*MIN; // the cooling floor is now met, and nothing else is
  assert.equal(s.retirementPolicy('dot').enabled,false,'retirement is off by default');
  assert.equal(typed(()=>s.retire(r.review_id,{actor:'operator',issuer:ISSUER,generation:0})),'disabled','cooling alone does not retire a push lane');
  assert.equal(typed(()=>s.abandon('a12_retire_job',{actor:'operator',reason:'owner wants it back'})),'disabled');
  assert.equal(hold(s,'a12_retire_job').resolved_at,null);assert.equal(status(s,'a12_retire_job'),'claimed');assert.equal(lane(s),2,'the lane stays charged');
  // A worker cannot retire it, whatever the policy.
  enable(s);
  assert.equal(typed(()=>s.retire(r.review_id,{actor:'worker:dot',generation:s.retirementPolicy('dot').generation})),'not_owner');
  assert.equal(hold(s,'a12_retire_job').resolved_at,null);
  // With the switch on, cooling met, before the cutoff and with the allowance left, the owner's decision frees exactly this lane.
  const out=s.retire(r.review_id,{actor:'operator',issuer:ISSUER,generation:s.retirementPolicy('dot').generation});
  assert.equal(out.review.state,'retired_risk_accepted');
  assert.equal(status(s,'a12_retire_job'),'cancelled');assert.equal(lane(s),3,'exactly one lane is freed');
});

// ---- fix wave odl-W2R-347: M-087, M-106, M-238, M-348, M-347 ----
const decide=(s,id,generation=s.retirementPolicy('dot').generation,issuer=ISSUER)=>s.retire(id,{actor:'operator',generation,issuer});
const queuedEvents=(s,id)=>s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='queued'").get(id).n;

// v3:226 (release that seat only; the old lineage restrictions remain), v3:228 (never accept a later overlapping lineage
// because a charge retired), v3:212 (a terminal original is never repeated).
test('M-087: retiring a live held job ends it; it is never requeued, so no second run shares its lineage', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a'); enable(s); clock.now+=HOUR;
  const queued=queuedEvents(s,'a');
  const out=decide(s,review(s,'a').review_id);
  assert.equal(out.review.state,'retired_risk_accepted');
  assert.deepEqual(job(s,'a'),{status:'cancelled',cancelled_reason:'retired_risk_accepted'},'the job ends');
  assert.equal(queuedEvents(s,'a'),queued,'nothing requeues it');
  assert.equal(lane(s),3,'exactly the one seat frees');
  assert.equal(hold(s,'a').resolution,'owner_released');
  assert.deepEqual({...s.db.prepare("SELECT state,epoch FROM claims WHERE request_id='a'").get()},{state:'active',epoch:1},'the old epoch stays fenced on the record');
  assert.throws(()=>claim(s,'a','acq-again'),/cancelled|terminal/,'no new run is granted the same job');
  assert.equal(decide(s,review(s,'a').review_id).replay,true); assert.equal(lane(s),3,'a replay releases nothing more');
});

// v3:228: cooling is 30 minutes after the later of the fence time, a revocation of issued credentials, and any new observation.
test('M-106: a refused call of the held run after its hold restarts the cooling floor; the cutoff never moves', ()=>{
  const {s,clock}=fixture();
  const c=held(s,clock,'a'); enable(s);
  const r=review(s,'a'),heldAt=Date.parse(hold(s,'a').held_at);
  clock.now=heldAt+25*MIN;
  assert.equal(s.recordFencedCallRefusal({request_id:'a',claim_id:c.claim_id,worker:'dot',tool:'progress',error:'lease_expired'}),true);
  clock.now=heldAt+31*MIN;
  assert.equal(typed(()=>decide(s,r.review_id)),'cooling','the run was seen 6 minutes ago');
  assert.equal(JSON.parse(review(s,'a').disposition_json).cooling_until,new Date(heldAt+55*MIN).toISOString());
  assert.equal(review(s,'a').cutoff_at,r.cutoff_at,'a new observation never moves the decision cutoff');
  assert.equal(hold(s,'a').resolved_at,null); assert.equal(lane(s),2);
  clock.now=heldAt+56*MIN;
  const out=decide(s,r.review_id);
  assert.equal(out.review.state,'retired_risk_accepted');
  assert.deepEqual(out.review.audit.last_observation,{kind:'fenced_call_refusal',at:new Date(heldAt+25*MIN).toISOString()});
});

test('M-106: a legacy revoke lacking grant and request IDs conservatively restarts the cooling floor', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a'); enable(s);
  const heldAt=Date.parse(hold(s,'a').held_at);
  clock.now=heldAt+20*MIN;
  s.db.prepare("INSERT INTO tool_registry_log(at,kind,tool,worker,outcome) VALUES(?,'revoke','fixture_publish','dot','ok')").run(s.stamp());
  clock.now=heldAt+31*MIN;
  assert.equal(typed(()=>decide(s,review(s,'a').review_id)),'cooling');
  clock.now=heldAt+51*MIN;
  assert.equal(decide(s,review(s,'a').review_id).review.audit.last_observation.kind,'grant_revoked');
});

function revocationFixture() {
  const {s,clock}=fixture();
  const registry=createToolRegistry({store:s,handlers:{fixture_probe:{
    prepareGrant:({scope})=>({request_id:scope.request_id,expires_at:scope.expires_at}),
    authorizeGrant:()=>false,
  }}});
  const start=clock.now;
  registry.register({name:'fixture_probe',class:'read',description:'inert test registry entry',
    inputSchema:{type:'object',properties:{},additionalProperties:false},handler:{kind:'fixture_probe'}});
  const issue=(request_id)=>registry.grant('fixture_probe','dot',{request_id,expires_at:new Date(start+9*HOUR).toISOString()});
  s.submit(payload('a'),{mode:'none'},'','owner');
  issue('a'); // A job attachment may be granted when submitted, before the worker claims it.
  clock.now+=MIN;
  claim(s,'a','acq-a');
  clock.now=start+HOUR+2*MIN;
  assert.deepEqual(s.sweepStaleLeases().held,['a']);
  enable(s);
  return {s,clock,registry,issue,heldAt:clock.now};
}

test('a new revoke of the held job grant records exact provenance and restarts cooling', ()=>{
  const {s,clock,registry,heldAt}=revocationFixture();
  clock.now=heldAt+20*MIN;
  registry.revoke('fixture_probe','dot');
  clock.now=heldAt+31*MIN;
  assert.equal(typed(()=>decide(s,review(s,'a').review_id)),'cooling');
  clock.now=heldAt+51*MIN;
  assert.equal(decide(s,review(s,'a').review_id).review.audit.last_observation.kind,'grant_revoked');
  const issued=s.db.prepare("SELECT id FROM tool_registry_log WHERE kind='grant'").get();
  const revoked=s.db.prepare("SELECT grant_id,request_id FROM tool_registry_log WHERE kind='revoke'").get();
  assert.equal(revoked.grant_id,issued.id);
  assert.equal(revoked.request_id,'a');
});

for(const given of ['another job','the same job after the hold']) {
  test(`the exact newer revoke of ${given} does not borrow the held grant's history`, ()=>{
    const {s,clock,registry,issue,heldAt}=revocationFixture();
    clock.now=heldAt+5*MIN;
    issue(given==='another job'?'b':'a');
    clock.now=heldAt+20*MIN;
    registry.revoke('fixture_probe','dot');
    clock.now=heldAt+31*MIN;
    const out=decide(s,review(s,'a').review_id);
    assert.equal(out.review.audit.last_observation,null);
  });
}

// Amendment 1 item 5: fail it if an owner signed alone while a distinct principal exists. The switch does not change that.
test('M-238: with two enrolled tenants retirement is refused with the W1 switch off too', ()=>{
  const {s,clock}=fixture(); held(s,clock,'a'); enable(s); clock.now+=HOUR;
  s.pools();
  s.withPoolWitness(()=>s.db.prepare("INSERT INTO w1_tenants(pool,tenant,cap_c,generation) VALUES('dot','second',NULL,1)").run());
  const lanesBefore=lane(s);
  mode(false,()=>assert.equal(typed(()=>decide(s,review(s,'a').review_id)),'tenant_partitions_unbuilt'));
  assert.equal(hold(s,'a').resolved_at,null); assert.equal(lane(s),lanesBefore,'the refusal frees no lane');
});

// v3:230: refuse a stale role/policy generation. A decision must name the generation it saw.
test('M-348: a plain abandon names no policy generation, so it never retires; the decision must name the current one', ()=>{
  const {s,clock}=fixture(); held(s,clock,'a'); enable(s); clock.now+=HOUR;
  assert.equal(typed(()=>s.abandon('a',{actor:'operator',reason:'free it'})),'generation_required');
  assert.equal(hold(s,'a').resolved_at,null); assert.equal(status(s,'a'),'claimed'); assert.equal(lane(s),2);
  assert.equal(review(s,'a').disposition,'generation_required','the refusal is journaled on the review');
  assert.equal(typed(()=>decide(s,review(s,'a').review_id,0)),'stale_generation');
  assert.equal(decide(s,review(s,'a').review_id,1).review.state,'retired_risk_accepted');
});

// v3:228 (journal the obligation with an explicit next owner), v3:230 (immutable audit issuer; refuse unsigned prose) and
// Amendment 1 item 2 (one owner holds both roles; not independent approval). Signature by a distinct operator, the tenant
// dimension and the second principal stay deferred by Amendment 1 item 4.
test('M-347: a review names its next owner; only the owner issuer decides, and the record carries both', ()=>{
  const {s,clock}=fixture(); held(s,clock,'a'); held(s,clock,'b'); enable(s,{allowance_per_24h:2}); clock.now+=HOUR;
  const r=review(s,'a');
  assert.equal(r.next_owner,'owner','the obligation names its next owner when it opens');
  assert.equal(typed(()=>s.retire(r.review_id,{actor:'operator',generation:1})),'issuer_unverified','an actor string alone cannot decide');
  assert.equal(typed(()=>decide(s,r.review_id,1,ownerIssuerFingerprint('another-key'))),'issuer_unverified','another key cannot decide');
  assert.equal(hold(s,'a').resolved_at,null);
  const bare=fixture({issuer:null}); held(bare.s,bare.clock,'a'); enable(bare.s); bare.clock.now+=HOUR;
  assert.equal(typed(()=>decide(bare.s,review(bare.s,'a').review_id)),'issuer_unverified','a store with no owner issuer cannot retire');
  s.db.prepare('UPDATE w1_debt_reviews SET next_owner=NULL WHERE review_id=?').run(review(s,'b').review_id);
  assert.equal(typed(()=>decide(s,review(s,'b').review_id)),'next_owner_missing');
  assert.equal(hold(s,'b').resolved_at,null);
  const out=decide(s,r.review_id);
  assert.equal(out.review.next_owner,'owner'); assert.equal(out.review.issuer,ISSUER);
  const audit=out.review.audit;
  assert.equal(audit.next_owner,'owner'); assert.equal(audit.issuer,ISSUER); assert.equal(audit.tenant,'owner');
  assert.equal(audit.charge.held_at,r.held_at,'the decision is bound to this charge generation');
  assert.match(audit.roles,/not independent approval/);
  assert.match(audit.deferred,/Amendment 1 item 4/);
});

test('M-347: an older database gains next_owner and issuer, and its open reviews name the one owner', ()=>{
  const file=join(home,`s${n++}.db`);
  const first=fixture({file}); held(first.s,first.clock,'a'); first.s.db.close();
  const old=new DatabaseSync(file);
  old.exec('ALTER TABLE w1_debt_reviews DROP COLUMN next_owner; ALTER TABLE w1_debt_reviews DROP COLUMN issuer;');
  old.close();
  const again=fixture({file});
  assert.equal(review(again.s,'a').next_owner,'owner');
  assert.equal(review(again.s,'a').issuer,null);
  again.s.db.close();
  assert.equal(review(fixture({file}).s,'a').next_owner,'owner','opening it again changes nothing');
});

// R-055 (v3:226): a held charge whose job later finished (under a newer epoch) is already ended. Retirement frees only the old
// hold; it must not try to cancel a finished job, which throws and rolls the whole retirement back.
test('R-055: retiring the old hold of a job that already finished frees the lane and leaves the job finished', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a'); enable(s); clock.now+=HOUR;
  s.db.prepare("UPDATE assignments SET status='finished' WHERE request_id='a'").run();
  const out=decide(s,review(s,'a').review_id);
  assert.equal(out.review.state,'retired_risk_accepted');
  assert.equal(out.released.status,'finished','the job keeps its end; it is not cancelled');
  assert.equal(status(s,'a'),'finished');
  assert.equal(hold(s,'a').resolution,'owner_released'); assert.equal(lane(s),3,'the lane is freed');
  assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id='a' AND type='cancelled'").get().n,0);
});

const scoped=pool=>'@'+pool; // an assignment-scoped grant row is keyed '@<worker>'
// R-056 (v3:228): only a credential issued to the held run before its hold restarts cooling.
test('R-056: grant churn after the hold, or of another job, does not extend the cooling floor', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a'); enable(s);
  const heldAt=Date.parse(hold(s,'a').held_at),iso=ms=>new Date(ms).toISOString();
  const tool=name=>s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
    .run(name,'fixture tool','{}',JSON.stringify({kind:'http'}),'0'.repeat(64),s.stamp());
  const log=(kind,name,at)=>s.db.prepare("INSERT INTO tool_registry_log(at,kind,tool,worker,outcome) VALUES(?,?,?,'dot','ok')").run(iso(at),kind,name);
  // A grant made after the hold and revoked at +20 min; a worker grant made after the hold that expired at +20 min;
  // and an assignment grant of another job that expired at +20 min.
  tool('later_tool'); log('grant','later_tool',heldAt+5*MIN); log('revoke','later_tool',heldAt+20*MIN);
  tool('later_expiring');
  s.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,?,NULL)').run('later_expiring','dot',iso(heldAt+5*MIN),iso(heldAt+20*MIN));
  tool('other_job');
  s.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,NULL,?)')
    .run('other_job',scoped('dot'),iso(heldAt-5*MIN),JSON.stringify({request_id:'someone-else',expires_at:iso(heldAt+20*MIN)}));
  clock.now=heldAt+31*MIN;
  const out=decide(s,review(s,'a').review_id);
  assert.equal(out.review.state,'retired_risk_accepted','cooling ran from the hold only');
  assert.equal(out.review.audit.last_observation,null);
});

test('R-056: a credential issued before the hold that expires after it still restarts cooling, in either grant form', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a'); enable(s);
  const heldAt=Date.parse(hold(s,'a').held_at),iso=ms=>new Date(ms).toISOString();
  s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES('job_tool','t','{}','write',?,?,1,?)")
    .run(JSON.stringify({kind:'http'}),'0'.repeat(64),s.stamp());
  s.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,NULL,?)')
    .run('job_tool',scoped('dot'),iso(heldAt-5*MIN),JSON.stringify({request_id:'a',expires_at:iso(heldAt+20*MIN)}));
  clock.now=heldAt+31*MIN;
  assert.equal(typed(()=>decide(s,review(s,'a').review_id)),'cooling','the job-scoped credential expired 11 minutes ago');
  clock.now=heldAt+51*MIN;
  assert.equal(decide(s,review(s,'a').review_id).review.audit.last_observation.kind,'grant_expired');
});

// R-063 (v3:230): an exact replay reads the original decision, even when the issuer no longer verifies.
test('R-063: an exact replay of a decided retirement is returned after the operator key changed; a new decision still needs the issuer', ()=>{
  const {s,clock}=fixture();
  held(s,clock,'a'); held(s,clock,'b'); enable(s,{allowance_per_24h:2}); clock.now+=HOUR;
  const a=review(s,'a').review_id,b=review(s,'b').review_id;
  const first=decide(s,a);
  s.ownerIssuer=ownerIssuerFingerprint('rotated-operator-key');
  const again=decide(s,a,1,ISSUER);
  assert.equal(again.replay,true); assert.equal(again.review.decided_at,first.review.decided_at);
  assert.equal(typed(()=>decide(s,a,2,ISSUER)),'issuer_unverified','a mismatched generation cannot replay after rotation');
  assert.equal(typed(()=>decide(s,a,2,s.ownerIssuer)),'stale_generation','a new issuer cannot read a different generation as an exact replay');
  assert.equal(typed(()=>s.retire(a,{actor:'worker:local-principal',generation:1,issuer:ISSUER})),'not_owner','a replay still needs an owner actor');
  assert.equal(typed(()=>decide(s,b,1,ISSUER)),'issuer_unverified','an undecided review is not decided on the stale issuer');
  assert.equal(hold(s,'b').resolved_at,null);
});
