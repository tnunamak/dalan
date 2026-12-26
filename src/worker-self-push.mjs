// v3 Amendment 12: a worker may be told it can push a branch and open a draft pull request under its own access,
// only when four things hold: the owner's per-worker setting "worker push" is on (default off), this job asked for it,
// the repository is on that worker's allowlist, and, for a requester who is not the owner, the owner's relationship
// grant covers it. Dalan cannot confine what a worker does with credentials it holds; this module decides only what
// Dalan's instructions say and how Dalan labels what comes back. It never publishes anything itself.
import {workGrantProblem} from './publication-authority.mjs';
import {isDalanBranch} from './publication-ref.mjs';

// The reserved namespace W3 publication writes to. A worker's own branch is never named here, and a reported ref here is refused.
export const RESERVED_PUBLISHER_NAMESPACE='refs/heads/dalan/v1/';

const refuse=(code,message)=>Object.assign(new Error(`${code}: ${message}`),{code});
export const WORKER_SELF_PUSH_CODES=Object.freeze(['worker_push_invalid','worker_push_not_requester','worker_push_not_owner','worker_push_changed','worker_push_misplaced','worker_push_route_unsupported','worker_published_reserved_ref','worker_published_invalid']);

// The wire value: absent, or a boolean. Anything else is refused before the job is stored.
export function parseWorkerPushAsk(value) {
  if(value===undefined) return undefined;
  if(typeof value!=='boolean') throw refuse('worker_push_invalid','worker_push must be true or false');
  return value;
}

// Who is asking: the owner sets it on an owner job, proven by the operator key or by this home's owner proof (a signed entry
// header from the CLI or MCP stdio, or an owner token derived from the home secret). Any other submitter is the requester.
export const workerPushAsker=(operatorPresented,homeOwnerPresented=false)=>operatorPresented||homeOwnerPresented?'owner':'requester';

// Submit-time refusal, before any guidance exists. stored is the ask already recorded for this request (null for a new one).
// Only the job's own asker may name the field: a different asker, or a changed value, on an existing job is refused.
export function checkWorkerPushAsk({wanted,asker,stored,assignment,routed=false,existing=false}) {
  if(assignment&&typeof assignment==='object'&&Object.hasOwn(assignment,'worker_push'))
    throw refuse('worker_push_misplaced','worker_push is a field of the submit request, not of the assignment text');
  if(wanted===undefined) return null;
  if(routed) throw refuse('worker_push_route_unsupported','a routed policy job has no requester of its own, so it cannot ask for worker push');
  if(stored&&stored.asked_by!==asker)
    throw refuse(stored.asked_by==='owner'?'worker_push_not_owner':'worker_push_not_requester',
      stored.asked_by==='owner'?'only the owner can set worker_push on an owner job':'only the requester can set worker_push on its own job');
  // A retry of an existing job cannot add, drop or flip the ask.
  if(existing&&(wanted===true)!==Boolean(stored)) throw refuse('worker_push_changed','worker_push cannot be changed after the job was submitted');
  return wanted===true?{asked_by:asker}:null;
}

// Previewing a changed preference is advisory, not a valid retry or proof of
// push permission. Keep the role and request-shape checks on the hypothetical
// ask. The caller must still verify the saved job identity and owner receipt.
export function previewWorkerPushAsk(options) {
  const {wanted,stored,existing}=options;
  checkWorkerPushAsk({...options,existing:false});
  if(!existing||wanted===undefined||wanted===Boolean(stored))return null;
  return {requested:wanted,saved:Boolean(stored),new_request_required:true};
}

// The branch a worker is told to use. Outside the reserved publisher namespace by construction.
export function workerPushBranch(worker,requestId) {
  if(typeof worker!=='string'||!/^[a-z][a-z0-9_-]{0,31}$/.test(worker)||typeof requestId!=='string'||!/^[-\w]{8,128}$/.test(requestId)) return null;
  const branch=`worker/${worker}/${requestId}`;
  return `refs/heads/${branch}`.startsWith(RESERVED_PUBLISHER_NAMESPACE)?null:branch;
}

