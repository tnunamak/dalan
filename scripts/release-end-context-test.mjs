import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { projectWorkerLifecycle } from '../src/worker-claim-projection.mjs';
import { LEGACY_PROFILE } from '../src/workers.mjs';
import { normalizeReleaseEndContext, matchReleaseEndContext } from '../src/release-end-context.mjs';
const disposition={end_kind:'handed_back',detail:'run_ending'};
const options={subject:'local-principal',worker:'dot'};
const pin='2030-01-01T00:00:00.000Z';
function make(){
  const s=new Store(':memory:',{now:()=>Date.parse(pin)});
  s.submit({schema_version:1,request_id:'fixture-release-job',execution_scope:'read-only',brief:'Fixture',inputs:[],expected_output:'Report',consumer:'owner-digest'},{mode:'none'},null,'dot');
  return s;
}
test('typed disposition is optional and does not let workers report bridge darkness',()=>{
  assert.equal(normalizeReleaseEndContext(undefined),null);
  const got=normalizeReleaseEndContext(disposition);
  assert.deepEqual(got,{contract_version:1,...disposition});
  assert.doesNotThrow(()=>matchReleaseEndContext(JSON.stringify(got),normalizeReleaseEndContext({detail:'run_ending',end_kind:'handed_back'})));
  assert.throws(()=>matchReleaseEndContext(JSON.stringify(got),null),{code:'release_end_context_conflict'});
  for(const bad of [null,[],{end_kind:'worker_dark',detail:'unspecified'},{end_kind:'tool_unavailable',detail:'run_ending'},{...disposition,note:'ignored'}])
    assert.throws(()=>normalizeReleaseEndContext(bad),{code:'release_end_context_invalid'});
});
test('invalid release has no side effect and legacy output has its existing shape',()=>{
  const s=make(),id='fixture-release-job';
  try {
    const claim=s.claim(id,'fixture',undefined,'dot');
    assert.throws(()=>s.releaseWorkerClaim(id,claim.claim_id,claim.epoch,'should not be written',{...options,endContext:{end_kind:'worker_dark',detail:'unspecified'}}),{code:'release_end_context_invalid'});
    assert.equal(s.db.prepare('SELECT count(*) n FROM voluntary_release_receipts').get().n,0);
    assert.equal(s.db.prepare('SELECT count(*) n FROM progress WHERE request_id=?').get(id).n,0);
    assert.equal(s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status,'claimed');
    const legacy=s.releaseWorkerClaim(id,claim.claim_id,claim.epoch,undefined,options);
    // A release with no progress also names its hand-back kind (worker-handback); nothing else is added to the legacy shape.
    assert.deepEqual(legacy,{request_id:id,claim_id:claim.claim_id,epoch:claim.epoch,released:true,duplicate:false,handback:'handback_without_progress'});
  } finally{s.db.close();}
});
test('a successor cannot replace a stored exact release disposition',()=>{
  const s=make(),id='fixture-release-job';
  try {
    const first=s.claim(id,'fixture',undefined,'dot');
    const release=(value)=>s.releaseWorkerClaim(id,first.claim_id,first.epoch,undefined,{...options,endContext:value});
    assert.deepEqual(release(disposition).end_context,{contract_version:1,...disposition});
    const next=s.claim(id,'fixture-next',undefined,'dot');
    assert.notEqual(next.claim_id,first.claim_id);
    assert.equal(release(disposition).duplicate,true);
    assert.throws(()=>release({end_kind:'handed_back',detail:'checkpoint_partial'}),{code:'release_end_context_conflict'});
    assert.equal(s.db.prepare('SELECT count(*) n FROM voluntary_release_receipts').get().n,1);
    assert.equal(s.db.prepare('SELECT claim_id FROM claims WHERE request_id=?').get(id).claim_id,next.claim_id);
  } finally{s.db.close();}
});
test('detach context stays owner-visible and fill windows count each exact grant once',async()=>{
  const s=make(),id='fixture-release-job';
  try {
    const first=s.claim(id,'first',undefined,'dot');
    assert.equal(s.get(id).lifecycle_events.some(e=>e.end_context),false);
    // Exercise the same observation boundary without relying on real workspace or runner availability.
    s.db.prepare('UPDATE start_deadlines SET observable=1 WHERE claim_id=?').run(first.claim_id);
    const live={...options,endContext:disposition};
    s.releaseWorkerClaim(id,first.claim_id,first.epoch,'fixture note',live);
    const second=s.claim(id,'second',undefined,'dot');
    assert.equal(s.recordSuccessfulClaimWork(id,second.claim_id,options.subject,options.worker),true);
    s.releaseWorkerClaim(id,second.claim_id,second.epoch,undefined,{...live,endContext:{end_kind:'tool_unavailable',detail:'required_tool_missing'}});
    const third=s.claim(id,'third',undefined,'dot');
    s.releaseWorkerClaim(id,third.claim_id,third.epoch,undefined,options);
    const fourth=s.claim(id,'fourth',undefined,'dot');
    s.recordWorkerRuns(id,fourth.claim_id,{runs:[{command:'fixture',exit_code:0,output_tail:'passed',kind:'check'}],run_limit:null});
    s.finish(id,fourth.claim_id,'completed','fixture','fixture result',options.subject,null,options.worker);
    assert.equal(s.releaseWorkerClaim(id,first.claim_id,first.epoch,undefined,live).duplicate,true);
    const detach=s.get(id).lifecycle_events.filter(event=>event.type==='detach');
    assert.deepEqual(detach.map(e=>e.reason),['worker_released','worker_released','worker_released']);
    assert.deepEqual(detach[0].end_context,{contract_version:1,...disposition});
    assert.equal(detach[0].end_context_source,'worker_reported');
    assert.equal(detach[0].work_observation.classification,'before_observed_work');
    assert.equal(detach[1].work_observation.classification,'after_observed_work');
    assert.equal(detach[1].work_observation.sequence_disagreement,'qualified_observation_without_start_event');
    assert.equal(Object.hasOwn(detach[2],'end_context'),false);
    const workerDetach=projectWorkerLifecycle(detach);
    assert.deepEqual(workerDetach,detach.map(({end_context,end_context_source,work_observation,...event})=>event));
    assert.ok(workerDetach.every(event=>event.reason==='worker_released'&&event.type==='detach'));
    assert.ok(detach[0].end_context,'projecting workers does not strip owner readback');
    const stats=s.releaseFillEvidence();
    assert.deepEqual(stats.grants,{denominator:4,committed_grants:4,observed_starts:1,worker_attested_only_starts:1,unobserved_or_unknown:2,settled_results:1});
    assert.deepEqual(stats.voluntary_returns,{denominator:3,before_observed_work:1,after_observed_work:1,unknown:1,
      reasons:{'handed_back:run_ending':1,'tool_unavailable:required_tool_missing':1,legacy_unlabelled:1},
      sequence_disagreements:{qualified_observation_without_start_event:1}});
    assert.equal(stats.before_observed_is_not_no_work,true);
    assert.equal(stats.attempted_reservations.all_routes,null);
  } finally{s.db.close();}
});
test('a verified start does not disappear from the grant cohort after legacy return and successor',()=>{
 const s=new Store(':memory:',{now:()=>Date.parse('2030-01-01T00:00:00.000Z')});
 try {
  const id='fixture-legacy-work';s.submit({schema_version:1,request_id:id,execution_scope:'read-only',brief:'fixture',inputs:[],expected_output:'Report',consumer:'owner-digest'},{mode:'none'},null,'dot');
  const first=s.claim(id,'fixture',undefined,'dot');
  assert.equal(s.recordSuccessfulClaimWork(id,first.claim_id,'local-principal','dot'),true);
  assert.equal(s.releaseFillEvidence().grants.observed_starts,1);
  s.releaseWorkerClaim(id,first.claim_id,first.epoch,undefined,{subject:'local-principal',worker:'dot'});
  const next=s.claim(id,'fixture-next',undefined,'dot');assert.notEqual(next.claim_id,first.claim_id);
  const fill=s.releaseFillEvidence();
  assert.equal(fill.voluntary_returns.unknown,1);
  assert.equal(fill.grants.observed_starts,1,'prior exact work observation must not disappear');
 } finally {s.db.close();}
});

