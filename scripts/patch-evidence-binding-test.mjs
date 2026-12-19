import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {Store} from '../src/store.mjs';
import {Workspace} from '../src/workspace.mjs';
import {assertPatchEvidenceBinding} from '../src/patch-evidence-binding.mjs';

const initial='a'.repeat(64), later='b'.repeat(64);
test('Workspace refuses a changed second diff before saving any artifact',()=>{
  const ws=Object.create(Workspace.prototype), saved=[];
  Object.assign(ws,{activeChecks:new Set(),store:{db:{isTransaction:true,prepare(sql){
    if(sql.includes('FROM workspaces'))return {get:()=>({path:'/fixture/never-open',base_sha:'fixture-pin'})};
    assert.match(sql,/checked_patch_reapplications/);
    return {get:()=>null};
  }},get:()=>({assignment:{}}),sealedUploads:()=>[]},
  result:()=>({base_sha:'fixture-pin',diff_sha256:initial,diff_bytes:5}),
  diffFilter:()=>null,diffScope:()=>null,diff:()=>({patch:'later',sha256:later,bytes:5,omissions:[]}),
  saveArtifactInTransaction:(...args)=>{saved.push(args);return {sha256:later}}});
  assert.throws(()=>ws.snapshotInTransaction('fixture','claim','subject','dot',()=>{}),{code:'patch_artifact_mismatch'});
  assert.deepEqual(saved,[]);
  ws.result=()=>({base_sha:'fixture-pin',diff_sha256:later,diff_bytes:5});
  assert.equal(ws.snapshotInTransaction('fixture','claim','subject','dot',()=>{}).patch_artifact.sha256,later);
  assert.equal(saved.length,1);
});

test('owner apply rejects a mismatched structured digest before any apply step',()=>{
  const artifact={artifact_id:'fixture',size:42,sha256:later};
  const report=(overrides={})=>({workspace_evidence:{patch_artifact:artifact,diff_sha256:later},...overrides});
  for(const mismatched of [
    report({workspace_evidence:{patch_artifact:artifact,diff_sha256:initial}}),
    report({delegated_result:{candidate:{patch_sha256:initial,artifact_id:'fixture'}}}),
    report({delegated_result:{candidate:{patch_sha256:later,artifact_id:'other'}}}),
    report({workspace_evidence:{diff_sha256:later}}),
    report({workspace_evidence:{patch_association_note:{code:'ambiguous_sealed_patches'}}}),
  ]){
    let calls=0;
    assert.throws(()=>{assertPatchEvidenceBinding(mismatched);calls++;},{code:'patch_artifact_mismatch'});
    assert.equal(calls,0);
  }
  assert.doesNotThrow(()=>assertPatchEvidenceBinding(report({delegated_result:{candidate:{patch_sha256:later,artifact_id:'fixture'}}})));
  assert.doesNotThrow(()=>assertPatchEvidenceBinding({result:'Untrusted prose is not a digest pin.',workspace_evidence:{patch_artifact:{size:0}}}));
  // CLI source witness: the production caller reaches this pure gate before
  // checkout work, patch downloads, or a write reservation.
  const source=fs.readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8').split("case 'apply':")[1].split(/\n    case '/)[0];
  const gate=source.indexOf('assertPatchEvidenceBinding(got.report)');
  assert.ok(gate>=0);
  for(const op of ['indexArtifacts(', 'applyLocalAttachmentResult(', 'fs.mkdtempSync(', 'phase(\'reserve\')', 'await download('])
    assert.ok(source.indexOf(op)>gate,op);
});

