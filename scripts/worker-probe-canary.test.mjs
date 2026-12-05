import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import {workerProbePlan,verifyWorkerProbe,evaluateWorkerProbes} from './worker-probe-canary.mjs';
const hex=n=>String(n).repeat(64);
const t='2026-12-05T21:00:00.000Z';
const cfg={release_id:hex(1),activated_at:t,principals:{dot:{subject:'fixture-dot',connection_id:'dot-auth'},muse:{subject:'fixture-muse'}}};
const stamp={release_id:cfg.release_id,instructions_sha256:hex(2),schema_sha256:hex(3)};
const serving={...stamp,activation_bound:true};
function evidence(worker,observed=stamp){
  const assignment=workerProbePlan(cfg,worker),r=assignment.request_id,claim_id='claim_'+worker;
  const result=JSON.stringify(observed),doc={format:'dalan-owner-report',version:1,result};
  const artifact=Buffer.from(JSON.stringify(doc));
  return {artifact,row:{request_id:r,assignment,target_worker:worker,created_at:t,status:'finished',
    claim:{claim_id,worker,subject:cfg.principals[worker].subject,connection_id:cfg.principals[worker].connection_id,claimed_at:t},
    report:{request_id:r,claim_id,worker,created_at:t,receipt_id:'report_'+worker,late:false,result_authority:true,terminal:true,outcome:'completed',result,
      workspace_evidence:{owner_report_artifact:{kind:'owner-report',artifact_id:'art_fixture_'+worker,size:artifact.length,sha256:createHash('sha256').update(artifact).digest('hex')}}}}};
}
test('two authenticated ordinary completions qualify; stable exact probes do not embed expected value',()=>{
  const first=workerProbePlan(cfg,'dot'), again=workerProbePlan(cfg,'dot');
  assert.deepEqual(first,again);
  assert(!first.brief.includes(cfg.release_id));
  assert.notEqual(first.request_id,workerProbePlan(cfg,'muse').request_id);
  assert.notEqual(first.request_id,workerProbePlan({...cfg,release_id:hex(4)},'dot').request_id);
  assert.equal(evaluateWorkerProbes(cfg,serving,{dot:evidence('dot'),muse:evidence('muse')}).pass,true);
  assert.equal(evaluateWorkerProbes(cfg,serving,{dot:evidence('dot')}).pass,false);
  assert.equal(evaluateWorkerProbes(cfg,{...serving,activation_bound:false},{dot:evidence('dot'),muse:evidence('muse')}).pass,false);
});
for(const [label,change,reason] of [
  ['wrong worker',(d)=>d.row.claim.worker='muse','wrong_or_stale_authenticated_claim'],
  ['wrong owner connection',(d)=>d.row.claim.connection_id='other','wrong_or_stale_authenticated_claim'],
  ['old claim',(d)=>d.row.claim.claimed_at='2026-12-05T20:59:59.000Z','wrong_or_stale_authenticated_claim'],
  ['old receipt',(d)=>d.row.report.created_at='2026-12-05T20:59:59.000Z','no_current_authoritative_receipt'],
  ['timeout',(d)=>d.row.status='claimed','wrong_or_unfinished_authoritative_job'],
  ['late unauthoritative',(d)=>d.row.report.result_authority=false,'no_current_authoritative_receipt'],
  ['forged assignment',(d)=>d.row.assignment.release_id=cfg.release_id,'wrong_or_unfinished_authoritative_job'],
  ['changed artifact',(d)=>d.artifact=Buffer.concat([d.artifact,Buffer.from(' ')]),'sealed_report_mismatch'],
])test(label,()=>{const d=evidence('dot');change(d);assert.equal(verifyWorkerProbe(cfg,serving,'dot',d.row,d.artifact).reason,reason);});
test('old observed fingerprint cannot be repaired from assignment or guessed from one worker',()=>{
  const d=evidence('dot',{...stamp,release_id:hex(9)});
  assert.equal(verifyWorkerProbe(cfg,serving,'dot',d.row,d.artifact).reason,'worker_reported_wrong_serving_stamp');
});
