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
    if(sql.includes('same_job_attempt_ledgers'))return {get:()=>undefined};
    assert.match(sql,/checked_patch_reapplications/);
    return {get:()=>null};
  }},get:()=>({assignment:{}}),assignmentMetadata:()=>({assignment:{}}),sealedUploads:()=>[]},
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
  const gate=source.indexOf('assertPatchToApply(got.report,id)');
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
    applyUploaded:(...args)=>{writes.push(args);return ()=>true;}});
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


function heldPatchFixture(t,tag) {
  const dir=fs.mkdtempSync(process.env.TMPDIR+'/held-named-');
  let now=1_800_000_000_000,store=new Store(dir+'/store.sqlite',{now:()=>now});
  t.after(()=>{store.db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const id='fixture-held-'+tag,subject='fixture-subject',worker='dot';
  const assignment={schema_version:1,request_id:id,brief:'Inert finish fixture',inputs:[],
    execution_scope:'implementation',expected_output:'fixture evidence',
    protocol:{profile:'job-v0',source:'source',scope:'scope',policy:'policy',destination:'owner',retain_until_ms:now+100000}};
  store.submit(assignment,{mode:'none'},null,'fixture-owner',false,null,'normal',null,assignment,null,worker,'worker');
  const claim=store.claim(id,'fixture',subject,20,null,worker,'acq-'+id,1000,
    {key:'claim',revision:store.protocolRevision(id),epoch:0});
  const seal=(kind,name,body)=>{
    const bytes=Buffer.from(body),path=dir+'/'+name,sha256=createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path,bytes);
    store.db.prepare("INSERT INTO artifacts(id,request_id,claim_id,origin_claim_id,origin_epoch,kind,path,size,sha256,sealed,created_at) VALUES(?,?,?,?,?,?,?,?,?,1,?)")
      .run(name,id,claim.claim_id,claim.claim_id,claim.epoch,kind,path,bytes.length,sha256,store.stamp());
    return {artifact_id:name,sha256,size:bytes.length,kind,sealed:true};
  };
  const diff=letter=>'diff --git a/fixture.txt b/fixture.txt\n--- a/fixture.txt\n+++ b/fixture.txt\n@@ -1 +1 @@\n-old\n+'+letter+'\n';
  const a=seal('patch','captured-A',diff('A')),b=seal('upload','named-B',diff('B'));
  const matching=seal('upload','named-A',diff('A')),notes=seal('upload','plain-notes','not a patch');
  now+=1001;
  assert.ok(store.sweepStaleLeases().held.includes(id));
  assert.equal(store.heldNativeEpoch(id,claim.claim_id),true);
  const state=()=>JSON.stringify({
    claim:store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id),
    hold:store.stopUnprovedHold(id,claim.claim_id),revision:store.protocolRevision(id),
    progress:store.db.prepare('SELECT * FROM progress WHERE request_id=?').all(id),
    report:store.get(id).report,
  });
  const finish=(names,{capture=true,patch=a}={})=>store.finish(id,claim.claim_id,'completed','Fixture held finish',
    JSON.stringify({source:'source',policy:'policy'}),subject,
    !capture&&patch?{base_sha:'a'.repeat(40),diff_bytes:patch.size,diff_sha256:patch.sha256,patch_artifact:patch}:null,worker,
    {key:'finish-'+names.join('-'),revision:store.protocolRevision(id),epoch:claim.epoch,args:{artifact_ids:names}},
    capture?()=>patch?{base_sha:'a'.repeat(40),diff_bytes:patch.size,diff_sha256:patch.sha256,patch_artifact:patch}:null:null);
  return {store,id,claim,seal,a,b,matching,notes,state,finish};
}