test('grant and return windows are inclusive at the boundary, with no replay inflation',()=>{
  let now=Date.parse(pin);
  const s=new Store(':memory:',{now:()=>now});
  const id='fixture-release-window', day=86_400_000;
  try {
    s.submit({schema_version:1,request_id:id,execution_scope:'read-only',brief:'Fixture',inputs:[],expected_output:'Report'},{mode:'none'},null,'dot');
    const first=s.claim(id,'fixture');
    assert.equal(s.recordSuccessfulClaimWork(id,first.claim_id,options.subject,options.worker),true);
    now+=1;
    assert.equal(s.recordSuccessfulClaimWork(id,first.claim_id,options.subject,options.worker),true);
    assert.equal(s.db.prepare('SELECT qualified_work_at FROM start_deadlines WHERE claim_id=?').get(first.claim_id).qualified_work_at,pin);
    s.releaseWorkerClaim(id,first.claim_id,first.epoch,undefined,options);
    assert.equal(s.releaseWorkerClaim(id,first.claim_id,first.epoch,undefined,options).duplicate,true);
    const successor=s.claim(id,'fixture-next');
    assert.notEqual(successor.claim_id,first.claim_id);
    const grant=s.db.prepare("SELECT request_id,claim_id,epoch,worker,at,actor FROM lifecycle_events WHERE claim_id=? AND type='claimed'").get(first.claim_id);
    s.db.prepare("INSERT INTO lifecycle_events(request_id,claim_id,epoch,worker,type,at,actor,source) VALUES(?,?,?,?,'claimed',?,?,'live')")
      .run(grant.request_id,grant.claim_id,grant.epoch,grant.worker,new Date(now).toISOString(),grant.actor);
    const boundary=s.releaseFillEvidence(new Date(Date.parse(pin)+day).toISOString());
    assert.equal(boundary.grants.denominator,2);
    assert.equal(boundary.grants.observed_starts,1);
    assert.equal(boundary.voluntary_returns.denominator,1);
    assert.equal(boundary.voluntary_returns.unknown,1);
    const outside=s.releaseFillEvidence(new Date(Date.parse(pin)+day+1).toISOString());
    assert.equal(outside.grants.denominator,1,'a duplicate in the window cannot revive an older grant');
    assert.equal(outside.grants.observed_starts,0,'the successor does not inherit the evidence');
    assert.equal(outside.voluntary_returns.denominator,1,'the return has its own window anchor');
    assert.equal(s.releaseFillEvidence(new Date(Date.parse(pin)+day+2).toISOString()).voluntary_returns.denominator,0);
  } finally{s.db.close();}
});

