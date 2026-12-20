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