test('held native finish refuses captured A behind explicitly named, sealed B and leaves the expired hold unchanged',t=>{
  const f=heldPatchFixture(t,'different');
  const before=f.state();
  assert.throws(()=>f.finish([f.b.artifact_id]),{code:'patch_artifact_mismatch'});
  assert.equal(f.state(),before);
  assert.equal(f.store.heldNativeEpoch(f.id,f.claim.claim_id),true);
  assert.equal(f.store.get(f.id).report,null);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM claim_command_receipts WHERE job=? AND command_key LIKE 'finish-%'").get(f.id).n,0);
  const corrected=f.finish([f.matching.artifact_id,f.notes.artifact_id]);
  assert.equal(corrected.result_authority,true);
  const report=f.store.get(f.id).report;
  assert.deepEqual(report.workspace_evidence.named_finish_patch_digests,[f.a.sha256]);
  assert.equal(report.delegated_result.verification.reason,'grant_ended_before_finish');
  assert.doesNotThrow(()=>assertPatchEvidenceBinding(report));
  assert.equal(f.store.reserveApply(f.id).state,'applying');
});

test('held named attachment integrity is checked before any terminal-only lease shim',t=>{
  const f=heldPatchFixture(t,'before-shim');
  const row=f.store.db.prepare('SELECT path FROM artifacts WHERE id=?').get(f.b.artifact_id);
  fs.writeFileSync(row.path,'fixture changed after seal');
  const before=f.state(),restore=f.store.reviveHeldClaim;
  let entered=0;
  f.store.reviveHeldClaim=function(...args){entered++;return restore.apply(this,args);};
  assert.throws(()=>f.finish([f.b.artifact_id]),{code:'finish_attachment_unavailable'});
  assert.equal(entered,0,'inspect attachment while the grant is still expired');
  assert.equal(f.state(),before);
});

test('held finish with pre-existing exact evidence rejects ambiguity without entering the lease shim',t=>{
  const f=heldPatchFixture(t,'preexisting');
  const before=f.state(),restore=f.store.reviveHeldClaim;
  let entered=0;
  f.store.reviveHeldClaim=function(...args){entered++;return restore.apply(this,args);};
  assert.throws(()=>f.finish([f.b.artifact_id],{capture:false}),{code:'patch_artifact_mismatch'});
  assert.equal(entered,0);
  assert.equal(f.state(),before);
});

test('legacy held native report with exact captured A vs retained named B refuses owner reserve',t=>{
  const f=heldPatchFixture(t,'legacy-conflict');
  // Build real held report, receipt and immutable binding, then model
  // the pre-guard historical association using only disposable SQLite rows.
  f.finish([f.notes.artifact_id]);
  const existing=f.store.db.prepare('SELECT identity FROM immutable_result_bindings WHERE job=?').get(f.id);
  const binding=JSON.parse(existing.identity);
  binding.artifacts=[{id:f.b.artifact_id,origin_claim:f.claim.claim_id,origin_epoch:f.claim.epoch,
    sha256:f.b.sha256,size:f.b.size}];
  f.store.db.prepare('UPDATE immutable_result_bindings SET identity=? WHERE job=?').run(JSON.stringify(binding),f.id);
  const report=f.store.get(f.id).report, workspace={...report.workspace_evidence};
  delete workspace.named_finish_patch_digests;
  f.store.db.prepare('UPDATE reports SET workspace_evidence=? WHERE request_id=?').run(JSON.stringify(workspace),f.id);
  assert.equal(f.store.get(f.id).report.workspace_evidence.patch_artifact.sha256,f.a.sha256);
  assert.equal(f.store.get(f.id).report.delegated_result.verification.reason,'grant_ended_before_finish');
  assert.throws(()=>f.store.reserveApply(f.id),{code:'patch_artifact_mismatch'});
  assert.equal(f.store.applyState(f.id),null);
  assert.equal(f.store.latestDecision(f.id),null);
});

test('held unbound report keeps exact authoritative readback without inventing a patch',t=>{
  const f=heldPatchFixture(t,'unbound');
  // This assignment has no captured patch or workspace: remove the spare
  // test helper's sealed workspace candidate, not the declared upload.
  f.store.db.prepare('DELETE FROM artifacts WHERE id=?').run(f.a.artifact_id);
  const terminal=f.finish([f.b.artifact_id],{patch:null});
  const report=f.store.get(f.id).report;
  assert.equal(terminal.result_authority,true);
  assert.ok(!report.workspace_evidence?.patch_artifact);
  assert.doesNotThrow(()=>assertPatchEvidenceBinding(report));
});

