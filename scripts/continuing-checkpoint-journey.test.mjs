import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';

test('ordinary work has a current-claim recovery view, never inferred from a heartbeat',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkpoint-journey-'));
  const store=new Store(path.join(dir,'bridge.db'));
  t.after(()=>{store.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const id='fixture_checkpoint_work';
  store.submit({schema_version:1,request_id:id,brief:'Fixture work',inputs:[],
    expected_output:'One result',execution_scope:'read-only'},{mode:'none'},null,'fixture owner');
  const grant=store.claim(id,'initial');
  const recovery=store.workerRecovery(id,grant.claim_id,'local-principal','dot');
  assert.equal(recovery.kind,'open_work');
  assert.equal(recovery.checkpoint,null);
});

test('expired-host recovery carries only the accepted checkpoint and keeps original result separate',t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'checkpoint-interrupted-'));
  const dbPath=path.join(dir,'bridge.db');
  let now=Date.parse('2026-11-18T10:00:00Z');
  const open=()=>new Store(dbPath,{now:()=>now,resumeIdleMs:0});
  let store=open();
  t.after(()=>{store.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const work='fixture_interrupted_checkpoint';
  store.submit({schema_version:1,request_id:work,brief:'Fixture work',inputs:[],
    expected_output:'One result',execution_scope:'read-only'},{mode:'none'},null,'fixture owner');
  const old=store.claim(work,'first host','fixture subject',8);
  const artifact_id='art_fixture_saved_notes';
  const file=path.join(dir,'artifact-notes');
  fs.writeFileSync(file,'fixture notes');
  store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,origin_claim_id,origin_epoch)
    VALUES(?,?,?,'upload',?,13,?,1,?,?,?)`).run(artifact_id,work,old.claim_id,file,'c'.repeat(64),store.stamp(),old.claim_id,old.epoch);
  const note=(key,summary,artifact_ids=[])=>'CHECKPOINT v1: '+JSON.stringify({key,summary,artifact_ids});
  const report=note('stable-1','Finished the first section; start at the second.',[artifact_id]);
  const save=(grant,value)=>store.progress(work,grant.claim_id,value,'fixture subject');
  assert.throws(()=>save(old,note('wrong','Wrong artifact',['art_unbound_fixture'])),/artifact_not_bound/);
  const accepted=save(old,report);
  assert.equal(save(old,report).duplicate,true);
  assert.throws(()=>save(old,note('stable-1','Changed intent')),/key_conflict/);
  store.askQuestion(work,old.claim_id,'previous-question','Should the optional section be kept?','fixture subject');
  assert.ok(!store.get(work).progress.some(row=>row.note?.includes('Finished the first section')));
  const deadline=Date.parse(store.get(work).claim.lease_expires_at);
  now=deadline;
  assert.equal(store.workerRecovery(work,old.claim_id,'fixture subject','dot'),null);
  assert.throws(()=>save(old,note('late','An expired update')),/lease_expired/);
  store.db.close();
  store=open();
  const again=store.claim(work,'new host','fixture subject',8);
  assert.equal(again.epoch,old.epoch+1);
  const fresh=()=>store.workerRecovery(work,again.claim_id,'fixture subject','dot');
  const recovery=fresh();
  assert.equal(recovery.kind,'open_work');
  assert.equal(recovery.prior_runtime_stop,'not_observed_by_bridge_lease');
  assert.equal(recovery.checkpoint.sequence,accepted.checkpoint.sequence);
  assert.equal(recovery.checkpoint.summary,'Finished the first section; start at the second.');
  assert.equal(recovery.checkpoint.artifacts[0].availability,'owner_artifact_lookup_required');
  assert.equal(recovery.questions[0].state,'requires_new_question');
  assert.equal(store.workerRecovery(work,old.claim_id,'fixture subject','dot'),null);
  assert.equal(store.workerRecovery(work,again.claim_id,'other subject','dot'),null);
  assert.throws(()=>save(old,note('detached-heartbeat','Can no longer change the recovery view')),/claim_superseded|invalid claim/);
  assert.throws(()=>store.finish(work,old.claim_id,'completed','old cook','old result','fixture subject'),/claim_superseded|invalid claim/);
  assert.throws(()=>store.consumeAnswer(work,old.claim_id,'previous-question','fixture subject'),/claim_superseded|invalid claim/);
  assert.deepEqual(fresh(),recovery);
  store.db.prepare('DELETE FROM artifacts WHERE id=?').run(artifact_id);
  assert.equal(fresh().checkpoint.artifacts[0].availability,'retained_artifact_unavailable');
  const finished=store.finish(work,again.claim_id,'completed','actual result','durable result','fixture subject');
  assert.deepEqual(fresh(),{kind:'completed_result',receipt_id:finished.receipt_id,outcome:'completed'});
  assert.equal(store.get(work).report.result,'durable result');
});
