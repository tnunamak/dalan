#!/usr/bin/env node
// Failure classification: structured worker signals win, prose is only a labelled fallback,
// and usage_cap/provider_refusal are typed instead of folded into usage_break/worker_blocked.
import assert from 'node:assert/strict';
import { failureTypes, inferWorkerReport, workerFailureTypes } from '../src/failure-type.mjs';

assert.ok(failureTypes.includes('usage_cap'));
assert.ok(failureTypes.includes('provider_refusal'));
assert.deepEqual(inferWorkerReport({outcome:'failed',failure_type:'usage_cap',summary:'adapter error, socket hang up'}),
  {type:'usage_cap',source:'worker_reported_structured'});
assert.deepEqual(inferWorkerReport({outcome:'blocked',failure_type:'provider_refusal',result:'usage limit reached'}),
  {type:'provider_refusal',source:'worker_reported_structured'});
assert.deepEqual(inferWorkerReport({outcome:'refused_by_provider',result:'Policy requires additional authorization.'}),
  {type:'provider_refusal',source:'worker_reported_outcome'});
assert.deepEqual(inferWorkerReport({outcome:'failed',failure_type:'made_up',summary:'monthly usage cap reached'}),
  {type:'usage_cap',source:'worker_text_inference'});
assert.deepEqual(inferWorkerReport({outcome:'failed',summary:'rate limit, try again after 9'}),
  {type:'usage_break',source:'worker_text_inference'});
assert.equal(inferWorkerReport({outcome:'completed',failure_type:'usage_cap'}),null);
console.log('failure-type-test ok');

assert.deepEqual(inferWorkerReport({outcome:'refused_by_provider',failure_type:'usage_break'}),{type:'provider_refusal',source:'worker_reported_outcome'});
assert.equal(inferWorkerReport({outcome:'failed',summary:'quota exceeded, retry in 60s'}).type,'usage_break');
assert.equal(inferWorkerReport({outcome:'failed',summary:'retry cap reached'}).type,'unknown');
assert.equal(inferWorkerReport({outcome:'failed',summary:'spending limit'}).type,'unknown');
assert.equal(inferWorkerReport({outcome:'failed',failure_type:'owner_cancelled'}).type,'unknown');
assert.equal(inferWorkerReport({outcome:'failed',failureType:'usage_cap'}).type,'unknown');

