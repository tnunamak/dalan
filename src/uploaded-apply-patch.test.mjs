import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { selectUploadedPatch, uploadedArtifactId } from './uploaded-apply-patch.mjs';
import { uploadedPatchRefusal } from './workspace.mjs';

const first='art_finish_upload_test_first',second='art_finish_upload_test_other';
const patch=Buffer.from('diff --git a/docs/fixture.txt b/docs/fixture.txt\n--- a/docs/fixture.txt\n+++ b/docs/fixture.txt\n@@ -1 +1 @@\n-before\n+after\n');
const notes=Buffer.from('fixture observations, not a patch');
const requestId='fixture_uploaded_patch',claimId='fixture_claim';
const marker=name=>`Complete unified patch attached as ${name} (test evidence). No publication.`;
const mockRow=(name,body,extra={})=>({
  id:uploadedArtifactId(requestId,claimId,name),
  origin_claim_id:claimId,origin_epoch:3,size:body.length,
  sha256:createHash('sha256').update(body).digest('hex'),
  ...extra
});
const got=(names,artifacts)=>({
  request_id:requestId,status:'finished',claim:{claim_id:claimId,epoch:3},
  assignment:{execution_scope:'implementation',inputs:[{base_sha:'a'.repeat(40)}]},
  report:{request_id:requestId,claim_id:claimId,outcome:'blocked',result:names.map(marker).join('\n'),
    workspace_evidence:{patch_artifact:{size:0}}},artifacts
});
const parser=bytes=>{
  const out=spawnSync('git',['apply','--numstat','-z','-'],{input:bytes});
  if(out.status!==0) throw new Error('not a diff');
  return out.stdout.toString().split('\0').filter(Boolean).map(line=>line.split('\t')[2]);
};
const opts=(bodies, extra={})=>({fetch:art=>bodies[art.name],parseFiles:parser,allowsPath:p=>p.startsWith('docs/'),...extra});

test('manual apply resolves the named sealed alias even when its native patch is empty', async()=>{
  const row=mockRow(first,patch);
  const result=await selectUploadedPatch(got([first],[row]),opts({[first]:patch}));
  assert.equal(result.artifact.artifact_id,row.id);
  assert.deepEqual(result.patch,patch);
  const canonical=await selectUploadedPatch(got([row.id],[row]),opts({[row.id]:patch}));
  assert.equal(canonical.artifact.artifact_id,row.id);
});

test('two named unified diffs are ambiguous, while a named non-patch does not displace one valid patch', async()=>{
  const row=mockRow(first,patch),other=mockRow(second,patch);
  await assert.rejects(selectUploadedPatch(got([first,second],[row,other]),opts({[first]:patch,[second]:patch})),
    /more than one uploaded patch.*art_finish_upload_test_first.*art_finish_upload_test_other/);
  const result=await selectUploadedPatch(got([first,second],[row,mockRow(second,notes)]),opts({[first]:patch,[second]:notes}));
  assert.equal(result.artifact.artifact_id,row.id);
});

test('an inherited or unsealed item, an unused attachment and an ordinary mention cannot be selected', async()=>{
  for(const altered of [
    got([first],[mockRow(first,patch,{origin_epoch:2,inherited:true})]),
    got([first],[mockRow(first,patch,{origin_claim_id:'previous_claim'})]),
    got([first],[mockRow(first,patch,{sealed:false})]),
    got([second],[mockRow(first,patch)]),
    {...got([first],[mockRow(first,patch)]),report:{request_id:requestId,claim_id:claimId,result:`More notes about ${first}.`}}
  ]) assert.equal(await selectUploadedPatch(altered,opts({[first]:patch},{fetch:()=>assert.fail('must not fetch')})),null);
});

test('bad digest, unavailable writable scope and invalid diff do not select an upload', async()=>{
  const row=mockRow(first,patch);
  await assert.rejects(selectUploadedPatch(got([first],[{...row,sha256:'b'.repeat(64)}]),opts({[first]:patch})),/sealed report digest/);
  await assert.rejects(selectUploadedPatch(got([first],[row]),opts({[first]:patch},{allowsPath:()=>false})),/outside the assignment/);
  await assert.rejects(selectUploadedPatch(got([first],[mockRow(first,notes)]),opts({[first]:notes})),/no named sealed upload is a usable unified diff/);
});

