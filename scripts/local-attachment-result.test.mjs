import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { captureLocalAttachment } from '../src/local-attachment-capture.mjs';
import { localAttachmentResultCommand } from '../src/local-attachment-cli.mjs';
import { Store } from '../src/store.mjs';
import { localAttachmentAuthority } from '../src/local-attachment-authority.mjs';
import { makeLocalAttachmentResultConsumer, localAttachmentPublicationRestriction } from '../src/local-attachment-result.mjs';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
const bytes=Buffer.from('ordinary fixture source');
const digest=createHash('sha256').update(bytes).digest('hex');
const user='fixture owner', input='a'.repeat(40), output='b'.repeat(40);
const recipient={relationship_side:'fixture side',principal:'fixture principal',route:'fixture route',adapter_binding:'fixture adapter',address:'fixture destination'};
test('registered and linked work cannot publish; verified envelopes settle once, including after expiry',t=>{
  let ms=10;
  const s=new Store(':memory:',{now:()=>ms});
  t.after(()=>s.db.close());const tx=f=>s.transaction(f);
  const job='req_attachment_base',successor='req_attachment_later',other='req_published_only';
  for(const id of [job,successor,other])s.submit({schema_version:1,request_id:id,brief:'fixture',inputs:[],expected_output:'fixture',execution_scope:'read-only'},{mode:'none'},'','owner');
  const outId='art_output_fixture';
  const authority=localAttachmentAuthority({db:s.db,now:()=>ms,retentionMs:100,ownerHasAuthority:(_,value)=>value===user,
    workerHasAuthority:({claim_id,epoch})=>claim_id==='claim_fixture'&&epoch===1,
    findSealedArtifact:({work})=>({work,sealed:true,patch_sha256:digest,expires_at:40,bytes}),
    verifyOwnerResult:()=>true,parentsForWork:()=>[]});
  const binding=tx(()=>authority.seal({work:job,capability:user,recipient,repo:'fixture/repo',published_base:'c'.repeat(40),published_tree:'d'.repeat(40),
    input_tree:input,manifest_sha256:'e'.repeat(64),artifact_id:'art_input_fixture',patch_sha256:digest,expires_at:30}));
  s.db.prepare('INSERT INTO job_follows(request_id,prior_id,at) VALUES(?,?,?)').run(successor,job,new Date(ms).toISOString());
  assert.equal(localAttachmentPublicationRestriction(s.db,other),null);
  assert.equal(s.publicationAuthority(job).publish_restriction,'attachment_standing_publication_forbidden');
  assert.deepEqual(s.publicationAuthority(job),s.publicationAuthority(successor));
  assert.throws(()=>s.reserveApply(job),{code:'attachment_requires_verified_result_path'});
  let verified;
  const consumer=makeLocalAttachmentResultConsumer({db:s.db,authority,
    lookupSealedOutput:({work,id})=>({work,id,origin_claim:'claim_fixture',origin_epoch:1,sealed:true,sha256:digest}),
    readVerifiedReceipt:()=>verified});
  const envelope={binding_sha256:binding.binding_sha256,input_tree:input,output_tree:output,delta_artifact_id:outId,delta_sha256:digest};
  const context={work:job,recipient,claim_id:'claim_fixture',epoch:1,key:'finish once'};
  assert.throws(()=>tx(()=>consumer.finish(context,undefined)),{code:'attachment_result_envelope_invalid'});
  assert.equal(tx(()=>consumer.finish({work:other},undefined)),null);
  assert.throws(()=>tx(()=>consumer.finish(context,{...envelope,delta_sha256:'f'.repeat(64)})),{code:'attachment_output_artifact_not_bound'});
  assert.throws(()=>tx(()=>consumer.finish(context,{...envelope,input_tree:output})),{code:'attachment_result_envelope_invalid'});
  const finished=tx(()=>consumer.finish(context,envelope));assert.equal(finished.authoritative,true);
  assert.throws(()=>consumer.recover({work:job,capability:user}),{code:'attachment_result_unavailable'});
  const accept={work:job,capability:user,key:'accept once'};
  assert.throws(()=>tx(()=>consumer.accept(accept,'fixture check')),{code:'attachment_verification_not_bound'});
  verified={work:job,binding_sha256:binding.binding_sha256,result_sha256:finished.result_sha256};
  const accepted=tx(()=>consumer.accept(accept,'fixture check'));assert.equal(accepted.accepted,true);
  const recovered=consumer.recover({work:job,capability:user});
  assert.deepEqual(recovered.receipt,accepted);
  assert.deepEqual(recovered.envelope,envelope);
  assert.equal(recovered.binding.manifest_sha256,'e'.repeat(64));
  assert.throws(()=>consumer.recover({work:job,capability:'wrong owner'}),{code:'attachment_owner_required'});
  assert.throws(()=>consumer.recover({work:other,capability:user}),{code:'attachment_result_unavailable'});
  ms=31;
  assert.deepEqual(consumer.recover({work:job,capability:user}),recovered);
  assert.deepEqual(tx(()=>consumer.finish(context,envelope)),finished);
  assert.deepEqual(tx(()=>consumer.accept(accept,'fixture check')),accepted);
  assert.throws(()=>tx(()=>consumer.finish({...context,key:'second'},envelope)),{code:'attachment_receipt_conflict'});
});

