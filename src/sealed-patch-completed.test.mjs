import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {Store} from './store.mjs';
import {IMPLEMENTATION_PATCH_GUIDANCE,PLACE_TO_WORK_GUIDANCE,changeRights,SEALED_PATCH_TURN_BACK,hasSealedWorkspacePatch} from './implementation-patch-guidance.mjs';

const patch=Buffer.from('diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-before\n+after\n');
const sha=createHash('sha256').update(patch).digest('hex');
const sealed={diff_bytes:patch.length,diff_sha256:sha,patch_artifact:{kind:'patch',size:patch.length,sha256:sha}};
const empty={diff_bytes:0,diff_sha256:null,patch_artifact:{kind:'patch',size:0,sha256:null}};

function fixture(t,scope='implementation') {
  const s=new Store(':memory:'), id=`sealed-patch-${scope}`;
  t.after(()=>s.db.close());
  s.submit({schema_version:1,request_id:id,brief:'Fixture build',execution_scope:scope},{mode:'none'},null,'fixture-owner');
  const claim=s.claim(id,'fixture worker');
  return {s,id,c:claim.claim_id};
}
// Each capture call stands in for the workspace snapshot: it counts calls and registers a rollback like the real one.
function capture(evidence,calls) {
  return onRollback=>{ calls.captured++; onRollback?.(()=>calls.rolledBack++); return {...evidence}; };
}
const finish=(f,outcome,summary,result,evidence,calls)=>f.s.finish(f.id,f.c,outcome,summary,result,'local-principal',null,'dot',null,capture(evidence,calls));

test('a sealed patch finished blocked for a caveat is turned back once, then stored as completed', t=>{
  const f=fixture(t), calls={captured:0,rolledBack:0};
  const summary='reason: tests_not_runnable, the typecheck could not run on this worker';
  const first=finish(f,'blocked',summary,'Patch sealed; typecheck not run.',sealed,calls);
  assert.equal(first.deferred,true);
  assert.equal(first.terminal,false);
  assert.equal(first.reason,'sealed_patch_is_completed');
  assert.equal(first.guidance,SEALED_PATCH_TURN_BACK);
  assert.match(first.guidance,/If it does only a part, go on with the rest\. If you cannot, .*finish blocked again with your reason and a list of what is left; that finish is stored\./);
  assert.equal(calls.rolledBack,1,'the evidence captured for the turned-back finish is rolled back');
  assert.equal(f.s.get(f.id).status,'claimed');
  assert.equal(f.s.get(f.id).report,null);
  assert.ok(f.s.get(f.id).owner_notes.some(note=>note.text===SEALED_PATCH_TURN_BACK),'the turn-back is visible to the worker on get');
  const done=finish(f,'completed','Patch sealed; typecheck not run','Patch sealed.\nNot run: typecheck (no runner on this worker).',sealed,calls);
  assert.ok(done.receipt_id);
  assert.equal(f.s.get(f.id).report.outcome,'completed');
});

test('a worker that insists on blocked after the turn-back is stored as blocked', t=>{
  const f=fixture(t), calls={captured:0,rolledBack:0};
  const summary='reason: other, the patch must not be used: it breaks the public contract';
  assert.equal(finish(f,'blocked',summary,'Do not use this patch.',sealed,calls).deferred,true);
  const stored=finish(f,'blocked',summary,'Do not use this patch.',sealed,calls);
  assert.ok(stored.receipt_id);
  assert.equal(f.s.get(f.id).report.outcome,'blocked');
  assert.equal(f.s.get(f.id).report.blocked_reason,'other');
});

test('blocked finishes without a sealed patch, or for a reason no patch can fix, are stored at once', t=>{
  for(const [summary,evidence,scope] of [
    ['reason: tests_not_runnable, the typecheck has no runner here',empty,'implementation'],
    ['reason: scope_denied, the fix needs a file outside the allowed paths',sealed,'implementation'],
    ['reason: pin_unavailable, the pinned commit is not in the grant',sealed,'implementation'],
    ['reason: tests_not_runnable, the requested archive is not attached',sealed,'read-only'],
  ]) {
    const f=fixture(t,scope), calls={captured:0,rolledBack:0};
    const stored=finish(f,'blocked',summary,'Detail.',evidence,calls);
    assert.ok(stored.receipt_id,summary);
    assert.equal(f.s.get(f.id).report.outcome,'blocked',summary);
    assert.equal(calls.rolledBack,0,summary);
  }
});

