import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { Workspace } from '../src/workspace.mjs';

const subject='fixture-subject', worker='dot', sha='a'.repeat(64), lock='b'.repeat(64);
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-delegated-receipts-'));
  const path=join(dir,'isolated.sqlite');
  let store=new Store(path);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  return {get store(){return store;}, reopen(){store.db.close();store=new Store(path);return store;}};
}
function start(store,id) {
  const payload={schema_version:1,request_id:id,brief:'Record local structured receipt fixtures',
    inputs:[],execution_scope:'implementation',expected_output:'fixture',scope_paths:['src']};
  store.submit(payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,worker,'worker');
  return store.claim(id,'fixture',subject,10,null,worker,'first',10000);
}
const finish=(store,id,claim,evidence=null)=>store.finish(id,claim.claim_id,'blocked',
  'reason: tests_not_runnable, diagnostic fixture','exact result',subject,evidence,worker);
const receipts=(store,id)=>store.get(id).report.delegated_result.receipts;
const evidence={patch_artifact:{artifact_id:'art_workspace_fixture',kind:'patch',size:17,sha256:sha},
  diff_bytes:17,diff_sha256:sha,diff_omissions_total:0};
function artifact(store,id,claim,{epoch=claim.epoch,sealed=1}={}) {
  store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,
    origin_claim_id,origin_epoch) VALUES(?,?,?,'patch','fixture-only',17,?,?,?,?,?)`)
    .run(evidence.patch_artifact.artifact_id,id,claim.claim_id,sha,sealed,store.stamp(),claim.claim_id,epoch);
}
function job(store,id,claim,{run='check-fixture',phase='check',facts=null,status='completed',hash=sha}={}) {
  const at=store.stamp();
  // No host process is launched. These are persisted metadata fixtures.
  store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,delegated_finish_facts)
    VALUES(?,?,?,'unit',?,?,?,?)`).run(run,id,claim.claim_id,hash,status,at,facts===null?null:JSON.stringify(facts));
  if(phase) store.db.prepare(`INSERT INTO check_runs(id,request_id,claim_id,check_id,exit_code,timed_out,
    output_artifact_id,output_sha256,duration_ms,created_at,diff_sha256,phase)
    VALUES(?,?,?,'unit',0,0,'fixture-output',?,14,?,?,?)`).run(run,id,claim.claim_id,sha,at,hash,phase);
}
test('native workspace shape binds stored sealed artifacts and keeps receipts separate from verification',t=>{
  const {store}=fixture(t),id='receipt-all',claim=start(store,id);
  artifact(store,id,claim);
  const startAt=store.stamp();
  store.db.prepare('INSERT INTO offer_start_evidence(request_id,epoch,at) VALUES(?,?,?)').run(id,claim.epoch,startAt);
  job(store,id,claim,{run:'prior-patch-check',hash:lock,facts:{preparation:{state:'prepared',duration_ms:900},environment:{lock_sha256:sha},host_invoked:true}});
  job(store,id,claim,{run:'standalone-check'});
  job(store,id,claim,{run:'refused-before-launch',phase:null,status:'busy'});
  job(store,id,claim,{facts:{preparation:{state:'reused',duration_ms:7},environment:{lock_sha256:lock},host_invoked:true}});
  const done=finish(store,id,claim,evidence);
  assert.equal(finish(store,id,claim,evidence).receipt_id,done.receipt_id);
  const value=receipts(store,id);
  const result=store.get(id);
  assert.deepEqual(value.candidate,{artifact_id:evidence.patch_artifact.artifact_id,sha256:sha,size:17,diff_bytes:17,scope_paths:['src']});
  assert.deepEqual(value.environment,{check_run_id:'check-fixture',lock_sha256:lock});
  assert.deepEqual(value.preparation,{check_run_id:'check-fixture',state:'reused',duration_ms:7});
  assert.equal(value.plan,'none');
  assert.equal(value.queue.submitted_at,result.created_at);
  assert.equal(value.queue.claimed_at,result.claim.claimed_at);
  assert.equal(value.queue.first_action_at,startAt);
  assert.equal(value.queue.finished_at,result.report.created_at);
  assert.deepEqual(new Set(value.side_effects.check_run_ids),new Set(['prior-patch-check','standalone-check','check-fixture']));
  assert.deepEqual(value.delivery,{notification_id:result.result_delivery.event_id});
  assert.equal(result.report.delegated_result.verification.state,'not_run');
  assert.equal(result.report.delegated_result.not_applied.length,1);
  assert.equal(value.use,undefined);
  const accepted=store.decide(id,'accepted');
  assert.deepEqual(receipts(store,id).use,{decision:'accepted',at:accepted.at});
  const reservation=store.reserveApply(id);
  assert.deepEqual(receipts(store,id).use,{decision:'accepted',at:accepted.at},'a reservation is not an apply');
  const applied=store.confirmApply(id,{attempt:reservation.attempt});
  assert.deepEqual(receipts(store,id).use,{decision:'applied',at:applied.at});
  assert.equal(store.confirmApply(id,{attempt:reservation.attempt}).duplicate,true);
  assert.deepEqual(receipts(store,id).use,{decision:'applied',at:applied.at});
});

