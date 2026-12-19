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
  const candidate={state:'materialized',epoch:1,request_id:id,report_id:rid,base_sha,patch_sha256,git_tree:oid('a'),tree_digest:sha('b'),
    execution_input_sha256:sha('f'),artifact_id:'art_fixture_patch'};
  const plan={id:'fixture.plan',version:2,checks:[check_id]};
  const receipt={request_id:id,report_id:rid,plan_id:plan.id,plan_version:plan.version,candidate_tree_digest:candidate.tree_digest,
    candidate_epoch:candidate.epoch,start_tree_digest:candidate.tree_digest,end_tree_digest:candidate.tree_digest,
    execution_input_sha256:candidate.execution_input_sha256,immutable_input_snapshot:'verified',
    check_id,run_id,state:'passed',exit_code:0,test_count:{tests:2,pass:2,fail:0,skipped:0},toolchain:{node:'fixture'},output_sha256:sha('c')};
  const report={receipt_id:rid,workspace_evidence:{base_sha,patch_artifact:{sha256:patch_sha256,artifact_id:candidate.artifact_id}},delegated_result:{candidate,
    requirements:{plan},verification:{state:'passed',plan,checks:[{check_id,check_run_id:run_id,state:'passed',issuer:{kind:'owner_host_check'}}]},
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

test('strict result stages ignore a later unbound patch and retain the original text receipt',()=>fixture((s,id,receipt)=>{
  const original=s.get(id).outcome_stages.result_digest, patch='b'.repeat(64);
  const claim=s.get(id).claim;
  s.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,'patch','fixture-only',10,?,1,?)")
    .run('fixture-unrelated-patch-1218',id,claim.claim_id,patch,s.stamp());
  assert.equal(s.get(id).outcome_stages.result_digest,original);
  s.recordConsumed(id,'get',['owner-digest']);
  assert.equal(s.get(id).outcome_stages.owner_fetched.value,true);
  assert.equal(s.consumptionFor(id)[0].result_digest,original);
  const use={revision:'a'.repeat(40),receipt:'fixture/repo@used',reportReceiptId:receipt,resultDigest:original};
  assert.throws(()=>s.integrated(id,null,{...use,resultDigest:patch}),/outcome_receipt_mismatch/);
  s.integrated(id,null,use);
  assert.equal(s.get(id).outcome_stages.used.value,true);
}));

test('strict result stages keep the finish-bound sealed patch after later artifacts and retirement',t=>{
  const dir=mkdtempSync(join(tmpdir(),'dalan-outcome-exact-patch-'));
  const file=join(dir,'fixture.db');
  let s=new Store(file);
  t.after(()=>{s.db.close();rmSync(dir,{recursive:true,force:true});});
  const id='req_outcome_exact_patch_1218', subject='fixture-subject', original='d'.repeat(64), later='e'.repeat(64);
  s.submit({schema_version:1,request_id:id,brief:'inert patch binding',inputs:[],expected_output:'fixture',execution_scope:'read-only'},
    {mode:'none'},null,'owner');
  const claim=s.claim(id,'dot',subject,6);
  const put=(name,digest)=>s.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,origin_claim_id,origin_epoch,kind,path,size,sha256,sealed,created_at)
    VALUES(?,?,?,?,?,'patch',?,10,?,1,?)`).run(name,id,claim.claim_id,claim.claim_id,claim.epoch,'fixture-only-'+name,digest,s.stamp());
  put('art_bound_fixture_1218',original);
  s.finish(id,claim.claim_id,'completed','done','result',subject);
  const receipt=s.get(id).report.receipt_id;
  const read=()=>s.get(id).outcome_stages;
  assert.equal(read().result_digest,original);
  s.recordConsumed(id,'get',['owner-digest']);
  assert.equal(read().owner_fetched.value,true);
  put('art_later_fixture_1218',later);
  assert.equal(read().result_digest,original);
  assert.equal(read().owner_fetched.value,true);
  const use={revision:'a'.repeat(40),receipt:'fixture/repo@used',reportReceiptId:receipt,resultDigest:original};
  assert.throws(()=>s.integrated(id,null,{...use,resultDigest:later}),/outcome_receipt_mismatch/);
  s.integrated(id,null,use);
  s.db.prepare('DELETE FROM artifacts WHERE id=?').run('art_bound_fixture_1218');
  s.settlement.drain();s.db.close();
  s=new Store(file);
  assert.equal(read().result_digest,original);
  assert.equal(read().owner_fetched.value,true);
  assert.equal(read().used.value,true);
  s.integrated(id,null,use);
  const reportEvidence=s.db.prepare('SELECT workspace_evidence FROM reports WHERE request_id=?').get(id).workspace_evidence;
  s.db.prepare("UPDATE reports SET workspace_evidence=json_set(workspace_evidence,'$.patch_artifact.sha256',?) WHERE request_id=?")
    .run(later,id);
  assert.equal(read().result_digest,null,'a contradictory report binding fails closed');
  assert.equal(read().owner_fetched.value,false);
  assert.equal(read().used.value,false);
  assert.throws(()=>s.integrated(id,null,{...use,resultDigest:null}),/outcome_receipt_mismatch/);
  s.db.prepare('UPDATE reports SET workspace_evidence=? WHERE request_id=?').run(reportEvidence,id);
  assert.equal(read().used.value,true,'existing valid receipts were retained');
  assert.equal(s.db.prepare('SELECT count(*) n FROM outcome_owner_use WHERE request_id=?').get(id).n,1);
});
