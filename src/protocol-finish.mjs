import {openSync,closeSync,fstatSync,readSync,constants} from 'node:fs';
import {createHash} from 'node:crypto';
import {validateWorkerFailureType} from './failure-type.mjs';
import {checkBlockedReportReason} from './finish-result.mjs';
import {createResultBindings} from './result-binding.mjs';
import {canonicalFinishAttachments,finishReplayIdentity,readPrivateFinishReplay} from './delegated-results-store.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
function canonical(value) {
  if(value===null||typeof value==='string'||typeof value==='boolean')return value;
  if(typeof value==='number'&&Number.isFinite(value))return value;
  if(Array.isArray(value))return value.map(canonical);
  if(value&&Object.getPrototypeOf(value)===Object.prototype)
    return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
  fail('invalid_command');
}
const json=value=>JSON.stringify(canonical(value));
const nat=n=>Number.isSafeInteger(n)&&n>=0;
// R-019: the artifact ids a worker selected for the accepted result, read from the immutable binding identity (artifact
// row ids) and mapped back to the ids the worker submitted. null when the original set cannot be established.
function boundAttachmentSet(db,job,identity) {
  let artifacts;
  try {artifacts=JSON.parse(identity)?.artifacts;} catch {return null;}
  if(!Array.isArray(artifacts))return null;
  const selected=[];
  for(const ref of artifacts) {
    const row=typeof ref?.id==='string'&&ref.id
      ? db.prepare('SELECT COALESCE(client_artifact_id,id) selected FROM artifacts WHERE request_id=? AND id=?').get(job,ref.id)
      : null;
    if(!row||typeof row.selected!=='string'||!row.selected)return null;
    selected.push(row.selected);
  }
  return canonicalFinishAttachments(selected);
}
function nativeArtifact(store,job,claimId,epoch,selectedId) {
  const row=store.db.prepare("SELECT * FROM artifacts WHERE request_id=? AND COALESCE(client_artifact_id,id)=? AND kind='upload' AND claim_id=? AND sealed=1").get(job,selectedId,claimId);
  if(!row||row.origin_claim_id!==claimId||row.origin_epoch!==epoch||!nat(row.size)||row.size>8*1024*1024||!row.origin_claim_id||
    !nat(row.origin_epoch)||row.origin_epoch<1||!/^[a-f0-9]{64}$/.test(row.sha256??''))fail('invalid_sealed_artifact');
  const fd=openSync(row.path,constants.O_RDONLY|constants.O_NOFOLLOW);
  try {
    const stat=fstatSync(fd);
    if(!stat.isFile()||stat.size!==row.size)fail('artifact_integrity_failure');
    const bytes=Buffer.alloc(row.size);
    let offset=0;
    while(offset<bytes.length){const count=readSync(fd,bytes,offset,bytes.length-offset,offset);if(!count)fail('artifact_integrity_failure');offset+=count;}
    if(fstatSync(fd).size!==row.size||createHash('sha256').update(bytes).digest('hex')!==row.sha256)
      fail('artifact_integrity_failure');
  } finally {closeSync(fd);}
  return {id:row.id,origin_claim:row.origin_claim_id,origin_epoch:row.origin_epoch,sha256:row.sha256,size:row.size};
}
export class ProtocolFinishTurnBack extends Error {
  constructor(reply){super('protocol_finish_deferred');this.reply=reply;}
}