test('unverified and stale-epoch descriptors are not candidate receipts',t=>{
  for(const shape of [{sealed:0},{otherEpoch:true}]) {
    const {store}=fixture(t),id='receipt-no-candidate',claim=start(store,id);
    artifact(store,id,claim,shape.otherEpoch?{epoch:claim.epoch+1}:shape);
    finish(store,id,claim,{...evidence,patch_artifact:{...evidence.patch_artifact,sealed:true}});
    const value=receipts(store,id);
    assert.equal(value.candidate,'none');
    assert.equal(value.environment,'none');
    assert.equal(value.preparation,'none');
    assert.equal(value.side_effects,'none');
    assert.equal(value.queue.first_action_at,null);
  }
});

test('failed preparation is recorded without claiming the check actually launched',t=>{
  const {store}=fixture(t),id='receipt-prep-failed',claim=start(store,id);
  artifact(store,id,claim);
  job(store,id,claim,{phase:null,status:'failed',facts:{preparation:{state:'failed',duration_ms:18},environment:null,host_invoked:false}});
  finish(store,id,claim,evidence);
  assert.deepEqual(receipts(store,id).preparation,{check_run_id:'check-fixture',state:'failed',duration_ms:18});
  assert.equal(receipts(store,id).side_effects,'none');
});

test('the busy settlement keeps prepared telemetry without claiming a host start',t=>{
  const {store}=fixture(t),id='receipt-prep-busy',claim=start(store,id);
  artifact(store,id,claim);
  job(store,id,claim,{phase:null,status:'running'});
  const result=Workspace.prototype.recordHostBudgetBusy.call({store},{check_busy:true,busy_retries:1},{
    requestId:id,claimId:claim.claim_id,checkId:'unit',checkRunId:'check-fixture',
    finishFacts:{preparation:{state:'prepared',duration_ms:11},environment:{lock_sha256:lock},host_invoked:false}
  });
  assert.equal(result.status,'busy');
  finish(store,id,claim,evidence);
  const value=receipts(store,id);
  assert.deepEqual(value.preparation,{check_run_id:'check-fixture',state:'prepared',duration_ms:11});
  assert.deepEqual(value.environment,{check_run_id:'check-fixture',lock_sha256:lock});
  assert.equal(value.side_effects,'none');
});

test('the side effects receipt keeps only the latest 32 observed check starts',t=>{
  const {store}=fixture(t),id='receipt-cap',claim=start(store,id);
  for(let i=0;i<36;i++) job(store,id,claim,{run:`check-${String(i).padStart(2,'0')}`});
  finish(store,id,claim);
  const side=receipts(store,id).side_effects;
  assert.equal(side.truncated,true);
  assert.equal(side.check_run_ids.length,32);
  assert.equal(side.check_run_ids[0],'check-04');
  assert.equal(side.check_run_ids.at(-1),'check-35');
});

test('a stored scope_paths value that is not a JSON array never fails a finish',t=>{
  const {store}=fixture(t),id='receipt-bad-scope',claim=start(store,id);
  artifact(store,id,claim);
  store.db.prepare("UPDATE assignments SET payload=json_set(payload,'$.scope_paths','[oops') WHERE request_id=?").run(id);
  assert.equal(finish(store,id,claim,evidence).duplicate,false);
  assert.equal(store.get(id).status,'finished');
  assert.ok(receipts(store,id));
});

test('receipt insert and later-use faults are transactionally atomic',t=>{
  const {store}=fixture(t),id='receipt-atomic',claim=start(store,id);
  store.db.exec(`CREATE TEMP TRIGGER fail_receipts BEFORE INSERT ON delegated_result_receipts
    BEGIN SELECT RAISE(ABORT,'receipt insert failed'); END;`);
  assert.throws(()=>finish(store,id,claim),/receipt insert failed/);
  for(const table of ['reports','delegated_results','delegated_result_obligations','delegated_result_receipts'])
    assert.equal(store.db.prepare('SELECT count(*) n FROM '+table).get().n,0,table);
  assert.equal(store.get(id).status,'claimed');
  store.db.exec('DROP TRIGGER fail_receipts');
  finish(store,id,claim);
  store.db.exec(`CREATE TEMP TRIGGER fail_use BEFORE UPDATE ON delegated_result_receipts
    BEGIN SELECT RAISE(ABORT,'use update failed'); END;`);
  assert.throws(()=>store.decide(id,'accepted'),/use update failed/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM decisions WHERE request_id=?').get(id).n,0);
  assert.equal(receipts(store,id).use,undefined);
});

test('schema 79 upgrade preserves preexisting results, receipts are not invented, and reopening is idempotent',t=>{
  const f=fixture(t),id='receipt-v79',claim=start(f.store,id);
  finish(f.store,id,claim);
  const snap=store=>['reports','delegated_results','delegated_result_obligations','notifications'].map(table=>
    store.db.prepare('SELECT * FROM '+table+' WHERE request_id=? ORDER BY rowid').all(id));
  const before=snap(f.store);
  f.store.db.exec('DROP TABLE delegated_result_receipts; ALTER TABLE check_jobs DROP COLUMN delegated_finish_facts; PRAGMA user_version=79;');
  for(let i=0;i<2;i++) {
    const store=f.reopen();
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,80);
    assert.deepEqual(snap(store),before);
    assert.equal(receipts(store,id),undefined);
    assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
  }
  f.store.decide(id,'accepted');
  assert.equal(receipts(f.store,id),undefined);
});
