// Worker guidance and advisory evidence only; neither changes scope or admission.
import {RESERVED_PUBLISHER_NAMESPACE,WORKFLOWS_READABLE} from './worker-self-push.mjs';
import {validPrBase} from './publication-binding.mjs';
import {redactOutput} from './redaction.mjs';
import {PATCH_RETURN_CODE,WORKER_PATCH_NOTE} from './implementation-completion-words.mjs';
const IMPLEMENTATION_SEALED_PATCH_GUIDANCE="For implementation assignments, a sealed patch is required. Make the safe, authorized scoped change you can verify in the bridge workspace. The bridge seals the patch itself: when you finish, it saves the exact workspace diff. Do not copy, upload, export or hash that sealed patch; a masked or shortened preview does not change the saved bytes. If only part applies, seal that patch and list each unapplied result ID and reason in the report; dispositions never replace the patch. \"completed\" means everything the brief asked for is done. If only a part is done, go on; if you cannot go on, finish blocked, with the patch and a list of what is left. A check that could not run or a choice that remains does not make a whole change partial: finish completed then, and list each check that did not run and each open choice in the report. A blocked finish also carries a reason code and detail that says what the requester must change, or the reason in the detail if a code is unavailable. Do not fabricate changes or test evidence.";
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
// A worker that builds in a clone of its own has to bring the change back, and each used to find its own way.
const OWN_COPY='To hand in a change made there, give apply_patch one unified diff against the pinned base commit, with new files in it, and look at it with workspace_result. apply_patch is for the change, artifact_chunk for any other file, finish for the report.';
const COMMANDS=Object.freeze({
  none:'execution none only means that Dalan runs nothing on the owner\'s computer. On a computer of your own you may clone the repository, change files and run tests, unless the brief forbids it. '+OWN_COPY+' An untested patch is accepted: finish completed and say what did not run.',
  host:'execution host means that the owner\'s computer can test your change: call run_check with a check that this job lists. A check that waited too long or was busy, here or in another job, does not show that it cannot run: call it again. If no check can run, here or on your own computer, an untested patch is still accepted: finish completed and say what did not run.',
  worker:'execution worker means that you may clone the repository, change files and run commands and tests on your own machine; Dalan runs none on the owner\'s computer. '+OWN_COPY+' If you cannot run them, an untested patch is still accepted: finish completed and say what did not run.',
});
// Some workers pass the job to a helper agent whose place is read-only, or repeat an old refusal without trying to write. A patch
// made through Dalan's own tools needs no place to write, so only a job that needs one goes back.
export const PLACE_TO_WORK_GUIDANCE='Do this job in your main agent, not in a helper agent that cannot write. Before you say that your place is read-only, try once to write one new file there: that it was read-only in an earlier job does not show that it is now. This is about the folder only; a step that a safety check refused stays refused. If that fails and the brief needs tests that only you can run, release the job at once, with the exact error in the note.';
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
export const JOB_FOLDER_GUIDANCE="Only if you use a computer of your own: make one folder, using work_folder when given, on the file system with most free room (see df; /tmp is often small). Point TMPDIR and package caches there. After the result is stored, remove only your folder if all its work was handed in. On checkpoint or release keep what the next run needs. Never touch another job's files. If a test could not run for lack of room, report the path, size and free space.";
// pnpm keeps its locks in XDG_RUNTIME_DIR, whatever its store and cache folders are. In a cloud workspace that place can be read-only.
export const PNPM_LOCK_GUIDANCE='Before pnpm there, run: export XDG_RUNTIME_DIR="$(mktemp -d)". pnpm keeps its locks in that folder and stops when it is read-only.';
// A job without a repository, or one that is read page by page inside Dalan, needs no folder.
const mayNeedFolder=assignment=>assignment?.execution_scope==='implementation'||repositoryReadJob(assignment);

// Only for a run that src/worker-self-push.mjs lets push: the owner trusts this worker in this repository. The text is an instruction,
// and nothing in it takes the instruction back. The patch still comes back: if the worker opens no pull request, Dalan opens the draft
// from it. The target is the owner's branch for these drafts, never one that the brief names, and its name alone proves no ancestry.
export function workerPushGuidance({branch,target},assignment) {
  return `The owner wants you to push this change and to open its pull request yourself, and has approved both steps for this job. Once the patch is sealed, push it with your own GitHub access to a new branch named ${branch}, made from this job's pinned base commit. Then open a draft pull request against the branch ${target}. If the pinned base commit is not an ancestor of the current tip of ${target} (check with git merge-base --is-ancestor), push the branch, open no pull request and say so in the report. In the pull request, say what changes and why in your own words, and copy nothing else from this job into it.${assignment?.scope_paths?.length?` ${WORKFLOWS_READABLE}`:''} Put each branch or pull request you create at the very top of the report, one per line, as Branch: <name> or PR: <url>. If you open no pull request, put No PR: <reason> there instead, and name no account and no folder of your computer in it. Keep a change to a file under .github or to an action.yml out of GitHub: hand it in as the patch alone. Never push to ${target} or any other existing branch, never use a branch under dalan/v1/, never force-push, and never merge. If GitHub does not let you push or open the pull request, finish completed all the same and give the exact error in the report: Dalan then opens the draft from your patch.`;
}

