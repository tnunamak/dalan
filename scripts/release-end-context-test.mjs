import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.mjs';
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
    assert.deepEqual(legacy,{request_id:id,claim_id:claim.claim_id,epoch:claim.epoch,released:true,duplicate:false});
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
    const stats=s.releaseFillEvidence();
    assert.deepEqual(stats.grants,{denominator:4,committed_grants:4,observed_starts:1,worker_attested_only_starts:1,unobserved_or_unknown:2,settled_results:1});
    assert.deepEqual(stats.voluntary_returns,{denominator:3,before_observed_work:1,after_observed_work:1,unknown:1,
      reasons:{'handed_back:run_ending':1,'tool_unavailable:required_tool_missing':1,legacy_unlabelled:1},
      sequence_disagreements:{qualified_observation_without_start_event:1}});
    assert.equal(stats.before_observed_is_not_no_work,true);
    assert.equal(stats.attempted_reservations.all_routes,null);
  } finally{s.db.close();}
});