test('a gzip upload the bridge would adopt is unpacked for the owner too, and its digest names the bytes applied', async()=>{
  const { gzipSync } = await import('node:zlib');
  const packed=gzipSync(patch),row=mockRow(first,packed);
  const result=await selectUploadedPatch(got([first],[row]),opts({[first]:packed}));
  assert.ok(result,'a gzip-compressed unified diff is a usable upload');
  assert.deepEqual(result.patch,patch);
  assert.equal(result.artifact.sha256,createHash('sha256').update(patch).digest('hex'),'applyPatch checks this digest against the unpacked body');
  assert.equal(result.artifact.upload_sha256,row.sha256);
  // R-032: size and digest name the same bytes (the unpacked patch); the sealed upload's own size is kept apart.
  assert.equal(result.artifact.size,patch.length); assert.equal(result.artifact.size,result.patch.length);
  assert.equal(result.artifact.upload_size,packed.length); assert.equal(row.size,packed.length);
});

test('the shared decoder holds the 8 MiB bound for a plain diff and a gzip upload alike, and a refusal names its reason', async()=>{
  const { gzipSync } = await import('node:zlib');
  const { decodeUploadedPatch, UPLOADED_PATCH_MAX_BYTES } = await import('./uploaded-apply-patch.mjs');
  const big=Buffer.concat([patch,Buffer.alloc(UPLOADED_PATCH_MAX_BYTES,0x20)]);                 // a plain diff over the bound
  assert.match(decodeUploadedPatch(big).reason,/over 8 MiB/);
  assert.match(decodeUploadedPatch(Buffer.concat([gzipSync(patch),Buffer.alloc(UPLOADED_PATCH_MAX_BYTES,1)])).reason,/over 8 MiB/);   // far over as sent
  assert.match(decodeUploadedPatch(gzipSync(big)).reason,/does not unpack within 8 MiB/);          // unpacks over the bound
  assert.ok(decodeUploadedPatch(patch).patch,'an ordinary diff is untouched');
  // R-034: the thrown error carries why each named upload was unusable.
  await assert.rejects(selectUploadedPatch(got([first],[mockRow(first,notes)]),opts({[first]:notes})),
    error => /no named sealed upload is a usable unified diff/.test(error.message)&&error.message.includes(first+': not a unified diff'));
});

// adoptUploadedPatch against a stub of the Workspace state it reads, so each refusal reason is checked without a bridge.
const adoptFixture=async(uploads,{applies=true,half=false,dirty=false,dir:workDir,then}={})=>{
  const fs=(await import('node:fs')).default, os=(await import('node:os')).default, path=(await import('node:path')).default;
  const { Workspace } = await import('./workspace.mjs');
  const dir=fs.mkdtempSync(path.join(os.homedir(),'.tmp','adopt-')), rows=new Map(), progress=[], applied=[];
  for(const [id,body,extra] of uploads) {
    const file=path.join(dir,id);fs.writeFileSync(file,body);
    rows.set(id,{path:file,size:body.length,sha256:createHash('sha256').update(body).digest('hex'),...extra});
  }
  const self={
    store:{
      assignmentMetadata:()=>({status:'claimed',assignment:{execution_scope:'implementation'}}),
      stamp:()=>'2001-02-03T04:05:06.000Z',
      db:{prepare:sql=>({get:id=>rows.get(id),run:(...args)=>{assert.match(sql,/INSERT INTO progress/);progress.push(args);}})},
    },
    ensure:()=>({dir:workDir??dir,input:{base_sha:'a'.repeat(40)}}),
    deltaBase:()=>'HEAD',
    diff:()=>({paths:(half&&dirty?spawnSync('git',['-C',workDir,'status','--porcelain'],{encoding:'utf8'}).stdout:dirty)?['docs/other.txt']:[]}),
    apply:(requestId,claimId,subject,text)=>{ if(half) { dirty=true; half(); throw new Error('No space left on device'); } if(!applies) throw new Error('git apply --check failed: missing.txt: No such file'); applied.push(text); },
  };
  const result=Workspace.prototype.adoptUploadedPatch.call(self,requestId,claimId,'dot','dot',uploads.map(([id])=>id));
  const after=then?.(self,result);
  fs.rmSync(dir,{recursive:true,force:true});
  return {result,progress,applied,after};
};

