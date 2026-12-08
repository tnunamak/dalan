import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home=mkdtempSync(join(tmpdir(),'dalan-finish-patch-'));
process.env.HOME=home;
try {
  const { Store }=await import('../src/store.mjs');
  const { Workspace }=await import('../src/workspace.mjs');
  const store=new Store(join(home,'bridge.db'),{capacity:2});
  const workspace=new Workspace(store,false);
  const subject='fixture-worker', summary='reason: other, Full gate unavailable', detail='The fixture did not start the gate.';
  const bytes=Buffer.from('diff --git a/example.txt b/example.txt\n--- a/example.txt\n+++ b/example.txt\n@@ -1 +1 @@\n-before\n+after\n');

  function open(id) {
    store.submit({schema_version:1,request_id:id,brief:'Verify finish evidence',inputs:[],
      expected_output:'fixture evidence',execution_scope:'read-only'},{mode:'none'},'','fixture-owner');
    return store.claim(id,'fixture-claimant',subject,2).claim_id;
  }
  function blocked(id,claimId) {
    return store.finish(id,claimId,'blocked',summary,detail,subject,null,'dot');
  }

  const one=open('one_patch');
  const expected=workspace.saveArtifact('one_patch',one,'patch',bytes,'art_finish_patch_one');
  blocked('one_patch',one);
  const report=store.get('one_patch').report;
  assert.equal(report.outcome,'blocked');
  assert.deepEqual(report.workspace_evidence.patch_artifact,{...expected,sealed:true});
  assert.equal(blocked('one_patch',one).duplicate,true);
  assert.deepEqual(store.get('one_patch').report.workspace_evidence,report.workspace_evidence);

  const two=open('two_patches');
  workspace.saveArtifact('two_patches',two,'patch',bytes,'art_finish_patch_two_a');
  workspace.saveArtifact('two_patches',two,'patch',bytes,'art_finish_patch_two_b');
  blocked('two_patches',two);
  const ambiguous=store.get('two_patches').report.workspace_evidence;
  assert.equal(ambiguous.patch_artifact,undefined);
  assert.deepEqual(ambiguous.patch_association_note,{
    code:'ambiguous_sealed_patches',artifact_ids:['art_finish_patch_two_a','art_finish_patch_two_b'],
  });

  const none=open('no_patch');
  blocked('no_patch',none);
  assert.equal(store.get('no_patch').report.workspace_evidence,null);

  const old=open('previous_epoch');
  workspace.saveArtifact('previous_epoch',old,'patch',bytes,'art_finish_previous_epoch');
  store.db.prepare("UPDATE artifacts SET origin_epoch=0 WHERE id=?").run('art_finish_previous_epoch');
  blocked('previous_epoch',old);
  assert.equal(store.get('previous_epoch').report.workspace_evidence,null);
  console.log('PASS blocked finish retains one same-epoch patch, reports ambiguity, and leaves absent/prior evidence alone');
} finally {rmSync(home,{recursive:true,force:true});}
