// Worker guidance and advisory evidence only; neither changes scope or admission.
export const IMPLEMENTATION_PATCH_GUIDANCE="For implementation assignments, a sealed patch is required. Make the safe, authorized scoped change you can verify. If only part applies, seal that patch and list each unapplied result ID and reason in the report; dispositions never replace the patch. If no safe, authorized patch is possible, finish blocked with a reason code and detail, or state the reason in the detail if a code is unavailable. Do not fabricate changes or test evidence.";
export const SPLIT_IMPLEMENTATION_BRIEF_BYTES=70*1024;

export function implementationGuidance(base,assignment) {
  return assignment?.execution_scope==='implementation'?base+' '+IMPLEMENTATION_PATCH_GUIDANCE:base;
}

export function implementationSubmissionWarnings(assignment) {
  return assignment?.execution_scope==='implementation'&&typeof assignment.brief==='string'&&
    Buffer.byteLength(assignment.brief,'utf8')>=SPLIT_IMPLEMENTATION_BRIEF_BYTES
    ? [{code:'implementation_brief_large',message:'Split this implementation brief by result ID so each patch has a clear, independently verifiable scope.'}]:[];
}

export function implementationCompletionWarning(executionScope,outcome,evidence) {
  if(executionScope!=='implementation'||outcome!=='completed')return null;
  const patch=evidence?.patch_artifact;
  if(patch?.kind==='patch'&&Number.isSafeInteger(patch.size)&&patch.size>0&&
    patch.size===evidence.diff_bytes&&patch.sha256===evidence.diff_sha256&&/^[a-f0-9]{64}$/.test(patch.sha256))return null;
  return {code:'implementation_patch_not_proven',message:'Completed implementation has no nonempty bridge-verified workspace patch. A separate sealed upload, if present, was not classified as a patch by this check.'};
}
