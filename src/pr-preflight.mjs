import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const fullSha = /^[a-f0-9]{40}$/;
const maxValidityMs = 2 * 60 * 60 * 1000;

export function prInput(assignment, now = Date.now()) {
  const candidates = (assignment.inputs ?? []).filter(input => input.pr_number !== undefined);
  if (!candidates.length) return null;
  if (candidates.length !== 1 || assignment.inputs.length !== 1) throw new Error('one pinned PR input required');
  const input = candidates[0];
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(input.github_repo ?? '') || input.github_repo.split('/').some(part => part === '.' || part.includes('..')) || !Number.isSafeInteger(input.pr_number) || input.pr_number < 1 || !fullSha.test(input.base_sha ?? '') || !fullSha.test(input.head_sha ?? '')) throw new Error('invalid pinned PR input');
  const prepared = Date.parse(assignment.prepared_at), validUntil = Date.parse(assignment.valid_until);
  if (!Number.isFinite(prepared) || !Number.isFinite(validUntil) || prepared > now || validUntil <= now || validUntil <= prepared || validUntil - prepared > maxValidityMs || now - prepared > maxValidityMs) throw new Error('PR preparation expired or invalid; validity must be at most two hours');
  if (assignment.objective_resolved !== undefined && typeof assignment.objective_resolved !== 'boolean') throw new Error('invalid objective_resolved; boolean required');
  if (assignment.objective_resolved === true) throw new Error('PR objective already resolved');
  return input;
}

async function readPullRequest(input) {
  try {
    const { stdout } = await run('gh', ['api', '--hostname', 'github.com', `repos/${input.github_repo}/pulls/${input.pr_number}`], { timeout: 10000, maxBuffer: 1024 * 1024 });
    return JSON.parse(stdout);
  } catch {
    throw Object.assign(new Error('pr_head_unknown: direct GitHub observation failed'),{code:'DOT_BRIDGE_INFRASTRUCTURE'});
  }
}

export async function preflightPR(assignment, { now = Date.now, read = readPullRequest } = {}) {
  const input = prInput(assignment, now());
  if (!input) return null;
  let remote;
  try { remote=await read(input); }
  catch(error) { if (error && (typeof error === 'object' || typeof error === 'function')) { try { error.code='DOT_BRIDGE_INFRASTRUCTURE'; } catch { /* rethrow the original error below */ } } throw error; }
  // Check time again after I/O: a response cannot refresh an expired preparation.
  prInput(assignment, now());
  if (!remote || !['open', 'closed'].includes(remote.state) || typeof remote.draft !== 'boolean' || !fullSha.test(remote.head?.sha ?? '') || !fullSha.test(remote.base?.sha ?? '') || typeof remote.base?.repo?.full_name !== 'string' || !remote.head || (remote.head.repo !== null && typeof remote.head.repo?.full_name !== 'string')) throw Object.assign(new Error('pr_head_unknown: incomplete GitHub observation'),{code:'DOT_BRIDGE_INFRASTRUCTURE'});
  // A pull request from a fork (v3:577: the pinned repository is the only one a job names) or whose fork was deleted (GitHub then reports a null head
  // repository) is not an outage and not a moved repository: it cannot be retried into working, so it is its own refusal with a fix.
  if (remote.head.repo === null) throw new Error(`pr_head_repo_deleted: the head repository of this pull request (a fork) no longer exists, so no worker can fetch it. Fix: push the branch to ${input.github_repo} and submit the job again. Read its changes first: Dalan trusts the commits on your branches`);
  if (remote.head.repo.full_name.toLowerCase() !== input.github_repo.toLowerCase()) {
    throw new Error(`pr_head_is_fork: the pull request comes from a fork (${remote.head.repo.full_name}), and a job runs only on a head branch in ${input.github_repo}. Fix: push the branch to ${input.github_repo} and submit the job again. Read its changes first: Dalan trusts the commits on your branches`);
  }
  // A merged or closed PR withdraws the queued job, like a moved head: no worker should be offered it again.
  if (remote.state !== 'open' || remote.merged === true) throw Object.assign(new Error('PR is no longer open'), {
    prHeadMismatch: { pinned: input.head_sha, observed: remote.merged === true ? 'merged' : 'closed' },
  });
  if (remote.head.sha !== input.head_sha) throw Object.assign(new Error('pr_head_mismatch: pinned revision moved'), {
    prHeadMismatch: { pinned: input.head_sha, observed: remote.head.sha },
  });
  if (remote.base.sha !== input.base_sha) throw Object.assign(new Error('pr_base_mismatch: pinned base revision moved'), {
    prHeadMismatch: { pinned: input.base_sha, observed: remote.base.sha },
  });
  for (const [side, repo] of [['base', remote.base.repo.full_name], ['head', remote.head.repo.full_name]]) {
    if (repo.toLowerCase() !== input.github_repo.toLowerCase()) throw Object.assign(new Error(`pr_${side}_repo_mismatch: pinned repository moved`), {
      prHeadMismatch: { pinned: input.github_repo, observed: repo },
    });
  }
  return { github_repo: input.github_repo, pr_number: input.pr_number, head_sha: remote.head.sha, base_sha: remote.base.sha, base_repo: remote.base.repo.full_name, head_repo: remote.head.repo.full_name, draft: remote.draft, checked_at: new Date(now()).toISOString() };
}