test('a later sealed artifact cannot replace the real Store finish digest or its exact replay',t=>{
  const s=new Store(':memory:'); t.after(()=>s.db.close());
  const id='fixture-stable-patch-report',subject='fixture-worker-subject',worker='dot';
  s.submit({schema_version:1,request_id:id,brief:'Fixture',inputs:[],expected_output:'Synthetic',execution_scope:'implementation'},
    {mode:'none'},null,'fixture-owner');
  const c=s.claim(id,'fixture-worker',subject,worker);
  const artifact={artifact_id:'fixture-original',kind:'patch',size:5,sha256:initial};
  const add=s.db.prepare(`INSERT INTO artifacts
    (id,request_id,claim_id,origin_claim_id,origin_epoch,kind,path,size,sha256,sealed,created_at)
    VALUES(?,?,?,?,?,?,?,5,?,1,?)`);
  const save=(name,kind,digest,at)=>add.run(name,id,c.claim_id,c.claim_id,c.epoch,kind,'/fixture/never-read/'+name,digest,at);
  save(artifact.artifact_id,'patch',initial,'2020-01-01T00:00:00.000Z');
  const args=[id,c.claim_id,'completed','Fixture finish','Inert result',subject,null,worker,null];
  const first=s.finish(...args,()=>({diff_sha256:initial,diff_bytes:5,patch_artifact:artifact}));
  assert.ok(first.receipt_id);
  assert.equal(s.resultDigest(id),initial);
  assert.equal(s.exactResultDigest(id),initial);
  // Inject late sealed inventory metadata without performing an upload or
  // touching artifact bytes. This emulates retained or imported artifact rows.
  save('fixture-later-upload','upload',later,'2099-01-01T00:00:00.000Z');
  save('fixture-later-patch','patch',later,'2099-01-01T00:00:00.000Z');
  assert.equal(s.resultDigest(id),initial);
  assert.equal(s.exactResultDigest(id),initial);
  const duplicate=s.finish(...args,()=>assert.fail('an exact replay must not recapture a different artifact'));
  assert.equal(duplicate.duplicate,true);
  assert.equal(duplicate.receipt_id,first.receipt_id);
  assert.equal(s.get(id).report.workspace_evidence.patch_artifact.artifact_id,artifact.artifact_id);
});

test('dirty finish refuses a different named sealed patch before any check or report', t=>{
  const s=new Store(':memory:'); t.after(()=>s.db.close());
  const id='fixture-dirty-named-patch',subject='fixture-worker-subject',worker='dot';
  s.submit({schema_version:1,request_id:id,brief:'Fixture',inputs:[],expected_output:'Synthetic',execution_scope:'implementation'},
    {mode:'none'},null,'fixture-owner');
  const c=s.claim(id,'fixture-worker',subject,worker);
  const ws=Object.create(Workspace.prototype), writes=[], checks=[];
  Object.assign(ws,{store:s,ensure:()=>({dir:'/fixture/never-open',input:{base_sha:'fixture-pin'}}),
    diff:()=>({paths:['fixture.txt'], omissions:[]}),
    apply:(...args)=>{writes.push(args);return {ok:true};}});
  const dir=fs.mkdtempSync(process.env.TMPDIR+'/dirty-named-');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const add=s.db.prepare(`INSERT INTO artifacts
    (id,request_id,claim_id,origin_claim_id,origin_epoch,kind,path,size,sha256,sealed,created_at)
    VALUES(?,?,?,?,?,'upload',?,?,?,1,?)`);
  function seal(name,body) {
    const file=dir+'/'+name,bytes=Buffer.from(body);
    fs.writeFileSync(file,bytes);
    add.run(name,id,c.claim_id,c.claim_id,c.epoch,file,bytes.length,createHash('sha256').update(bytes).digest('hex'),'2020-01-01T00:00:00.000Z');
    return name;
  }
  const patch=seal('named-patch-b','diff --git a/fixture.txt b/fixture.txt\n--- a/fixture.txt\n+++ b/fixture.txt\n@@ -1 +1 @@\n-base\n+change B\n');
  const notes=seal('notes','plain non-patch notes');
  assert.equal(ws.adoptUploadedPatch(id,c.claim_id,subject,worker,[notes]),null);
  const captureA=()=>({diff_sha256:initial,diff_bytes:5,patch_artifact:{artifact_id:'captured-A',sha256:initial,size:5}});
  const finish=()=>{
    ws.adoptUploadedPatch(id,c.claim_id,subject,worker,[patch]);
    checks.push('would reserve check');
    const report=s.finish(id,c.claim_id,'completed','Fixture finish','Inert result',subject,null,worker,null,captureA);
    assertPatchEvidenceBinding(s.get(id).report);
    return report;
  };
  assert.throws(finish,{code:'patch_artifact_mismatch'});
  assert.deepEqual(writes,[]);
  assert.deepEqual(checks,[]);
  assert.equal(s.get(id).report,null);
  ws.diff=()=>({paths:[],omissions:[]});
  assert.deepEqual(ws.adoptUploadedPatch(id,c.claim_id,subject,worker,[patch]),{adopted:true,artifact_id:patch});
  assert.equal(writes.length,1,'clean named adoption is unchanged');
});
