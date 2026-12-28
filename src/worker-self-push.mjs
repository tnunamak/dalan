// v3 Amendment 12: a worker that the owner trusts pushes its branch and opens the draft pull request itself. There is one switch, the
// one that already lets Dalan open drafts of that worker without a check: steward.json auto_draft.trusted_workers, per repository.
// This module decides only what Dalan's instructions say and how Dalan labels what comes back. It never publishes anything itself.
import {workGrantProblem} from './publication-authority.mjs';
import {isDalanBranch} from './publication-ref.mjs';
import {trustsWorker} from './delegated-frozen-requirements.mjs';

// The reserved namespace W3 publication writes to. A worker's own branch is never named here, and a reported ref here is refused.
export const RESERVED_PUBLISHER_NAMESPACE='refs/heads/dalan/v1/';

const refuse=(code,message)=>Object.assign(new Error(`${code}: ${message}`),{code});

// The branch a worker is told to use. Outside the reserved publisher namespace by construction. Each later run of the job gets its own
// name, so a push of a run that Dalan has given up can only leave a branch of its own.
export function workerPushBranch(worker,requestId,epoch=1) {
  if(typeof worker!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||typeof requestId!=='string'||!/^[-\w]{8,128}$/.test(requestId)||
    !Number.isSafeInteger(epoch)||epoch<1) return null;
  const branch=`worker/${worker}/${requestId}${epoch>1?`-run${epoch}`:''}`;
  return `refs/heads/${branch}`.startsWith(RESERVED_PUBLISHER_NAMESPACE)?null:branch;
}

// Whether this run is told to push and open the draft. Any missing fact means a sealed patch and no push.
// target: the branch that the job's draft goes to by the owner's setting, frozen at admission; null for any other job.
// setting: the owner's auto_draft setting for the repository now. authority: the job's relationship now (store.publicationAuthority).
export function workerPushDecision({worker,assignment,epoch,target,setting,authority}) {
  const repo=assignment?.inputs?.[0]?.github_repo;
  if(!target||!trustsWorker(setting,worker)||!setting.branches.includes(target)||workGrantProblem(authority,repo)!==null) return null;
  const branch=workerPushBranch(worker,assignment.request_id,epoch);
  return branch?{branch,target}:null;
}

// The worker reads its job from `assignment`, so its own pull request stands there, near the top. This is a view for the holder: the
// stored assignment, its digest and what the sender wrote do not change, and `added_by` says that these fields are not the sender's.
export const WORKFLOWS_READABLE='If the repository is public, you may read .github/workflows in it on your own machine, to see which workflows a push starts. scope_paths limits what you change, not this.';
// A hosted worker can lack a sign-in for `git push` and still write through a GitHub connector of its own.
export const PUSH_WITHOUT_SIGN_IN='If git push has no sign-in on your machine, use your own GitHub connector: tree, commit, the same new branch, then the draft pull request. Compare the files on the branch with your patch before you report. If GitHub refuses the connector too, hand in the patch and start the report with No PR: <reason>.';
export function withOwnPullRequest(assignment,pullRequest) {
  const {schema_version,request_id,...rest}=assignment;
  return {...(schema_version===undefined?{}:{schema_version}),request_id,publication:'draft',
    pull_request:{...pullRequest,added_by:'Dalan',without_sign_in:PUSH_WITHOUT_SIGN_IN,...(assignment.scope_paths?.length?{workflows:WORKFLOWS_READABLE}:{})},...rest};
}
export const ownPullRequestReminder=({branch,target})=>`Next: push this to ${branch} and open the draft pull request against ${target}, then finish with its link. ${PUSH_WITHOUT_SIGN_IN}`;

// What a worker reports it published, read from the top of its report: one line per item, `Branch: <name>` or
// `PR: <url>`. Dalan records each as worker_published: the worker's own statement, outside W3's guarantees. A ref in the
// reserved publisher namespace, or any other branch name Dalan publishes under (isDalanBranch, including the legacy
// dalan/<request id>), is refused in any letter case, so the worker must report again without it.
export const WORKER_PUBLISHED_LABEL='worker_published: the worker pushed this under its own access; it is not a W3-verified publication, is not in the publication ledger, does not count toward route qualification, and Dalan never merges it';
// Whether the finished report names a pull request. Only then does Dalan open none of its own: a worker that was told to push and could
// not hands in the patch alone, and that patch still has to become the draft.
export const openedByWorker=job=>job?.worker_published?.some(item=>item.kind==='pull_request')===true;
export const workerPullRequest=job=>job?.worker_published?.find(item=>item.kind==='pull_request'&&PR_URL.test(item.url??''))?.url??null;
// Why the worker opened none, in its own words: the line `No PR: <reason>` among the leading lines of its report. A report without the
// line is as good as one with it.
const NO_PR=/^No PR: *(\S.*)$/i;
export function workerNoPullRequestReason(result) {
  for(const line of typeof result==='string'?result.split(/\r?\n/,10):[]) {
    const reason=NO_PR.exec(line)?.[1].trim();
    if(reason) return reason.length>300?`${reason.slice(0,300)}...`:reason;
    if(!/^(Branch|PR): \S/.test(line)) return null;
  }
  return null;
}
// Whether the run that finished the job was told to open its draft. A run after it that was not told leaves the earlier branch on record.
export function toldToOpen(job) {
  const branch=job?.worker_push?.branch, claim=job?.claim;
  return !!branch&&(!claim?.worker||branch===workerPushBranch(claim.worker,job.request_id,claim.epoch));
}
export const PR_URL=/^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*\/pull\/[1-9]\d{0,9}$/;
// repo is the repository of this job. A pull request elsewhere is not recorded for this job. Another branch name than the one that the
// worker was told is recorded as it is: the change is the worker's either way, and refusing the report over a name would lose the result.
export function parseWorkerPublished(result,repo=null) {
  if(typeof result!=='string') return [];
  const out=[];
  for(const line of result.split(/\r?\n/)) {
    if(NO_PR.test(line)) continue; // says why there is no pull request; workerNoPullRequestReason reads it
    const match=/^(Branch|PR): (\S.*)$/.exec(line);
    if(!match) break; // only the leading lines are a report of published work
    const value=match[2].trim();
    if(out.length>=8) throw refuse('worker_published_invalid','report at most 8 published items');
    if(match[1]==='PR') {
      if(!PR_URL.test(value)) break; // not a report line: the report ends here
      if(typeof repo!=='string'||value.slice('https://github.com/'.length).split('/pull/')[0].toLowerCase()!==repo.toLowerCase()) break;
      out.push({kind:'pull_request',ref:null,url:value});
    } else {
      if(value.length>300||/[\s\u0000-\u001f\u007f]/.test(value)) break; // not one branch name: the report ends here
      const full=(value.startsWith('refs/')?value:`refs/heads/${value}`).toLowerCase();
      if(`${full}/`.startsWith(RESERVED_PUBLISHER_NAMESPACE)||(full.startsWith('refs/heads/')&&isDalanBranch(full.slice('refs/heads/'.length))))
        throw refuse('worker_published_reserved_ref','a worker may not report a branch Dalan publishes under (refs/heads/dalan/v1/ or a legacy dalan/<request id>, in any letter case); report the branch it actually used');
      out.push({kind:'branch',ref:value,url:null});
    }
  }
  return out;
}
