const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
export function patchEvidenceMismatch(detail) {
  return Object.assign(new Error('patch_artifact_mismatch: '+detail+'; refusing this patch'),{
    code:'patch_artifact_mismatch',local_code:'patch_artifact_mismatch',
  });
}

export function patchEvidenceHttpFields(status,body) {
  return status===409&&body?.code==='patch_artifact_mismatch'?{local_code:body.code}:{};
}

export function assertNamedFinishPatch(evidence,digests) {
  const artifact=evidence?.patch_artifact;
  // An attachment set alone does not manufacture a workspace candidate.
  if(!artifact?.artifact_id||!Number.isSafeInteger(artifact.size)||artifact.size<=0)return;
  if(!Array.isArray(digests)||digests.some(value=>!digest(value)||value!==artifact.sha256))
    throw patchEvidenceMismatch('the captured patch differs from a sealed patch named at finish');
}

const EMPTY='e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'; // SHA-256 of no bytes
/** The job ended with its files as they were: Dalan sealed an empty patch, and the worker named no other one. That is no patch.
 *  Evidence that contradicts itself, such as size 0 with the hash of something else, is not that. */
export function endedUnchanged(evidence) {
  const artifact=evidence?.patch_artifact;
  return !!artifact?.artifact_id&&artifact.size===0&&artifact.sha256===EMPTY&&evidence.diff_bytes===0&&evidence.diff_sha256===EMPTY&&!evidence.named_finish_patch_digests?.length;
}

// Only bridge-produced structured fields identify a patch. Report prose may
// still help find a genuinely legacy upload, but cannot override these pins.
export function assertPatchEvidenceBinding(report) {
  const evidence=report?.workspace_evidence, artifact=evidence?.patch_artifact;
  const candidate=report?.delegated_result?.candidate;
  if(evidence?.patch_association_note?.code==='ambiguous_sealed_patches')
    throw patchEvidenceMismatch('the report does not designate one sealed patch');
  if(evidence&&Object.hasOwn(evidence,'named_finish_patch_digests'))
    assertNamedFinishPatch(evidence,evidence.named_finish_patch_digests);
  const cited=[evidence?.diff_sha256,candidate?.patch_sha256].filter(value=>value!=null);
  if(!cited.length)return;
  if(!artifact?.artifact_id||!Number.isSafeInteger(artifact.size)||artifact.size<=0||
     !digest(artifact.sha256)||cited.some(value=>!digest(value)||value!==artifact.sha256)||
     (candidate?.patch_sha256!=null&&candidate.artifact_id!=null&&candidate.artifact_id!==artifact.artifact_id))
    throw patchEvidenceMismatch('the sealed patch does not match the structured result digest and identity');
}

// The same refusal for `dalan apply`. A job that finished without changing a file is not a damaged patch, so it is said as it is.
export function assertPatchToApply(report,requestId) {
  try {assertPatchEvidenceBinding(report);}
  catch(error) {
    const evidence=report?.workspace_evidence;
    if(evidence?.diff_bytes===0&&!(evidence.patch_artifact?.size>0)&&!evidence.named_finish_patch_digests?.length)
      throw Object.assign(new Error(`${requestId} has no change to apply: the job ended without a changed file. Read what the worker says: dalan get ${requestId}`),{code:'no_patch_to_apply',cause:error});
    throw error;
  }
}