// Whether this job gets push guidance. Fails closed: any missing fact means a sealed patch and no push.
// setting: the worker record's worker_push; ask: the job's recorded ask; allowed: repo is on this worker's allowlist;
// authority: the job's relationship with its worker-push grant (store.workerPushAuthority).
export function workerPushDecision({worker,assignment,setting,ask,allowed,authority}) {
  if(assignment?.execution_scope!=='implementation'||setting!==true||!ask) return null;
  const repos=Array.isArray(assignment.inputs)?assignment.inputs.filter(input=>input?.github_repo!==undefined).map(input=>input.github_repo):[];
  if(repos.length!==1||typeof repos[0]!=='string'||new Set(repos.map(r=>r.toLowerCase())).size!==1||allowed!==true) return null;
  if(authority?.publish_restriction!==undefined) return null;
  // The owner asking for their own job needs no grant. Anyone else needs the relationship's worker-push grant to cover the
  // repository. The W3 publish grant is a different authority (owner-mediated publication) and does not count here.
  if(ask.asked_by!=='owner'&&workGrantProblem({...authority,publish_grant:authority?.worker_push_grant??null},repos[0])!==null) return null;
  const branch=workerPushBranch(worker,assignment.request_id);
  return branch?{branch,repo:repos[0]}:null;
}

// What a worker reports it published, read from the top of its report: one line per item, `Branch: <name>` or
// `PR: <url>`. Dalan records each as worker_published: the worker's own statement, outside W3's guarantees. A ref in the
// reserved publisher namespace, or any other branch name Dalan publishes under (isDalanBranch, including the legacy
// dalan/<request id>), is refused in any letter case, so the worker must report again without it.
export const WORKER_PUBLISHED_LABEL='worker_published: the worker pushed this under its own access; it is not a W3-verified publication, is not in the publication ledger, does not count toward route qualification, and Dalan never merges it';
// Whether the finished report names a pull request. Only then may Dalan open none of its own: a worker that was asked to push and may not
// on its side hands in the patch alone, and that patch still has to become the draft.
export const openedByWorker=job=>job?.worker_published?.some(item=>item.kind==='pull_request')===true;
const PR_URL=/^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*\/pull\/[1-9]\d{0,9}$/;
// allowed is the ref this job was told to use ({repo,branch} from workerPushDecision, recorded when guidance was
// given). A reported branch must be that branch and a reported PR must be in that repository; anything else is
// refused (fail closed when allowed is missing) so a worker cannot get another repo/branch labelled for this job.
export function parseWorkerPublished(result,allowed=null) {
  if(typeof result!=='string') return [];
  const out=[];
  for(const line of result.split(/\r?\n/)) {
    const match=/^(Branch|PR): (\S.*)$/.exec(line);
    if(!match) break; // only the leading lines are a report of published work
    const value=match[2].trim();
    if(out.length>=8) throw refuse('worker_published_invalid','report at most 8 published items');
    if(match[1]==='PR') {
      if(!PR_URL.test(value)) break; // not a report line: the report ends here
      const repo=value.slice('https://github.com/'.length).split('/pull/')[0];
      if(typeof allowed?.repo!=='string'||repo.toLowerCase()!==allowed.repo.toLowerCase())
        throw refuse('worker_published_invalid',`a worker may only report a pull request in the repository this job was told to push to (${allowed?.repo??'none recorded'}); report the pull request it actually opened there`);
      out.push({kind:'pull_request',ref:null,url:value});
    } else {
      if(value.length>300||/[\s\u0000-\u001f\u007f]/.test(value)) break; // not one branch name: the report ends here
      const full=(value.startsWith('refs/')?value:`refs/heads/${value}`).toLowerCase();
      if(`${full}/`.startsWith(RESERVED_PUBLISHER_NAMESPACE)||(full.startsWith('refs/heads/')&&isDalanBranch(full.slice('refs/heads/'.length))))
        throw refuse('worker_published_reserved_ref','a worker may not report a branch Dalan publishes under (refs/heads/dalan/v1/ or a legacy dalan/<request id>, in any letter case); report the branch it actually used');
      const branch=value.startsWith('refs/heads/')?value.slice('refs/heads/'.length):value;
      if(typeof allowed?.branch!=='string'||branch!==allowed.branch)
        throw refuse('worker_published_invalid',`a worker may only report the branch this job was told to push (${allowed?.branch??'none recorded'}); report that branch`);
      out.push({kind:'branch',ref:value,url:null});
    }
  }
  return out;
}