test('CLI guard recognizes the structured named-patch mismatch and typed reserve refusal',async()=>{
  const report={workspace_evidence:{patch_artifact:{artifact_id:'A',sha256:initial,size:5},
    diff_sha256:initial,named_finish_patch_digests:[later]}};
  assert.throws(()=>assertPatchEvidenceBinding(report),{local_code:'patch_artifact_mismatch'});
  const {patchEvidenceHttpFields}=await import('../src/patch-evidence-binding.mjs');
  const body={code:'patch_artifact_mismatch'};
  assert.deepEqual(patchEvidenceHttpFields(409,body),{local_code:'patch_artifact_mismatch'});
  assert.deepEqual(patchEvidenceHttpFields(400,body),{});
  assert.deepEqual(patchEvidenceHttpFields(409,{error:body.code}),{});
  const cli=fs.readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const server=fs.readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  assert.match(cli,/\.\.\.patchEvidenceHttpFields\(res\.statusCode,value\)/);
  assert.match(cli,/if\(e\.local_code==='patch_artifact_mismatch'\|\|.*\) throw e/);
  assert.match(server,/if\(e\.code==='patch_artifact_mismatch'\)return json\(res,409,/);
  const beforeSnapshot=server.split("case 'finish':")[1].split('// A job bound to a local attachment always snapshots')[0];
  const heldGate=beforeSnapshot.indexOf('!store.heldNativeEpoch(requestId,claimId)');
  assert.ok(heldGate>=0);
  for(const effect of ['workspace.adoptUploadedPatch(','workspace.checkBeforeFinish('])
    assert.ok(beforeSnapshot.indexOf(effect)>heldGate,effect);
});

test('the digest of a result: an empty patch is no patch, a real or a contradicted one stays as it was',()=>{
  const store=new Store(':memory:'); const at='2026-01-05T12:00:00.000Z';
  const empty=createHash('sha256').update('').digest('hex'), real=createHash('sha256').update('real').digest('hex');
  let n=0;
  const digestOf=(evidence,candidate)=>{
    const id=`fixture-digest-${++n}`, receipt=`report-${n}`;
    store.db.prepare("INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at) VALUES(?,'{}','x','','','finished',?)").run(id,at);
    store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,workspace_evidence) VALUES(?,'c','blocked','s','r',?,?,?)").run(id,receipt,at,JSON.stringify(evidence));
    store.db.exec('PRAGMA foreign_keys=OFF');
    store.db.prepare('INSERT INTO delegated_result_receipts(report_id,request_id,body) VALUES(?,?,?)').run(receipt,id,JSON.stringify({candidate}));
    store.db.exec('PRAGMA foreign_keys=ON');
    return store.exactResultDigest(id);
  };
  const patch=(size,sha256)=>({diff_bytes:size,diff_sha256:sha256,patch_artifact:{artifact_id:'p',size,sha256}});
  const words=digestOf(null,'none');
  assert.match(words,/^[a-f0-9]{64}$/);
  assert.equal(digestOf(patch(0,empty),'none'),words,'no change, and the worker says so');
  for(const odd of [patch(0,real),{...patch(0,empty),diff_sha256:real},{...patch(0,empty),diff_bytes:4},{...patch(0,empty),patch_artifact:{artifact_id:'p',size:0,sha256:real}},{...patch(0,empty),patch_artifact:{size:0,sha256:empty}}])
    assert.equal(digestOf(odd,'none'),null,'evidence that contradicts itself is refused, as before');
  assert.equal(digestOf(patch(4,real),{artifact_id:'p',size:4,sha256:real}),real,'a real patch');
  assert.equal(digestOf(patch(4,real),'none'),null,'files changed, but the worker named no patch');
  assert.equal(digestOf(patch(0,empty),{artifact_id:'p',size:4,sha256:real}),null,'the worker named a patch, but nothing was captured');
  assert.equal(digestOf({...patch(0,empty),named_finish_patch_digests:[real]},'none'),null);
  assert.equal(digestOf({...patch(0,empty),patch_association_note:{code:'ambiguous_sealed_patches'}},'none'),null);
  store.db.close();
});
