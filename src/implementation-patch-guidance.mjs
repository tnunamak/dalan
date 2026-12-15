// Worker guidance and advisory evidence only; neither changes scope or admission.
import {publishEntry,workGrantProblem} from './publication-authority.mjs';
export const IMPLEMENTATION_PATCH_GUIDANCE="For implementation assignments, a sealed patch is required. Make the safe, authorized scoped change you can verify in the bridge workspace. The bridge seals the patch itself: when you finish, it saves the exact workspace diff. Do not copy, upload, export or hash the patch; a masked or shortened preview does not change the saved bytes. If only part applies, seal that patch and list each unapplied result ID and reason in the report; dispositions never replace the patch. A sealed patch is a completed result: finish completed even when a check could not run or a choice remains, and list each check that did not run and each open choice in the report. Finish blocked only when you return no usable patch, with a reason code and detail that says what the requester must change, or state the reason in the detail if a code is unavailable. Do not fabricate changes or test evidence.";
export const SPLIT_IMPLEMENTATION_BRIEF_BYTES=70*1024;

// A read-only job on a pinned repository has that revision checked out by the bridge. A worker that clones the
// repository itself can be stopped by its own sandbox and end with no verdict, so it is told the route that works.
export const REPOSITORY_READ_GUIDANCE="The bridge has checked out this job's repository at the pinned revision (the head, for a review). Read it with list_files and read_file; workspace_result shows the change against the base. Do not clone or download the repository yourself.";

export function repositoryReadJob(assignment) {
  return assignment?.execution_scope==='read-only'&&assignment.paged_read_scope!==true&&
    Array.isArray(assignment.inputs)&&assignment.inputs.some(input=>typeof input?.github_repo==='string');
}

export const IMPLEMENTATION_DRAFT_PR_GUIDANCE=IMPLEMENTATION_PATCH_GUIDANCE+" Once the patch is sealed, recheck this work's publication authority before each external write. Only if it still covers the exact repository and your client independently permits publication, use your own GitHub access to create a new branch named dalan/<request_id> from this job's pinned base commit and open a draft pull request against the base branch the brief names, or the repository's default branch if it names none. Put its verified URL on the first line of the report as PR: <url>. Never push to the base or any existing branch, force-push, or merge. Do not publish private inputs. If scope, authority, or GitHub access cannot be verified, return the sealed patch and the specific blocker instead. This preference grants no permission.";

function isDraftPrEligible(assignment,authority) {
  if(authority?.publish_restriction!==undefined||!Array.isArray(assignment.inputs)) return false;
  const repositories=assignment.inputs.filter(input=>input?.github_repo!==undefined).map(input=>input.github_repo);
  if(!repositories.length||repositories.some(repo=>typeof repo!=='string'||!publishEntry.test('repo:'+repo))) return false;
  const repos=new Set(repositories.map(repo=>repo.toLowerCase()));
  return repos.size===1&&workGrantProblem(authority,repositories[0])===null;
}

export function implementationGuidance(base,assignment,{workspaceReads=false,publish,publicationAuthority}={}) {
  if(assignment?.execution_scope==='implementation') {
    const draft=publish==='draft_pr'&&isDraftPrEligible(assignment,publicationAuthority);
    return base+' '+(draft?IMPLEMENTATION_DRAFT_PR_GUIDANCE:IMPLEMENTATION_PATCH_GUIDANCE);
  }
  return workspaceReads&&repositoryReadJob(assignment)?base+' '+REPOSITORY_READ_GUIDANCE:base;
}

export function implementationSubmissionWarnings(assignment) {
  const withheld=assignment?.execution_scope==='implementation'?assignment.scope_excluded?.length??0:0;
  return [
    ...(assignment?.execution_scope==='implementation'&&typeof assignment.brief==='string'&&
      Buffer.byteLength(assignment.brief,'utf8')>=SPLIT_IMPLEMENTATION_BRIEF_BYTES
      ? [{code:'implementation_brief_large',message:'Split this implementation brief by result ID so each patch has a clear, independently verifiable scope.'}]:[]),
    ...(withheld>0?[{code:'inputs_withheld',message:`${withheld} path(s) will be withheld from the worker's checkout as sensitive. The worker's checks will report not run (inputs_withheld), not passed or failed; the owner's check or CI checks the sealed result.`}]:[]),
  ];
}

// True when finish evidence holds a nonempty patch that the bridge itself captured from the workspace.
export function hasSealedWorkspacePatch(evidence) {
  const patch=evidence?.patch_artifact;
  return patch?.kind==='patch'&&Number.isSafeInteger(patch.size)&&patch.size>0&&
    patch.size===evidence.diff_bytes&&patch.sha256===evidence.diff_sha256&&/^[a-f0-9]{64}$/.test(patch.sha256);
}

// A blocked finish that names one of these reasons describes a gap around a delivered patch, not a missing patch.
const PATCH_CAVEAT_REASONS=new Set(['needs_decision','tests_not_runnable','other']);
export const SEALED_PATCH_TURN_BACK='Finish not stored: this job has a sealed patch (the bridge saved your workspace diff), so its result is completed. Call finish again with outcome completed and the same claim_id. In the result, list each check that did not run and each choice the owner must make; they stay with the patch. If the patch must not be used at all, finish blocked again with your reason; that finish is stored.';
export const DECISION_QUESTION_TURN_BACK='Finish not stored: a choice your requester must make is a question, not a blocked ending. Save a checkpoint of your work first, then ask it with ask_question (purpose clarification; if ask_question is not in your tool list, use list_tools and call_tool_write). Asking parks this job; release the claim and pick other work. If ask_question is refused or unavailable, finish blocked again: that finish is stored.';
export function sealedPatchBlockedFinish(executionScope,outcome,reason,evidence) {
  return executionScope==='implementation'&&outcome==='blocked'&&PATCH_CAVEAT_REASONS.has(reason)&&hasSealedWorkspacePatch(evidence);
}

export function implementationCompletionWarning(executionScope,outcome,evidence) {
  if(executionScope!=='implementation'||outcome!=='completed')return null;
  if(hasSealedWorkspacePatch(evidence))return null;
  return {code:'implementation_patch_not_proven',message:'Completed implementation has no nonempty bridge-verified workspace patch. A separate sealed upload, if present, was not classified as a patch by this check.'};
}
