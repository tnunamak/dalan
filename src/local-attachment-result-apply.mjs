import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { gitEnv } from './git-env.mjs';
import { verifyLocalAttachmentResult } from './local-attachment-owner-verify.mjs';

const fail=(local_code,message)=>{throw Object.assign(new Error(`${local_code}: ${message}`),{local_code});};

// `dalan apply` for a job bound to a local attachment (v2 §15.3 D3/D15, §15.4). The caller's checkout must still hold
// exactly the sealed input; otherwise this is a typed conflict and nothing is written or recorded. The delta is written
// first, then the bridge settles the verified acceptance and records applied; if the bridge refuses, the write is undone.
export async function applyLocalAttachmentResult({id,dir,request,now=Date.now}) {
  const top=spawnSync('git',['-C',dir,'rev-parse','--show-toplevel'],{encoding:'utf8',env:gitEnv(),timeout:10000});
  if(top.status!==0) fail('attachment_caller_conflict',`${dir} is not a git checkout; nothing was applied.`);
  const checkout=fs.realpathSync(top.stdout.trim());
  const material=await request('/local-attachments/apply-material','POST',{work:id});
  const delta=Buffer.from(material.delta_base64,'base64');
  let proof;
  try {
    proof=verifyLocalAttachmentResult({checkout,repo:material.repo,manifest:material.manifest,manifestSha256:material.manifest_sha256,
      sealedPatch:Buffer.from(material.sealed_patch_base64,'base64'),expectedInputTree:material.input_tree,outputDelta:delta,
      deltaBase:material.input_tree,expectedOutputTree:material.output_tree,expiresAtMs:material.expires_at,now});
  } catch(error) {
    if(error.code==='attachment_input_expired') fail('attachment_expired',`the attachment for ${id} expired; nothing was applied.`);
    if(error.code==='attachment_published_tree_mismatch') fail('attachment_caller_conflict',`${checkout} does not have the published base of ${id}; nothing was applied.`);
    throw error;
  }
  if(!proof.caller_matches) fail('attachment_caller_conflict',`${checkout} no longer matches the files sent with ${id}. Nothing was applied or recorded, and the job and its evidence are unchanged. Reconcile your changes yourself, or verify with dalan attachment verify --work ${id}.`);
  const git=(args)=>spawnSync('git',['-C',checkout,...args],{input:delta,env:gitEnv(),timeout:30000,encoding:'utf8'});
  if(delta.length) {
    proof.assertCallerUnchanged();
    const written=git(['apply','--whitespace=nowarn','-']);
    if(written.status!==0) fail('apply_failed',`git apply failed in ${checkout}: ${String(written.stderr).trim().slice(0,300)}`);
  }
  let recorded;
  try { recorded=await request('/local-attachments/applied','POST',{work:id}); }
  catch(error) {
    const undone=!delta.length||git(['apply','-R','--whitespace=nowarn','-']).status===0;
    throw Object.assign(new Error(`${error.message}\nThe bridge did not record the apply, so ${undone?'the change was removed again':'the change is still in '+checkout+'; remove it with git apply -R'}.`),{local_code:error.local_code??error.code});
  }
  const files=spawnSync('git',['-C',checkout,'-c','core.quotePath=false','apply','--numstat','-'],{input:delta,env:gitEnv(),encoding:'utf8',timeout:10000}).stdout.split('\n').filter(Boolean).map(line=>line.split('\t')[2]);
  return {request_id:id,applied:true,dir:checkout,files,decision:recorded.decision,local_attachment:recorded.local_attachment};
}