export function finishProtocol(store,id,claimId,outcome,summary,result,subject,evidence,worker,ctx,captureEvidence=null,connectionId=null,failureType=undefined) {
  const label=validateWorkerFailureType(failureType,outcome);
  // Parent never routes cancelled native finishes back here. Native finish owns
  // its late-evidence transaction and throws only after that audit commits.
  if(store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status==='cancelled')
    return store.finish(id,claimId,outcome,summary,result,subject,evidence,worker,null,null,connectionId,[],failureType);
  const rollback=[];
  try {return store.transaction(()=>{
    const claim=store.assertFinishClaim(id,claimId,subject,worker,{finishing:true});
    // Commit-time authority gates both a fresh finish and a stored receipt replay.
    store.assertMutationConnection(id,claim,connectionId);
    if(!store.isProtocolJob(id))fail('protocol_required');
    if(!ctx||typeof ctx.key!=='string'||!ctx.key||ctx.key.length>512||!nat(ctx.revision)||
      ctx.epoch!==undefined&&(!nat(ctx.epoch)||ctx.epoch!==claim.epoch))fail('stale_authority');
    const ids=ctx.args?.artifact_ids;
    if(!Array.isArray(ids)||ids.some(x=>typeof x!=='string'||!x)||new Set(ids).size!==ids.length)
      fail('invalid_artifact_ids');
    // Snapshot evidence is server-derived and may be absent on receipt replay.
    // The client key is advisory (v3:679,702): replay identity is the finish
    // payload alone, so a regenerated summary, a reordered artifact set, or a
    // fresh key after a lost response still recovers the stored receipt.
    const args={outcome,summary,result,artifact_ids:ids,...(failureType===undefined?{}:{failure_type:failureType})};
    const report=store.db.prepare('SELECT receipt_id,claim_id,worker,outcome,summary,result,failure_type FROM reports WHERE request_id=?').get(id);
    if(report) {
      const binding=store.db.prepare('SELECT identity,receipt FROM immutable_result_bindings WHERE job=?').get(id);
      if(!binding||report.claim_id!==claimId||report.worker!==worker||
        JSON.parse(binding.receipt).receipt_id!==report.receipt_id)
        fail('retained_receipt_required');
      const attachmentSet=canonicalFinishAttachments(ids);
      const replay=readPrivateFinishReplay(store.db,id,report.receipt_id);
      // R-021: a replay record that exists but cannot be read (another version, no attachment set) is not evidence of a
      // different finish. The stored receipt cannot be recovered from it, so say that instead of already_accepted.
      if(replay!==undefined&&(replay?.version!==1||typeof replay.attachment_set!=='string'))
        fail('retained_receipt_required');
      // R-019 (v3:679): a legacy report kept no submitted attachment set. Derive the original one from the artifacts
      // bound to the accepted result, never from this call's artifact_ids; refuse the replay when it cannot be derived.
      const stored=replay===undefined
        ? finishReplayIdentity({outcome:report.outcome,summary:report.summary,result:report.result,
          attachmentSet:boundAttachmentSet(store.db,id,binding.identity)})
        : finishReplayIdentity({outcome:replay.outcome??report.outcome,summary:report.summary,result:report.result,attachmentSet:replay.attachment_set});
      if(stored===null)fail('retained_receipt_required');
      // A legacy report kept no submitted outcome; compare its effective one.
      const effective=replay===undefined?store.finishPatchOutcome(id,claimId,outcome,summary):{outcome,summary};
      const submitted=finishReplayIdentity({...effective,result,attachmentSet});
      if(submitted===null||stored!==submitted||report.failure_type!==label)
        throw Object.assign(new Error(JSON.stringify({error:'already_accepted',
          message:'This request already has a different accepted outcome, result, failure type or attachment set, which is kept. Do not call finish again with other text; call list_pending for your next job.',
          request_id:id,receipt_id:report.receipt_id,
          receipt_hash:createHash('sha256').update(binding.receipt).digest('hex')})),{code:'already_accepted'});
      // R-020: read only this job's finish command receipt for this report, selected in SQL, and parse that one row.
      // Rows of other operations, or rows that are not JSON, are never parsed or matched.
      const savedRow=store.db.prepare(`SELECT result FROM claim_command_receipts WHERE job=?
        AND CASE WHEN json_valid(identity) THEN json_extract(identity,'$.operation') END='finish'
        AND CASE WHEN json_valid(result) THEN json_extract(result,'$.value.receipt_id') END=?
        ORDER BY command_key LIMIT 1`).get(id,report.receipt_id);
      const saved=savedRow?JSON.parse(savedRow.result):null;
      if(!saved||saved.value?.receipt_id!==report.receipt_id)fail('retained_receipt_required');
      return {...saved.value,revision:saved.revision};
    }
    // No accepted report: a key already spent on another command still conflicts.
    const command={job:id,subject,worker,claim:claimId,epoch:claim.epoch,key:ctx.key,
      expectedRevision:ctx.revision,operation:'finish',args};
    const prior=store.db.prepare('SELECT identity FROM claim_command_receipts WHERE job=? AND command_key=?').get(id,ctx.key);
    if(prior&&prior.identity!==json(command))fail('command_conflict');
    if(prior)fail('retained_receipt_required');
    let parsed;try{parsed=JSON.parse(result);}catch{fail('invalid_result_json');}
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed)||
      typeof parsed.source!=='string'||typeof parsed.policy!=='string')fail('binding_mismatch');
    const receipt=store.protocolMutationInTransaction(id,claimId,subject,worker,
      {...ctx,operation:'finish',args},()=>{
        const refs=ids.map(selected=>nativeArtifact(store,id,claimId,claim.epoch,selected));
        const byId=new Map(refs.map(ref=>[ref.id,ref]));
        if(byId.size!==refs.length)fail('duplicate_artifact_reference');
        const bindings=createResultBindings({db:store.db,
          authorize:c=>{
            const current=store.assertFinishClaim(id,claimId,subject,worker,{finishing:true});
            return c.job===id&&c.subject===subject&&c.worker===worker&&c.claim===claimId&&c.epoch===current.epoch;
          },
          readIntent:job=>store.getProtocol(job),
          readArtifact:({job,id:artifactId})=>{
            const ref=byId.get(artifactId);
            return ref&&job===id?{...ref,job,sealed:true}:null;
          },
          readTerminal:job=>{
            const row=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(job);
            return row?{status:row.status,late:false,compute_stopped:false}:null;
          }});
        const effective=store.finishPatchOutcome(id,claimId,outcome,summary);
        const bound=bindings.bind({job:id,subject,worker,claim:claimId,epoch:claim.epoch,
          source:parsed.source,policy:parsed.policy,...effective,result,artifacts:refs},()=>{
            // A newly committed report cannot already have an owner decision.
            store.assertQuestionsResolved(id,claimId,outcome);
            checkBlockedReportReason(effective.outcome,effective.summary);
            const captured=captureEvidence?captureEvidence(cleanup=>rollback.push(cleanup)):evidence;
            const native={...store.finishOnce(id,claimId,outcome,summary,result,subject,captured,worker,null,connectionId,ids,failureType),acceptance:'unreviewed'};
            // A turn-back cannot commit any part of the transactional late revive.
            if(native.deferred&&native.terminal===false)throw new ProtocolFinishTurnBack(native);
            store.protocolEventInTransaction(id,'finished',{receipt_id:native.receipt_id,outcome:effective.outcome},claim.epoch);
            return native;
          });
        return bound;
      },connectionId);
    return {...receipt.value,revision:receipt.revision};
  });} catch(error) {for(const cleanup of rollback)cleanup();throw error;}
}
