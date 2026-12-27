import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { Store } from './store.mjs';

const CLEAN=id=>`Your result is stored. Delete the folder dalan-${id} that you made for this job, and only that one. Keep it if it holds work that you did not hand in.`;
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
test('no advice to delete the folder when no patch was handed in',t=>{
  const blocked=fixture(t), empty=fixture(t), read=fixture(t,'read-only');
  for(const f of [blocked,read]) {
    const stored=f.finish('blocked','reason: tests_not_runnable, no runner here');
    assert.ok(stored.receipt_id);
    assert.equal(stored.cleanup_guidance,undefined);
    assert.equal(f.finish('blocked','reason: tests_not_runnable, no runner here').cleanup_guidance,undefined);
  }
  const without=empty.finish('completed','Done.','Nothing changed.',{diff_bytes:0});
  assert.ok(without.completion_warning);
  assert.equal(without.cleanup_guidance,undefined);
});