// `execution` is the stored mode of the job. A review has implementation scope but takes no edits, so it is told of none.
export function implementationGuidance(base,assignment,{workspaceReads=false,workerPush,execution=null,review=false,claimed=true}={}) {
  if(mayNeedFolder(assignment)) base+=` ${JOB_FOLDER_GUIDANCE} ${PNPM_LOCK_GUIDANCE}`;
  if(assignment?.execution_scope==='implementation') {
    if(!review)base+=' If you use your own computer, put one measured line in your first progress note and at the end of your report: Free disk: N GB (or MB).';
    if(!review) base+=' '+changeRights(assignment,execution);
    const push=validPrBase(workerPush?.branch)&&validPrBase(workerPush.target)&&!(`refs/heads/${workerPush.branch}/`).startsWith(RESERVED_PUBLISHER_NAMESPACE);
    // What to do with GitHub comes first, where it is read. Before a claim nobody can say yet who opens the pull request.
    if(push) return `${workerPushGuidance(workerPush,assignment)} ${base} ${IMPLEMENTATION_SEALED_PATCH_GUIDANCE}`;
    return `${base} ${claimed?IMPLEMENTATION_PATCH_GUIDANCE:IMPLEMENTATION_SEALED_PATCH_GUIDANCE}`;
  }
  return workspaceReads&&repositoryReadJob(assignment)?base+' '+REPOSITORY_READ_GUIDANCE:base;
}

export function implementationSubmissionWarnings(assignment) {
  const excluded=assignment?.execution_scope==='implementation'?assignment.scope_excluded??[]:[];
  const withheld=excluded.length,links=excluded.filter(({reason})=>reason?.startsWith('symlink')).length;
  const why=links===0?'as sensitive':links===withheld?'because Dalan never follows links':`as sensitive or, for ${links}, because Dalan never follows links`;
  return [
    ...(assignment?.execution_scope==='implementation'&&typeof assignment.brief==='string'&&
      Buffer.byteLength(assignment.brief,'utf8')>=SPLIT_IMPLEMENTATION_BRIEF_BYTES
      ? [{code:'implementation_brief_large',message:'Split this implementation brief by result ID so each patch has a clear, independently verifiable scope.'}]:[]),
    ...(withheld>0?[{code:'inputs_withheld',message:`${withheld} path(s) will be withheld from the worker's checkout ${why}. Checks that run report the exit code and how many files were held back. Even exit 0 needs confirmation by the owner or CI on the sealed result.${links?' A normal file in place of a link lets the check include it.':''}`}]:[]),
  ];
}

// True when finish evidence holds a nonempty patch that the bridge itself captured from the workspace.
export function hasSealedWorkspacePatch(evidence) {
  const patch=evidence?.patch_artifact;
  return patch?.kind==='patch'&&Number.isSafeInteger(patch.size)&&patch.size>0&&
    patch.size===evidence.diff_bytes&&patch.sha256===evidence.diff_sha256&&/^[a-f0-9]{64}$/.test(patch.sha256);
}

// A blocked finish that names one of these reasons often describes a gap around a whole patch, so the worker is asked once.
const PATCH_CAVEAT_REASONS=new Set(['needs_decision','tests_not_runnable','other']);
export const SEALED_PATCH_TURN_BACK='Finish not stored: this job has a sealed patch (the bridge saved your workspace diff), so a check that did not run or an open choice does not block it. If the patch does everything the brief asked for, call finish again with outcome completed and the same claim_id. In the result, list each check that did not run and each choice the owner must make; they stay with the patch. If it does only a part, go on with the rest. If you cannot, or if the patch must not be used at all, finish blocked again with your reason and a list of what is left; that finish is stored.';
export const PROTOCOL_NOTE_GUIDANCE='Finish not stored: the owner sent the notes above, and you had not read them. Consider them, call get so that the owner sees that you read them, and finish again. This reply used up neither your command_key nor your expected_revision. Your next finish is stored.';
export const NOTE_TURN_BACK='A finish was turned back once because the owner notes before this one had not been read. The reply carried their text.';
export const workFolder=(id,scope)=>scope==='implementation'&&typeof id==='string'&&/^[-\w]{8,128}$/.test(id)?`dalan-${id}`:null;
export function workFolderCleanup(id,scope) {
  const folder=workFolder(id,scope);
  return folder?{cleanup_guidance:`Your result is stored. Delete the folder ${folder} that you made for this job, and only that one. Keep it if it holds work that you did not hand in.`}:{};
}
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
  return {code:PATCH_RETURN_CODE,message:WORKER_PATCH_NOTE};
}