test('adoption names why an upload was not applied, records it as progress, and stamps notes with the Store clock', async()=>{
  const ok=await adoptFixture([[first,patch]]);
  assert.deepEqual(ok.result,{adopted:true,artifact_id:first});
  assert.equal(ok.progress.length,1);
  assert.equal(ok.progress[0][2],'2001-02-03T04:05:06.000Z','the adoption note uses the Store clock');

  const failed=await adoptFixture([[first,patch]],{applies:false});
  assert.equal(failed.result.adopted,false);
  assert.equal(failed.result.reason,'apply_failed');
  assert.match(failed.progress[0][1],/\[bridge\] did not apply the uploaded patch art_finish_upload_test_first.*git apply --check failed/);
  assert.equal(failed.progress[0][2],'2001-02-03T04:05:06.000Z');

  const both=await adoptFixture([[first,patch],[second,patch]]);
  assert.equal(both.result.reason,'more_than_one_patch');
  assert.equal(both.applied.length,0);
  assert.match(both.progress[0][1],/art_finish_upload_test_first, art_finish_upload_test_other/);

  const none=await adoptFixture([[first,notes]]);
  assert.equal(none.result.reason,'no_unified_diff');
  assert.equal(none.progress.length,1);

  const { gzipSync } = await import('node:zlib');
  const packed=await adoptFixture([[first,gzipSync(patch)]]);
  assert.deepEqual(packed.result,{adopted:true,artifact_id:first});
  assert.equal(packed.applied[0],patch.toString());
});

test('R-098 a completed finish is refused when the uploaded patch did not apply or adoption threw; no report is claimed stored wrongly',()=>{
  const failed={adopted:false,reason:'apply_failed',detail:'the uploaded patch art_x: does not apply'};
  assert.match(uploadedPatchRefusal('completed',failed),/^uploaded_patch_not_adopted: the bridge did not apply the uploaded patch art_x/);
  assert.doesNotMatch(uploadedPatchRefusal('completed',failed),/Nothing was stored/);
  assert.match(uploadedPatchRefusal('completed',failed),/No report was stored/);
  assert.match(uploadedPatchRefusal('completed',null,new Error('workspace could not be created')),/uploaded_patch_not_adopted: .*workspace could not be created/,'a thrown adoption error refuses a completed report too');
  assert.equal(uploadedPatchRefusal('blocked',failed),null,'a blocked report is stored');
  assert.equal(uploadedPatchRefusal('blocked',null,new Error('x')),null);
  assert.equal(uploadedPatchRefusal('completed',{adopted:false,reason:'no_unified_diff',detail:'none'}),null,'an upload that is no diff is not a patch to adopt');
  assert.equal(uploadedPatchRefusal('completed',{adopted:true,artifact_id:'a'}),null);
  assert.equal(uploadedPatchRefusal('completed',null),null);
});