test('the release diagnostic marks a truncated cohort incomplete',()=>{
  const s=make();
  try {
    s.db.prepare(`WITH RECURSIVE fixture(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM fixture WHERE i<5001)
      INSERT INTO lifecycle_events(request_id,claim_id,epoch,worker,type,at,actor,source)
      SELECT 'fixture-cap-'||i,'fixture-claim-'||i,1,'dot','claimed',?,'worker:fixture','live' FROM fixture`).run(pin);
    const stats=s.releaseFillEvidence(pin);
    assert.equal(stats.complete,false);
    assert.equal(stats.grants.denominator,5000);
    assert.equal(stats.grants.observed_starts,0);
    assert.equal(stats.voluntary_returns.denominator,0);
  } finally{s.db.close();}
});

test('a different or revoked granting connection cannot replay a typed receipt',()=>{
  let originalLive=true;
  const original='fixture-original', other='fixture-other';
  const s=new Store(':memory:',{now:()=>Date.parse(pin),connectionIsLive:id=>id===other||id===original&&originalLive,destinationProfile:()=>LEGACY_PROFILE});
  const id='fixture-release-connection';
  try {
    s.submit({schema_version:1,request_id:id,execution_scope:'read-only',brief:'Fixture',inputs:[],expected_output:'Report'},{mode:'none'},null,'dot');
    const first=s.claim(id,'fixture',options.subject,1,null,options.worker,null,undefined,null,original);
    const release=connectionId=>s.releaseWorkerClaim(id,first.claim_id,first.epoch,undefined,{...options,connectionId,endContext:disposition});
    assert.equal(release(original).duplicate,false);
    assert.equal(release(original).duplicate,true);
    assert.throws(()=>release(other),/invalid release receipt authority/);
    assert.equal(s.db.prepare('SELECT count(*) n FROM voluntary_release_receipts').get().n,1);
    originalLive=false;
    assert.throws(()=>release(original),/connection is not live/);
  } finally{s.db.close();}
});
