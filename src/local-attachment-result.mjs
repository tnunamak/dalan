import { createHash } from 'node:crypto';
import { canonicalJson } from '../packages/job-core/protocol/canonical.mjs';
import { requesterLocalContextMarker } from './requester-local-context.mjs';
const digest=v=>typeof v==='string'&&/^[a-f0-9]{64}$/.test(v);
const tree=v=>typeof v==='string'&&/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v);
const fail=code=>{throw Object.assign(new Error(code),{code});};
const dispositionKey='attachment_standing_publication_forbidden';

// Uses only durable server-owned ancestry and binding rows. Treat an unwalkable ancestry as restricted.
export function localAttachmentPublicationRestriction(db,id,{includeLocalText=true}={}) {
  const pending=[id],seen=new Set();
  const attachment=db.prepare('SELECT 1 FROM local_attachment_bindings WHERE work=?');
  const localBrief=db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND instr(json_extract(payload,'$.brief'),?)>0");
  const parents=db.prepare(`SELECT prior_id AS prior FROM job_revisions WHERE request_id=?
    UNION SELECT prior_id FROM job_follows WHERE request_id=?
    UNION SELECT target_id FROM submit_supersedes WHERE request_id=?`);
  while(pending.length) {
    const next=pending.pop();
    if(seen.has(next))continue;
    if(seen.size>=1024||typeof next!=='string')return 'attachment_lineage_unverified';
    if(attachment.get(next)||(includeLocalText&&localBrief.get(next,requesterLocalContextMarker)))return dispositionKey;
    seen.add(next);
    for(const {prior} of parents.all(next,next,next))pending.push(prior);
  }
  return null;
}
export function hasLocalAttachment(db,id) {
  return !!db.prepare('SELECT 1 FROM local_attachment_bindings WHERE work=?').get(id);
}
export function assertOrdinaryLocalAttachmentBoundary(db,id) {
  if(hasLocalAttachment(db,id)) fail('attachment_requires_verified_result_path');
}

// Owner-side consumer adapter. The caller supplies existing trusted Store and workspace adapters;
// neither an unverified worker string nor an arbitrary artifact reference is accepted as evidence.
export function makeLocalAttachmentResultConsumer({db,authority,lookupSealedOutput,readVerifiedReceipt}) {
  if([lookupSealedOutput,readVerifiedReceipt].some(f=>typeof f!=='function'))fail('attachment_result_adapters_required');
  const binding=work=>db.prepare('SELECT identity,binding FROM local_attachment_bindings WHERE work=?').get(work);
  function finish(context,envelope) {
    if(!db.isTransaction)fail('transaction_required');
    const prior=binding(context.work);
    if(!prior){if(envelope!==undefined)fail('attachment_result_without_binding');return null;}
    if(!envelope||Object.keys(envelope).sort().join(',')!=='binding_sha256,delta_artifact_id,delta_sha256,input_tree,output_tree'||
       !digest(envelope.binding_sha256)||envelope.binding_sha256!==prior.identity||
       !digest(envelope.delta_sha256)||!tree(envelope.input_tree)||!tree(envelope.output_tree)||
       envelope.input_tree!==JSON.parse(prior.binding).input_tree||
       typeof envelope.delta_artifact_id!=='string'||!/^art_[A-Za-z0-9_-]{8,128}$/.test(envelope.delta_artifact_id))fail('attachment_result_envelope_invalid');
    const art=lookupSealedOutput({work:context.work,id:envelope.delta_artifact_id});
    if(art?.work!==context.work||art?.id!==envelope.delta_artifact_id||art?.sha256!==envelope.delta_sha256||
       art?.origin_claim!==context.claim_id||art?.origin_epoch!==context.epoch||art?.sealed!==true)
      fail('attachment_output_artifact_not_bound');
    const result_sha256=createHash('sha256').update(canonicalJson(envelope)).digest('hex');
    return authority.finish({...context,input_tree:envelope.input_tree,output_tree:envelope.output_tree,result_sha256});
  }
  function accept(context,verificationId) {
    if(!db.isTransaction)fail('transaction_required');
    const prior=binding(context.work);
    if(!prior)fail('attachment_result_without_binding');
    const receipt=readVerifiedReceipt({work:context.work,id:verificationId});
    if(receipt?.work!==context.work||receipt.binding_sha256!==prior.identity||!digest(receipt.result_sha256))fail('attachment_verification_not_bound');
    return authority.accept({...context,verification_id:verificationId,result_sha256:receipt.result_sha256});
  }
  return {finish,accept};
}
