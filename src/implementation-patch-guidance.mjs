// Worker guidance and advisory evidence only; neither changes scope or admission.
import {RESERVED_PUBLISHER_NAMESPACE} from './worker-self-push.mjs';
import {validPrBase} from './publication-binding.mjs';
import {redactOutput} from './redaction.mjs';
const IMPLEMENTATION_SEALED_PATCH_GUIDANCE="For implementation assignments, a sealed patch is required. Make the safe, authorized scoped change you can verify in the bridge workspace. The bridge seals the patch itself: when you finish, it saves the exact workspace diff. Do not copy, upload, export or hash the patch; a masked or shortened preview does not change the saved bytes. If only part applies, seal that patch and list each unapplied result ID and reason in the report; dispositions never replace the patch. A sealed patch is a completed result: finish completed even when a check could not run or a choice remains, and list each check that did not run and each open choice in the report. Finish blocked only when you return no usable patch, with a reason code and detail that says what the requester must change, or state the reason in the detail if a code is unavailable. Do not fabricate changes or test evidence.";
// Every job that is not given push guidance (v3 Amendment 12): the sealed patch is the whole return and the owner publishes it.
export const IMPLEMENTATION_NO_PUSH_GUIDANCE="Return the sealed patch and do not push a branch or open a pull request: the owner publishes it.";
export const IMPLEMENTATION_PATCH_GUIDANCE=IMPLEMENTATION_SEALED_PATCH_GUIDANCE+" "+IMPLEMENTATION_NO_PUSH_GUIDANCE;
export const SPLIT_IMPLEMENTATION_BRIEF_BYTES=70*1024;

// What a job that asks for a change lets its worker do, said in plain words. The settings of a job (execution none, delivery none,
// no output_paths) read like a ban to a worker that sees only the names, so each is explained. This text grants nothing: the
// workspace still enforces scope_paths, output_paths and scope_excluded, and a check on the owner's computer still needs `host`.
const CHANGE_RIGHTS='This job asks for a change: you may change files and hand in a patch.';
const CHANGE_PLACES='You may edit files and add new ones inside scope_paths, except what scope_excluded lists. output_paths only names more new files, which may lie outside scope_paths; if it is empty or missing, you may still add new files inside scope_paths.';
const DELIVERY_NONE='If the job shows delivery none, that only means that Dalan sends no notice; your patch is still wanted.';
const COMMANDS=Object.freeze({
  none:'execution none only means that Dalan runs nothing on the owner\'s computer. On a computer of your own you may clone the repository, change files and run tests, unless the brief forbids it. An untested patch is accepted: finish completed and say what did not run.',
  worker:'execution worker means that you may clone the repository, change files and run commands and tests on your own machine; Dalan runs none on the owner\'s computer. If you cannot run them, an untested patch is still accepted: finish completed and say what did not run.',
});
// Some workers pass the job to a helper agent whose place is read-only, or repeat an old refusal without trying to write. A patch
// made through Dalan's own tools needs no place to write, so only a job that needs one goes back.
export const PLACE_TO_WORK_GUIDANCE='Do this job in your main agent, not in a helper agent that cannot write. Before you say that your place is read-only, try to write one new file there: an earlier refusal proves nothing. If that fails and the brief needs tests that only you can run, release the job at once, with the exact error in the note.';
export function changeRights(assignment,execution) {
  return [CHANGE_RIGHTS,...(assignment?.scope_paths?.length?[CHANGE_PLACES]:[]),DELIVERY_NONE,...(Object.hasOwn(COMMANDS,execution??'')?[COMMANDS[execution]]:[]),PLACE_TO_WORK_GUIDANCE].join(' ');
}

// A read-only job on a pinned repository has that revision checked out by the bridge. A worker that clones the
// repository itself can be stopped by its own sandbox and end with no verdict, so it is told the route that works.
export const REPOSITORY_READ_GUIDANCE="The bridge has checked out this job's repository at the pinned revision (the head, for a review). Read it with list_files and read_file; workspace_result shows the change against the base. Do not clone or download the repository yourself.";

export function repositoryReadJob(assignment) {
  return assignment?.execution_scope==='read-only'&&assignment.paged_read_scope!==true&&
    Array.isArray(assignment.inputs)&&assignment.inputs.some(input=>typeof input?.github_repo==='string');
}

// Jobs of one cloud computer can share a small /tmp. What earlier jobs left there takes the room that the next one needs for its tests.
export const JOB_FOLDER_GUIDANCE="Only if you use a computer of your own for this job: make one new folder for it on the file system with the most free room (see df; /tmp is often small and shared), and point TMPDIR and the package caches there. Before you finish or hand back, also after a failure, remove what you made there and no longer need. Keep any patch, log or other work not handed in yet, and never touch another job's files. If a test could not run for lack of room, report the path, its size and the free space.";
// A job without a repository, or one that is read page by page inside Dalan, needs no folder.
const mayNeedFolder=assignment=>assignment?.execution_scope==='implementation'||repositoryReadJob(assignment);