test('owner verifies original input and worker output but never edits the independently changed checkout',async t=>{
  const scratch=fs.mkdtempSync(path.join(os.tmpdir(),'dlan-attachment-result-'));
  t.after(()=>fs.rmSync(scratch,{recursive:true,force:true}));
  const checkout=path.join(scratch,'work');fs.mkdirSync(checkout);
  const git=(...args)=>{
    const r=spawnSync('git',args,{cwd:checkout});
    assert.equal(r.status,0,r.stderr?.toString());
    return r.stdout;
  };
  git('init','-q');git('config','user.email','fixture@example.invalid');git('config','user.name','Fixture');
  const note=path.join(checkout,'note.txt');
  fs.writeFileSync(note,'Published fixture.\n');git('add','note.txt');git('commit','-qm','published');
  const base=git('rev-parse','HEAD').toString().trim();
  const original='Original local text.\n';fs.writeFileSync(note,original);
  const captured=captureLocalAttachment({checkout,repo:'fixture/repo',publishedBase:base,paths:['note.txt'],
    policy:{excludedPaths:[],credentialPathTerms:[]}});
  git('add','note.txt');
  assert.equal(git('write-tree').toString().trim(),captured.manifest.input_tree);
  fs.writeFileSync(note,'Worker fixture revision.\n');
  const delta=git('diff','--full-index','--no-ext-diff');
  git('add','note.txt');const next=git('write-tree').toString().trim();
  git('reset','-q');fs.writeFileSync(note,original);
  const hash=x=>createHash('sha256').update(x).digest('hex');
  const envelope={binding_sha256:'c'.repeat(64),input_tree:captured.manifest.input_tree,output_tree:next,
    delta_artifact_id:'art_fixture_delta',delta_sha256:hash(delta)};
  const bundle={receipt:{accepted:true,input_tree:envelope.input_tree,output_tree:next,
    result_sha256:hash(canonicalJson(envelope))},envelope,binding:{repo:'fixture/repo',
    published_base:base,published_tree:captured.manifest.published_tree,manifest_sha256:captured.manifest_sha256,
    patch_sha256:captured.manifest.patch_sha256,expires_at:Date.now()+60000}};
  const localFiles=['manifest.json','original.diff','worker.diff'].map(file=>path.join(scratch,file));
  fs.writeFileSync(localFiles[0],canonicalJson(captured.manifest));fs.writeFileSync(localFiles[1],captured.patch);
  fs.writeFileSync(localFiles[2],delta);
  const args=['--work','req_attachment_local','--dir',checkout,'--manifest',localFiles[0],
    '--input-patch',localFiles[1],'--delta',localFiles[2]];
  const run=()=>localAttachmentResultCommand(args,{recover:async()=>bundle});
  const first=await run();
  assert.equal(first.verified,true);assert.equal(first.caller_matches,true);assert.equal(first.applied,false);
  assert.equal(first.output_tree,next);assert.equal(fs.readFileSync(note,'utf8'),original);
  const independent='Owner independently revised this.\n';fs.writeFileSync(note,independent);
  const changed=await run();
  assert.equal(changed.verified,true);assert.equal(changed.caller_matches,false);assert.equal(changed.applied,false);
  assert.equal(fs.readFileSync(note,'utf8'),independent);
  fs.writeFileSync(localFiles[2],'Unrelated ordinary input.\n');
  await assert.rejects(run(),{local_code:'attachment_output_artifact_not_bound'});
  assert.equal(fs.readFileSync(note,'utf8'),independent);
});
