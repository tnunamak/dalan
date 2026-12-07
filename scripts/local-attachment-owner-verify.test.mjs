import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { captureLocalAttachment } from '../src/local-attachment-capture.mjs';
import { verifyLocalAttachmentResult } from '../src/local-attachment-owner-verify.mjs';
const git=(cwd,...args)=>{
  const p=spawnSync('git',['-C',cwd,...args]); assert.equal(p.status,0,p.stderr.toString());return p.stdout;
};
const get=(cwd,...args)=>git(cwd,...args).toString().trim();
test('only the sealed augmented tree qualifies; independently moving caller is never changed', t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'local-verify-test-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  git(dir,'init','-q');git(dir,'config','user.name','Fixture');git(dir,'config','user.email','fixture@example.invalid');
  const file=path.join(dir,'note.txt'), put=s=>fs.writeFileSync(file,s);
  put('base\n');git(dir,'add','.');git(dir,'commit','-qm','pushed base');
  const base=get(dir,'rev-parse','HEAD'), publishedTree=get(dir,'rev-parse','HEAD^{tree}');
  put('base\nattached line\n');
  const captured=captureLocalAttachment({checkout:dir,repo:'fixture/repo',publishedBase:base,paths:['note.txt'],
    policy:{excludedPaths:[],credentialPathTerms:[]}});
  git(dir,'add','.');
  const inputTree=get(dir,'write-tree');
  assert.equal(captured.manifest.input_tree,inputTree);
  put('base\nworker rewrote attached line\n');git(dir,'add','.');const outputTree=get(dir,'write-tree');
  const delta=git(dir,'diff-tree','--no-commit-id','-r','-p','--full-index',inputTree,outputTree);
  git(dir,'reset','--quiet',base);put('base\nattached line\n');
  let now=1;
  const params={checkout:dir,repo:captured.manifest.repo,manifest:captured.manifest,manifestSha256:captured.manifest_sha256,sealedPatch:captured.patch,
    expectedInputTree:inputTree,outputDelta:delta,deltaBase:inputTree,expectedOutputTree:outputTree,expiresAtMs:10,now:()=>now};
  const index=fs.readFileSync(path.join(dir,'.git','index')),ref=get(dir,'rev-parse','HEAD');
  const proof=verifyLocalAttachmentResult(params);
  assert.equal(proof.caller_matches,true);assert.equal(proof.input_tree,inputTree);assert.equal(proof.output_tree,outputTree);
  assert.equal(proof.assertCallerUnchanged(),true);
  put('base\ncallers competing edit\n');
  assert.throws(proof.assertCallerUnchanged,{code:'attachment_caller_conflict'});
  assert.equal(verifyLocalAttachmentResult(params).caller_matches,false);
  assert.equal(fs.readFileSync(file,'utf8'),'base\ncallers competing edit\n');assert.deepEqual(fs.readFileSync(path.join(dir,'.git','index')),index);
  assert.equal(get(dir,'rev-parse','HEAD'),ref);
  assert.throws(()=>verifyLocalAttachmentResult({...params,deltaBase:publishedTree}),{code:'attachment_result_binding_mismatch'});
  assert.throws(()=>verifyLocalAttachmentResult({...params,expectedOutputTree:inputTree}),{code:'attachment_output_tree_mismatch'});
  now=10;assert.throws(()=>verifyLocalAttachmentResult(params),{code:'attachment_input_expired'});
  assert.throws(proof.assertCallerUnchanged,{code:'attachment_input_expired'});
});
