// A missing workspace patch is an observation, not a verdict on the job.
export const PATCH_RETURN_CODE='implementation_patch_not_proven';
const FACT='No patch came with this result; other files may be attached. If no change was needed, nothing is missing.';
export const WORKER_PATCH_NOTE=FACT+' If you meant to hand in a patch, tell the requester: they can send a follow-up job.';
const OWNER_PATCH_NOTE=FACT+' If you expected a patch, send a follow-up job.';

// Old stored notices must retain their exact delivery text for reconstruction.
// Newly generated notices carry the fact; read-only views can word either vintage.
// `dalan get` hands on a report that is already worded for the sender, so that text counts as the note too.
export function implementationPatchNote(report,{stableNotice=false}={}) {
  const warning=report?.workspace_evidence?.implementation_completion_warning;
  return warning?.code===PATCH_RETURN_CODE&&(!stableNotice||[WORKER_PATCH_NOTE,OWNER_PATCH_NOTE].includes(warning.message))?OWNER_PATCH_NOTE:null;
}

// A presentation copy; never rewrite the stored evidence or the worker's report.
export function ownerPatchNoteReport(report) {
  const message=implementationPatchNote(report);
  if(!message)return report;
  const evidence=report.workspace_evidence;
  return {...report,workspace_evidence:{...evidence,implementation_completion_warning:{...evidence.implementation_completion_warning,message}}};
}
