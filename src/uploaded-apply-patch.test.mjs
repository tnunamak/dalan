import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { selectUploadedPatch, uploadedArtifactId } from './uploaded-apply-patch.mjs';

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