// The queued-review watch only makes a positive decision about the exact
// named same-repository PR. An incomplete response is not a withdrawal.
export async function observeQueuedPrReview(assignment,{now=Date.now,read=readPullRequest}={}) {
  const input=prInput(assignment,now());
  if(!input) return null;
  const remote=await read(input);
  const checked=now();
  prInput(assignment,checked);
  const repo=input.github_repo.toLowerCase();
  const baseRepo=remote?.base?.repo?.full_name, headRepo=remote?.head?.repo?.full_name;
  if(remote?.number!==input.pr_number||typeof remote.merged!=='boolean'||
     !['open','closed'].includes(remote.state)||typeof baseRepo!=='string'||baseRepo.toLowerCase()!==repo||
     typeof headRepo!=='string'||headRepo.toLowerCase()!==repo||!fullSha.test(remote.head?.sha??'')||
     !fullSha.test(remote.base?.sha??'')) return null;
  // Mirror claim-time refusal (preflightPR): a PR closed without merging and
  // an open PR whose base moved withdraw too, not only a merged PR or a
  // moved head. A merged-but-open report is inconsistent, not evidence.
  if(remote.merged&&remote.state!=='closed') return null;
  if(remote.state==='open'&&remote.head.sha===input.head_sha&&remote.base.sha===input.base_sha) return null;
  return Object.freeze({github_repo:input.github_repo,pr_number:input.pr_number,
    head_sha:input.head_sha,base_sha:input.base_sha,observed_head:remote.head.sha,
    observed_base:remote.base.sha,state:remote.state,
    merged:remote.merged,checked_at:new Date(checked).toISOString()});
}

export function queuedPrReviewWithdrawalReason(assignment,evidence,now) {
  let input;
  try { input=prInput(assignment,now); } catch { return null; }
  const checked=Date.parse(evidence?.checked_at);
  if(!input||!evidence||evidence.github_repo!==input.github_repo||evidence.pr_number!==input.pr_number||
     evidence.head_sha!==input.head_sha||evidence.base_sha!==input.base_sha||!fullSha.test(evidence.observed_head??'')||
     !fullSha.test(evidence.observed_base??'')||!['open','closed'].includes(evidence.state)||
     !Number.isFinite(checked)||checked<Date.parse(assignment.prepared_at)||checked>now||now-checked>15000) return null;
  if(evidence.merged===true||evidence.state==='closed') return 'pr_closed';
  if(evidence.merged!==false) return null;
  // Name the side that moved, as claim-time preflight does: a base move with
  // an unmoved head is pr_base_mismatch, not pr_head_mismatch. cancelled_reason
  // is free text end to end (store column, lifecycle event, protocol event),
  // so no enumeration needs the new value added.
  if(evidence.observed_head!==input.head_sha) return 'pr_head_mismatch';
  return evidence.observed_base!==input.base_sha?'pr_base_mismatch':null;
}

// One bounded read batch in flight, off the claim / offer path. Advancing
// the cursor even on unknown observations prevents one busy repo from
// blocking checks of later queued reviews. No unknown is written to Store.
export const QUEUED_PR_REVIEW_INTERVAL_MS=60000;
export function createQueuedPrReviewWatch(store,{now=Date.now,read=readPullRequest,
  canCheck=()=>true,onWithdraw=()=>{}}={}) {
  let cursor=null, running=false;
  return async function watch(){
    if(running||!canCheck()) return [];
    running=true;
    try {
      const rows=store.queuedPrReviews(cursor);
      const last=rows.at(-1);
      cursor=last?{created_at:last.created_at,request_id:last.request_id}:null;
      const withdrawn=await Promise.allSettled(rows.map(async snapshot=>{
        let evidence;
        try { evidence=await observeQueuedPrReview(JSON.parse(snapshot.payload),{now,read}); }
        catch { return null; } // Unknown / stale observations are not evidence.
        if(!evidence||!canCheck()) return null;
        // Re-observe immediately before withdrawing: evidence up to 15s old
        // must not withdraw a review whose PR was closed (or base moved) and
        // then reopened (or restored) inside that window, which claim-time
        // preflight would now accept. Only stale candidates pay the second
        // read; a restored, unknown or incomplete re-observation (null)
        // withdraws nothing, and withdrawal uses the fresh evidence/reason.
        let fresh;
        try { fresh=await observeQueuedPrReview(JSON.parse(snapshot.payload),{now,read}); }
        catch { return null; }
        if(!fresh||!canCheck()||!store.withdrawQueuedPrReview(snapshot,fresh)) return null;
        onWithdraw(snapshot.request_id);
        return snapshot.request_id;
      }));
      const failed=withdrawn.find(result=>result.status==='rejected');
      if(failed) throw failed.reason;
      return withdrawn.map(result=>result.value).filter(id=>id!==null);
    } finally { running=false; }
  };
}

// Called again inside the mutation transaction. Network I/O stays outside it;
// immutable payload, validity and observed revision are rechecked at commit.
export function assertPreflight(assignment, evidence, now) {
  const input = prInput(assignment, now);
  if (!input) return;
  const checked = Date.parse(evidence?.checked_at);
  if (!evidence || evidence.github_repo !== input.github_repo || evidence.pr_number !== input.pr_number || evidence.head_sha !== input.head_sha || evidence.base_sha !== input.base_sha || evidence.base_repo?.toLowerCase() !== input.github_repo.toLowerCase() || evidence.head_repo?.toLowerCase() !== input.github_repo.toLowerCase() || typeof evidence.draft !== 'boolean' || !Number.isFinite(checked) || checked > now || now - checked > 15000) throw Object.assign(new Error('pr_head_unknown: fresh direct preflight required'),{code:'DOT_BRIDGE_INFRASTRUCTURE'});
}
