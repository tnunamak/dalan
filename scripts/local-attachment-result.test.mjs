import assert from 'node:assert/strict';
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
  const accept={work:job,capability:user,key:'accept once'};
  assert.throws(()=>tx(()=>consumer.accept(accept,'fixture check')),{code:'attachment_verification_not_bound'});
  verified={work:job,binding_sha256:binding.binding_sha256,result_sha256:finished.result_sha256};
  const accepted=tx(()=>consumer.accept(accept,'fixture check'));assert.equal(accepted.accepted,true);
  ms=31;
  assert.deepEqual(tx(()=>consumer.finish(context,envelope)),finished);
  assert.deepEqual(tx(()=>consumer.accept(accept,'fixture check')),accepted);
  assert.throws(()=>tx(()=>consumer.finish({...context,key:'second'},envelope)),{code:'attachment_receipt_conflict'});
});