// Only for a job the bridge found eligible (src/worker-self-push.mjs): the worker setting is on, the job asked, the repository
// is on the worker's allowlist and the owner's grant covers it. The branch lies outside refs/heads/dalan/v1/, which W3 publication
// owns. The worker still returns the sealed patch, and a returned patch is published only through the owner's materialize.
// A draft should carry only the worker's patch. Use the branch named by the input (never the brief),
// or the default if none was named. In either case the name alone does not prove ancestry.
const pullRequestTarget=baseRef=>{
  const target=typeof baseRef==='string'&&validPrBase(baseRef)?`the branch ${baseRef}`:"the repository's default branch";
  return `and, only if the pinned base commit is an ancestor of the current tip of ${target} (check with git merge-base --is-ancestor), open a draft pull request against that branch. If that ancestry cannot be confirmed, open no pull request, push the branch alone and say so in the report: a pull request against a branch that lacks the base commit can contain changes outside the worker's patch.`;
};
const inputBaseRef=assignment=>{
  const pinned=(assignment?.inputs??[]).filter(input=>typeof input?.github_repo==='string');
  return pinned.length===1&&typeof pinned[0].base_ref==='string'?pinned[0].base_ref:null;
};
export function workerPushGuidance(branch,baseRef=null) {
  return IMPLEMENTATION_SEALED_PATCH_GUIDANCE+` The owner allows this worker to push for this job. Once the patch is sealed, you may use your own existing GitHub access to push a new branch named ${branch} from this job's pinned base commit ${pullRequestTarget(baseRef)} Put each branch or pull request you create at the very top of the report, one per line, as Branch: <name> or PR: <url>. You still return the sealed patch. Never push to the base or any existing branch, never use a branch under dalan/v1/, never force-push, and never merge. Do not publish private inputs. Dalan labels what you report as worker published, outside its publication checks. If GitHub access cannot be verified, return the sealed patch and the specific blocker instead. This preference grants no permission.`;
}

// `execution` is the stored mode of the job. A review has implementation scope but takes no edits, so it is told of none.
export function implementationGuidance(base,assignment,{workspaceReads=false,workerPush,execution=null,review=false}={}) {
  if(mayNeedFolder(assignment)) base+=' '+JOB_FOLDER_GUIDANCE;
  if(assignment?.execution_scope==='implementation') {
    if(!review) base+=' '+changeRights(assignment,execution);
    const branch=workerPush?.branch;
    const push=typeof branch==='string'&&branch&&!(`refs/heads/${branch}/`).startsWith(RESERVED_PUBLISHER_NAMESPACE);
    return base+' '+(push?workerPushGuidance(branch,inputBaseRef(assignment)):IMPLEMENTATION_PATCH_GUIDANCE);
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
export const PROTOCOL_NOTE_GUIDANCE='Finish not stored: the owner sent the notes above, and you had not read them. Consider them, call get so that the owner sees that you read them, and finish again. This reply used up neither your command_key nor your expected_revision. Your next finish is stored.';
export const NOTE_TURN_BACK='A finish was turned back once because the owner notes before this one had not been read. The reply carried their text.';
export const DECISION_QUESTION_TURN_BACK='Finish not stored: a choice your requester must make is a question, not a blocked ending. Save a checkpoint of your work first, then ask it with ask_question (purpose clarification; if ask_question is not in your tool list, use list_tools and call_tool_write). Asking parks this job; release the claim and pick other work. If ask_question is refused or unavailable, finish blocked again: that finish is stored.';
export function sealedPatchBlockedFinish(executionScope,outcome,reason,evidence) {
  return executionScope==='implementation'&&outcome==='blocked'&&PATCH_CAVEAT_REASONS.has(reason)&&hasSealedWorkspacePatch(evidence);
}

// The line that a result gets when changed files are not in its patch. Excluded folders are left out on purpose.
export function patchLeftOutNote(evidence) {
  const left=leftOutFiles(evidence);
  return left?`Not in the patch, left out by Dalan: ${left}.`:null;
}
// The files that a diff leaves out, each with its reason, as one line of words; null when there is none.
export function leftOutFiles(evidence,say=reason=>reason) {
  const listed=Array.isArray(evidence?.diff_omissions)?evidence.diff_omissions:[];
  const left=listed.filter(entry=>entry.reason!=='excluded');
  if(!left.length)return null;
  const shown=left.slice(0,20),more=left.length-shown.length+Math.max(0,(evidence.diff_omissions_total??listed.length)-listed.length);
  // A name with a line break or another control sign is quoted, so that it cannot read as more of the note.
  // A name is shown without a token in it, and only its start when it is very long.
  const name=file=>{
    if(typeof file!=='string') return 'more new files';
    const clean=redactOutput(file), cut=clean.length>120?`${clean.slice(0,120)}...`:clean;
    return /[\x00-\x1f\x7f]/.test(cut)?JSON.stringify(cut):cut;
  };
  return `${shown.map(entry=>`${name(entry.path)} (${say(entry.reason)})`).join(', ')}${more?` and ${more} more`:''}`;
}

export function implementationCompletionWarning(executionScope,outcome,evidence) {
  if(executionScope!=='implementation'||outcome!=='completed')return null;
  if(hasSealedWorkspacePatch(evidence))return null;
  return {code:'implementation_patch_not_proven',message:'Completed implementation has no nonempty bridge-verified workspace patch. A separate sealed upload, if present, was not classified as a patch by this check.'};
}