// Three real commits in one `git format-patch` file. Two of them change the same file, one message quotes mail-like words, and one
// removed line reads "- ", which a diff shows as "-- ", the same as a mail signature.
const seriesFixture=async()=>{
  const fs=(await import('node:fs')).default, os=(await import('node:os')).default, path=(await import('node:path')).default;
  const dir=fs.mkdtempSync(path.join(os.homedir(),'.tmp','series-'));
  const git=(...args)=>{const r=spawnSync('git',['-C',dir,'-c','user.name=Fixture','-c','user.email=fixture@example.test',...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout;};
  const write=(name,text)=>{fs.mkdirSync(path.join(dir,'docs'),{recursive:true});fs.writeFileSync(path.join(dir,name),text);};
  git('init','-q');write('docs/a.txt','one\n- \nthree\n');git('add','.');git('commit','-qm','base');
  const base=git('rev-parse','HEAD').trim();
  write('docs/a.txt','one\nthree\n');write('docs/new.txt','new\n');git('add','.');git('commit','-qm','First\n\nFrom here on:\n-- \n@@ -1 +1 @@ is not a change');
  write('docs/a.txt','one\nthree\nfour\n');git('add','.');git('commit','-qm','Second');
  write('docs/new.txt','new\nnewer');git('add','.');git('commit','-qm','Third');
  const series=Buffer.from(git('format-patch','--stdout',base)), tree=git('rev-parse','HEAD^{tree}').trim();
  git('checkout','-q',base);
  return {dir,git,series,tree,remove:()=>fs.rmSync(dir,{recursive:true,force:true})};
};

test('a git format-patch series is read as its diffs in order, and applying them gives the same files as the commits', async()=>{
  const { decodeUploadedPatch } = await import('./uploaded-apply-patch.mjs');
  const { gzipSync } = await import('node:zlib');
  const {dir,git,series,tree,remove}=await seriesFixture();
  try {
    const decoded=decodeUploadedPatch(series);
    assert.equal(decoded.series,true);
    assert.doesNotMatch(decoded.text,/^(?:From|Subject|Date):? /m);
    assert.equal(decoded.text.match(/^diff --git /gm).length,4);
    const run=(...args)=>spawnSync('git',['-C',dir,'apply',...args,'-'],{input:decoded.patch,encoding:'utf8'});
    assert.equal(run('--index').stderr,'');
    assert.equal(git('write-tree').trim(),tree,'the same files as after the three commits');
    git('reset','-q','--hard');
    assert.deepEqual(decodeUploadedPatch(gzipSync(series)).patch,decoded.patch);
    assert.match(decodeUploadedPatch(Buffer.from('From '+'a'.repeat(40)+' Mon Sep 17 00:00:00 2001\nSubject: no change here\n')).reason,/not a unified diff/);

    const adopted=await adoptFixture([[first,series]]);
    assert.deepEqual(adopted.result,{adopted:true,artifact_id:first});
    assert.equal(adopted.applied[0],decoded.text);
    // A hand-in that is not taken takes the series back out, also a file that one commit made and a later one changed.
    const { Workspace } = await import('./workspace.mjs');
    const undone=await adoptFixture([[first,series]],{dir,then:(self,result)=>{
      assert.equal(run().status,0);
      assert.notEqual(git('status','--porcelain'),'');
      return Workspace.prototype.undoAdoptedPatch.call({...self,activeChecks:new Set()},result);
    }});
    assert.equal(undone.after,true);
    assert.equal(git('status','--porcelain'),'');
    const both=await adoptFixture([[first,series],[second,patch]]);
    assert.deepEqual(both.result,{adopted:true,artifact_id:second},'one whole diff beside the series is the patch');
    // One file for each commit, or commits for another base: the worker's finish is stored as before, and nothing is applied.
    for(const kept of [await adoptFixture([[first,series],[second,series]]),await adoptFixture([[first,series]],{applies:false})]) {
      assert.equal(kept.result.reason,'no_unified_diff');
      assert.equal(kept.applied.length,0);
      assert.equal(uploadedPatchRefusal('completed',kept.result),null);
    }

    // The disk ran full in the middle: half of the commits in the folder are no finished change.
    const half=await adoptFixture([[first,series]],{dir,half:()=>{
      assert.equal(run().status,0);
      assert.notEqual(git('status','--porcelain'),'');
    }});
    assert.equal(half.result.reason,'apply_failed');
    assert.equal(git('status','--porcelain'),'','the folder is clean again, so the same finish applies the whole series');
    assert.match(uploadedPatchRefusal('completed',half.result),/^uploaded_patch_not_adopted/);

    assert.doesNotMatch(half.result.detail,/still in the workspace/);
    // A file of the worker's that git ignores is in no commit. It was there before the series, so it stays, and the answer says what is left.
    const { writeFileSync, readFileSync } = await import('node:fs'), own=`${dir}/docs/new.txt`;
    writeFileSync(`${dir}/.git/info/exclude`,'docs/new.txt\n');writeFileSync(own,'mine\n');
    const ignored=await adoptFixture([[first,series]],{dir,half:()=>writeFileSync(`${dir}/docs/a.txt`,'half\n')});
    assert.equal(ignored.result.reason,'apply_failed');
    assert.equal(readFileSync(own,'utf8'),'mine\n');
    assert.equal(git('status','--porcelain'),'');
    // Git cannot put the file back (another git holds the index): nothing is deleted, and the answer says so.
    writeFileSync(`${dir}/.git/index.lock`,'');
    const stuck=await adoptFixture([[first,series]],{dir,half:()=>writeFileSync(`${dir}/docs/a.txt`,'half\n')});
    assert.match(stuck.result.detail,/Part of it is still in the workspace/);
    assert.equal(readFileSync(`${dir}/docs/a.txt`,'utf8'),'half\n');

    const selected=await selectUploadedPatch(got([first],[mockRow(first,series)]),opts({[first]:series}));
    assert.deepEqual(selected.patch,decoded.patch);
    assert.equal(selected.artifact.sha256,createHash('sha256').update(decoded.patch).digest('hex'));
    const whole=await selectUploadedPatch(got([first,second],[mockRow(first,series),mockRow(second,patch)]),opts({[first]:series,[second]:patch}));
    assert.deepEqual(whole.patch,patch);
  } finally {remove();}
});

test('a series beside a change that is already in the workspace is an attachment, as before; a whole diff there is still refused', async()=>{
  const {series,remove}=await seriesFixture();
  try {
    assert.equal((await adoptFixture([[first,series]],{dirty:true})).result,null);
    await assert.rejects(adoptFixture([[first,patch]],{dirty:true}),/patch_artifact_mismatch/);
  } finally {remove();}
});