const {Store}=await import('../src/store.mjs');
const {lifecycleAdvice}=await import('../src/requester-advice.mjs');
const {mkdtempSync,rmSync}=await import('node:fs');
const {join}=await import('node:path');
const {tmpdir}=await import('node:os');
const fixture=mkdtempSync(join(tmpdir(),'failure-type-'));
const file=join(fixture,'bridge.db');
let store;
try {
  store=new Store(file);
  function start(id) {
    const payload={schema_version:1,request_id:id,brief:'Inert failure report',inputs:[],execution_scope:'read-only',expected_output:'fixture'};
    store.submit(payload,{mode:'none'},null,'fixture-owner');
    return store.claim(id,'fixture-worker','local-principal',10).claim_id;
  }
  const finish=(id,claim,label,outcome='failed',s='A worker fixture')=>
    store.finish(id,claim,outcome,s,s,'local-principal',null,'dot',null,null,null,[],[],label);
  const legacy='legacy_quota_report';
  finish(legacy,start(legacy),undefined,'failed','quota exceeded, retry in 60s');
  // Emulate a populated schema-89 database from before the nullable column existed.
  store.db.exec('ALTER TABLE reports DROP COLUMN failure_type');
  store.db.exec('ALTER TABLE late_evidence DROP COLUMN failure_type');
  store.db.exec('ALTER TABLE late_evidence DROP COLUMN full_fields_v2_sha256');
  store.db.close();
  store=new Store(file);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,92);
  assert.equal(store.get(legacy).failure_type,'usage_break');
  assert.equal(store.get(legacy).report.failure_type,undefined);
  assert.equal(lifecycleAdvice(store.get(legacy)).length,0);

  const typed='typed_worker_failure', claim=start(typed);
  assert.throws(()=>finish(typed,claim,'owner_cancelled'),{code:'invalid_failure_type'});
  assert.equal(store.get(typed).report,null);
  const receipt=finish(typed,claim,'usage_cap');
  assert.equal(finish(typed,claim,'usage_cap').receipt_id,receipt.receipt_id);
  assert.throws(()=>finish(typed,claim,'usage_break'),/already_accepted/);
  assert.equal(store.get(typed).report.failure_type,'usage_cap');
  assert.equal(store.get(typed).failure_type_source,'worker_reported_structured');
  assert.equal(lifecycleAdvice(store.get(typed))[0].code,'usage_cap');

  const refusal='provider_precedence';
  finish(refusal,start(refusal),'usage_break','refused_by_provider');
  assert.equal(store.get(refusal).failure_type,'provider_refusal');
  assert.equal(store.get(refusal).failure_type_source,'worker_reported_outcome');
  assert.equal(store.get(refusal).report.failure_type,'provider_refusal');
  assert.deepEqual(lifecycleAdvice(store.get(refusal)).map(a=>a.code),['provider_refused']);

  // Every worker-reportable type reaches requester advice with a classified acceptability.
  const {acceptabilityOf,REFUSAL_ACCEPTABILITY}=await import('../src/refusal-acceptability.mjs');
  for(const type of workerFailureTypes) {
    const advice=lifecycleAdvice({failure_type:type,failure_type_source:'worker_reported_structured'});
    assert.equal(advice.length,1,type); assert.equal(advice[0].code,type);
    assert.ok(Object.hasOwn(REFUSAL_ACCEPTABILITY,type),type);
    assert.equal(advice[0].acceptable,acceptabilityOf(type),type);
  }
  assert.equal(acceptabilityOf('guardian_denied'),'no');
  assert.equal(acceptabilityOf('transport_error'),'unknown');
  assert.equal(acceptabilityOf('adapter_error'),'unknown');

  // Cancelled finishes keep the label as late-evidence identity, like terminal replay.
  const late='cancelled_typed_finish', lateClaim=start(late);
  store.cancel(late,'owner cancelled');
  const lateFinish=label=>{try{finish(late,lateClaim,label);assert.fail('cancelled finish must throw');}
    catch(error){return JSON.parse(error.message);}};
  assert.equal(lateFinish('usage_cap').contradiction,undefined);
  assert.equal(store.get(late).late_evidence.failure_type,'usage_cap');
  assert.equal(store.get(late).report,null);
  assert.equal(lateFinish('usage_cap').contradiction,undefined);
  assert.match(lateFinish('usage_break').message,/different output was already kept/);
  assert.equal(store.get(late).late_evidence.failure_type,'usage_cap');

  // Same label does not let prose fields exchange bytes or revise a clipped tail.
  const paired='cancelled_bound_field_pair', pairedClaim=start(paired);
  store.cancel(paired,'owner cancelled');
  const cancelled=(id,c,summary,result)=>assert.throws(
    ()=>store.finish(id,c,'failed',summary,result,'local-principal',null,'dot',null,null,null,[],'usage_cap'),
    error=>{const data=JSON.parse(error.message); return !/different output was already kept/.test(data.message);});
  const changed=(id,c,summary,result)=>assert.throws(
    ()=>store.finish(id,c,'failed',summary,result,'local-principal',null,'dot',null,null,null,[],'usage_cap'),
    error=>/different output was already kept/.test(JSON.parse(error.message).message));
  cancelled(paired,pairedClaim,'ab','c');
  cancelled(paired,pairedClaim,'ab','c');
  changed(paired,pairedClaim,'a','bc');
  changed(paired,pairedClaim,'ax','c');
  changed(paired,pairedClaim,'ab','z');
  const long='cancelled_bound_truncated', longClaim=start(long);
  store.cancel(long,'owner cancelled');
  const displayHead='r'.repeat(Store.lateEvidenceLimits.result);
  cancelled(long,longClaim,'summary',displayHead+'x');
  assert.equal(store.get(long).late_evidence.truncated,true);
  cancelled(long,longClaim,'summary',displayHead+'x');
  changed(long,longClaim,'summary',displayHead+'y');
  // A nullable marker below is the genuine old-layout behavior, not a second implementation of replay.
  store.db.prepare('UPDATE late_evidence SET full_fields_v2_sha256=NULL WHERE request_id=?').run(paired);
  cancelled(paired,pairedClaim,'a','bc');
  assert.equal(store.get(paired).late_evidence.summary,'ab');

  store.db.close();
  store = new Store(file);
  assert.equal(store.get(typed).failure_type,'usage_cap');
  assert.equal(store.get(legacy).report.failure_type,undefined);
  assert.equal(store.get(late).late_evidence.failure_type,'usage_cap');
} finally {
  try {store?.db.close();} finally {rmSync(fixture,{recursive:true,force:true});}
}
console.log('failure-type: exact typed finish, old-schema migration and retained receipt pass');
