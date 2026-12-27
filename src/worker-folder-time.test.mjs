import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { Store } from './store.mjs';

const TURN='Finish not stored yet. If something is missing on your side or in the job, finish blocked again and name it: that is stored. If only time ran out, save a checkpoint of what is done and what comes next, then release this job: it goes on in a later turn.';
const CLEAN=id=>`Your result is stored. Delete the folder dalan-${id} that you made for this job, and only that one. Keep it if it holds work that you did not hand in.`;
const time='reason: tests_not_runnable, only time ran out';
const bytes=Buffer.from('diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-old\n+new\n');
const sha=createHash('sha256').update(bytes).digest('hex');
const sealed={diff_bytes:bytes.length,diff_sha256:sha,patch_artifact:{kind:'patch',size:bytes.length,sha256:sha}};
let n=0;
function fixture(t,scope='implementation',id=`worker-folder-${++n}`) {
  const s=new Store(':memory:');
  t.after(()=>s.db.close());
  const assignment={schema_version:1,request_id:id,brief:'Fixture',execution_scope:scope};
  s.submit(assignment,{mode:'none'},null,'fixture-owner');
  const stored=()=>s.db.prepare('SELECT payload,payload_hash FROM assignments WHERE request_id=?').get(id);
  const before=stored(), claim=s.claim(id,'fixture worker');
  const finish=(outcome,summary,result='Detail.',evidence=null,c=claim.claim_id,failureType)=>s.finish(id,c,outcome,summary,result,'local-principal',null,'dot',null,evidence?()=>evidence:null,null,[],[],failureType);
  return {s,id,assignment,claim,finish,stored,before};
}
test('holder-only folder view and accepted receipt/replay keep the immutable assignment',t=>{
  const f=fixture(t);
  const observed=f.s.get(f.id).assignment;
  const view=f.s.workerFolderView(observed,f.claim.claim_id,'local-principal','dot',null);
  assert.equal(view.work_folder,`dalan-${f.id}`);
  assert.equal(f.s.workerFolderView(observed,f.claim.claim_id,'other','dot',null).work_folder,undefined);
  assert.equal(f.s.workerFolderView(observed,undefined,'local-principal','dot',null).work_folder,undefined);
  assert.deepEqual(f.stored(),f.before);
  assert.equal(f.s.get(f.id).assignment.work_folder,undefined);
  const reply=f.finish('completed','Done.','Patch.',sealed);
  assert.equal(reply.cleanup_guidance,CLEAN(f.id));
  const replay=f.finish('completed','Done.','Patch.',sealed);
  assert.equal(replay.cleanup_guidance,reply.cleanup_guidance);
  assert.equal(replay.duplicate,true);
  assert.deepEqual(f.stored(),f.before);
});
test('time-only block is turned back once, then stored',t=>{
  const f=fixture(t);
  const reply=f.finish('blocked',time);
  assert.equal(reply.guidance,TURN);
  assert.equal(reply.terminal,false);
  assert.equal(reply.cleanup_guidance,undefined);
  const retry=f.finish('blocked',time);
  assert.ok(retry.receipt_id);
  assert.equal(retry.cleanup_guidance,CLEAN(f.id));
});
test('scope, safety, existing decision and patch turnbacks take priority',t=>{
  const denied=fixture(t), read=fixture(t,'read-only'), decision=fixture(t), patch=fixture(t), safety=fixture(t);
  assert.ok(denied.finish('blocked','reason: scope_denied, denied').receipt_id);
  assert.ok(read.finish('blocked',time).receipt_id);
  assert.notEqual(read.finish('blocked',time).cleanup_guidance,CLEAN(read.id));
  assert.equal(decision.finish('blocked','reason: needs_decision, choice').reason,'decision_needs_question');
  assert.ok(decision.finish('blocked',time).receipt_id);
  assert.equal(patch.finish('blocked',time,'Patch.',sealed).reason,'sealed_patch_is_completed');
  assert.ok(patch.finish('blocked',time).receipt_id);
  const refused=safety.finish('blocked','The claimed assignment content did not pass the safety check.','No work.');
  assert.notEqual(refused.guidance,TURN);
});
test('time turnback then checkpoint, release, reclaim and completed patch',t=>{
  const f=fixture(t);
  assert.equal(f.finish('blocked',time).guidance,TURN);
  const saved=f.s.progress(f.id,f.claim.claim_id,'CHECKPOINT v1: '+JSON.stringify({key:'step',summary:'First step done; finish the remaining patch.',artifact_ids:[]}));
  assert.equal(saved.cleanup_guidance,undefined);
  const released=f.s.releaseWorkerClaim(f.id,f.claim.claim_id,f.claim.epoch,'Continue later.',{subject:'local-principal'});
  assert.equal(released.cleanup_guidance,undefined);
  const next=f.s.claim(f.id,'fixture worker','local-principal',6,null,'dot','next-run');
  assert.equal(next.epoch,f.claim.epoch+1);
  assert.equal(f.s.workerRecovery(f.id,next.claim_id,'local-principal','dot').checkpoint.summary,'First step done; finish the remaining patch.');
  assert.equal(f.finish('completed','Done.','Patch.',sealed,next.claim_id).cleanup_guidance,CLEAN(f.id));
});