test('guidance tells implementation workers that completed means the whole brief', ()=>{
  assert.match(IMPLEMENTATION_PATCH_GUIDANCE,/"completed" means everything the brief asked for is done\. If only a part is done, go on; if you cannot go on, finish blocked, with the patch and a list of what is left\./);
  assert.equal(IMPLEMENTATION_PATCH_GUIDANCE.split('means everything the brief asked for').length,2,'the rule is said once');
  assert.match(IMPLEMENTATION_PATCH_GUIDANCE,/The bridge seals the patch itself: when you finish, it saves the exact workspace diff\. Do not copy, upload, export or hash that sealed patch/);
  assert.equal(hasSealedWorkspacePatch(sealed),true);
  assert.equal(hasSealedWorkspacePatch(empty),false);
  assert.equal(hasSealedWorkspacePatch({...sealed,diff_bytes:sealed.diff_bytes+1}),false);
});

test('the claim of a change job says plainly what its worker may do, for the mode that the job was stored with', t=>{
  const s=new Store(':memory:');
  t.after(()=>s.db.close());
  const claimed=(id,execution,{scope='implementation',review=false}={})=>{
    s.submit({schema_version:1,request_id:id,brief:'Fixture build',execution_scope:scope,scope_paths:['src/'],expected_output:'patch'},
      {mode:'none'},null,'fixture-owner',review,null,'normal',null,undefined,null,undefined,execution);
    const text=s.claim(id,'fixture worker','local-principal',9).guidance;
    assert.equal(s.guidanceFor('dot',s.get(id).assignment).includes('This job asks for a change'),text.includes('This job asks for a change'),'get says the same as claim');
    return text;
  };
  const none=claimed('rights-none-01','none'),worker=claimed('rights-worker-01','worker'),host=claimed('rights-host-01','host');
  for(const text of [none,worker,host]) {
    assert.match(text,/you may change files and hand in a patch/);
    assert.match(text,/output_paths .*if it is empty or missing, you may still add new files inside scope_paths/);
    assert.match(text,/delivery none, that only means that Dalan sends no notice/);
  }
  assert.ok(none.includes("execution none only means that Dalan runs nothing on the owner's computer. On a computer of your own you may clone the repository, change files and run tests, unless the brief forbids it. To hand in a change made there, give apply_patch one unified diff against the pinned base commit, with new files in it, and look at it with workspace_result. apply_patch is for the change, artifact_chunk for any other file, finish for the report. An untested patch is accepted: finish completed and say what did not run."));
  assert.ok(worker.includes("execution worker means that you may clone the repository, change files and run commands and tests on your own machine; Dalan runs none on the owner's computer. To hand in a change made there, give apply_patch one unified diff against the pinned base commit, with new files in it, and look at it with workspace_result. apply_patch is for the change, artifact_chunk for any other file, finish for the report. If you cannot run them, an untested patch is still accepted: finish completed and say what did not run."));
  assert.doesNotMatch(host,/execution (?:none|worker)|change made there/);
  // Every change job says where to do it and what to do when that place is read-only, once.
  assert.equal(PLACE_TO_WORK_GUIDANCE,'Do this job in your main agent, not in a helper agent that cannot write. Before you say that your place is read-only, try once to write one new file there: that it was read-only in an earlier job does not show that it is now. This is about the folder only; a step that a safety check refused stays refused. If that fails and the brief needs tests that only you can run, release the job at once, with the exact error in the note.');
  for(const text of [none,worker,host]) assert.equal(text.split(PLACE_TO_WORK_GUIDANCE).length,2);
  for(const text of [claimed('rights-place-01','none',{scope:'read-only'}),claimed('rights-place-02','worker',{scope:'read-only'}),claimed('rights-place-03','none',{review:true})])
    assert.doesNotMatch(text,/main agent|execution (?:none|worker)/);
  // Neither a reading job nor a review is told that it may change files.
  assert.doesNotMatch(claimed('rights-reading-01','none',{scope:'read-only'}),/you may change files/);
  assert.doesNotMatch(claimed('rights-review-01','none',{review:true}),/you may change files/);
  // Without scope_paths there is no place to name.
  assert.doesNotMatch(changeRights({execution_scope:'implementation'},'none'),/scope_paths/);
});
