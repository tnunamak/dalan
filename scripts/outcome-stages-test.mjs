import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { outcomeStages } from '../src/outcome-stages.mjs';

function fixture(fn) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-outcome-stages-'));
  const s=new Store(join(dir,'fixture.db'),{capacity:2});
  const id='req_outcome_fixture';
  try {
    s.submit({schema_version:1,request_id:id,brief:'inert result',inputs:[],expected_output:'fixture',execution_scope:'read-only'}, {mode:'none'},null,'owner');
    const claim=s.claim(id,'dot','subject_a',6);
    s.finish(id,claim.claim_id,'completed','done','result','subject_a');
    fn(s,id,s.get(id).report.receipt_id);
  } finally { s.db.close(); rmSync(dir,{recursive:true,force:true}); }
}
test('exact owner read, use, and landing are separate from legacy lifecycle events',()=>fixture((s,id,receipt)=>{
  const stages=()=>s.get(id).outcome_stages;
  assert.equal(stages().report_receipt_id,receipt);
  s.recordConsumed(id,'get',[]);
  assert.equal(stages().owner_fetched.value,false);
  s.recordConsumed(id,'get',['owner-digest']);
  assert.equal(stages().owner_fetched.value,true);
  assert.equal(stages().sent.value,false);
  assert.equal(stages().used.value,false);
  const use={revision:'a'.repeat(40),receipt:'fixture/repo@used',reportReceiptId:receipt,resultDigest:s.resultDigest(id)};
  assert.throws(()=>s.integrated(id,null,{...use,reportReceiptId:'other'}),/outcome_receipt_mismatch/);
  s.integrated(id,null,use);
  assert.equal(stages().used.evidence.revision,use.revision);
  s.decide(id,'applied');
  assert.equal(stages().landed.value,false);
  assert.equal(stages().verified.value,false);
}));
test('the explicitly selected frozen cohort never claims live coverage',()=>fixture((s,id,receipt)=>{
  const manifest=s.freezeOutcomeCohort([id,'req_not_observed']);
  assert.equal(manifest.jobs[0].outcome_stages.report_receipt_id,receipt);
  assert.equal(manifest.jobs[1].outcome_stages,null);
  assert.match(manifest.digest,/^[a-f0-9]{64}$/);
  assert.equal(manifest.evidence_scope,'local_store_snapshot');
  const old=manifest.digest;
  s.recordConsumed(id,'get',['owner-digest']);
  assert.notEqual(s.freezeOutcomeCohort([id,'req_not_observed']).digest,old);
}));
test('only a matching delivered event and matching owner plan run prove those stages',()=>fixture((s,id,rid)=>{
  const sha=c=>c.repeat(64), oid=c=>c.repeat(40);
  const check_id='fixture.check', run_id='fixture.run', base_sha=oid('d'), patch_sha256=sha('e');
  const candidate={state:'materialized',request_id:id,report_id:rid,base_sha,patch_sha256,git_tree:oid('a'),tree_digest:sha('b')};
  const plan={id:'fixture.plan',version:2,checks:[check_id]};
  const receipt={request_id:id,report_id:rid,plan_id:plan.id,plan_version:plan.version,candidate_tree_digest:candidate.tree_digest,
    check_id,run_id,state:'passed',exit_code:0,test_count:{tests:2,pass:2,fail:0,skipped:0},toolchain:{node:'fixture'},output_sha256:sha('c')};
  const report={receipt_id:rid,workspace_evidence:{base_sha,patch_artifact:{sha256:patch_sha256}},delegated_result:{candidate,
    requirements:{plan},verification:{state:'passed',plan,checks:[{check_id,check_run_id:run_id,state:'passed'}]},
    receipts:{e5_check_runs:[receipt]}}};
  const delivery={report_receipt_id:rid,delivery_state:'delivered',event_id:'fixture_event',acknowledgment:'not_observed'};
  const read=()=>outcomeStages(s.db,{id,report,consumer:'owner-digest',delivery,digest:patch_sha256});
  assert.equal(read().sent.value,true);
  assert.equal(read().owner_fetched.value,false);
  assert.equal(read().verified.value,true);
  assert.equal(read().verification.runs[0].runner_reported_test_count.tests,2);
  assert.equal(read().verification.candidate.commit_sha,null);
  assert.equal(read().landed.value,false);
  delivery.report_receipt_id='other';
  receipt.report_id='other';
  assert.equal(read().sent.value,false);
  assert.equal(read().verified.value,false);
  assert.equal(read().verification.state,'unconfirmed_pass');
  assert.deepEqual(read().verification.runs,[]);
  receipt.report_id=rid;
  receipt.state='failed';
  receipt.exit_code=1;
  report.delegated_result.verification.state='failed';
  report.delegated_result.verification.reason='bridge_check_failed';
  assert.equal(read().verified.value,false);
  assert.equal(read().verification.runs[0].result,'failed');
  assert.equal(read().verification.reason,'bridge_check_failed');
}));
