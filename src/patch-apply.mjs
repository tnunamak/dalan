// Apply a worker build patch to a checkout, or observe a matching tree. Used by `dalan apply` and by the ACP
// adapter's read-only check. Nothing here talks to the bridge.
import { openedByWorker, workerPullRequest } from './worker-self-push.mjs';
import { OWNER_SETTING, actsOnOwnerSetting, publicationScopeDigest } from './delegated-frozen-requirements.mjs';
import { spawnSync } from 'node:child_process';
import { publisherAttestationProblem, publisherGhEnv, publisherCommitIdentity, publisherGitEnv, publisherRemote, publisherExecutable, publisherProcessEnv, readPublisherCredential } from './publisher-credential.mjs';
import { gitEnv } from './git-env.mjs';
import { artifactSecretRule, artifactSecretRuleEpoch, redactSinkText } from './redaction.mjs';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { workGrantProblem } from './publication-authority.mjs';
import { adviceFor } from './requester-advice.mjs';
import { writableScope, patchEditedFiles } from './workspace.mjs';
import { selectUploadedPatch } from './uploaded-apply-patch.mjs';
import { PUBLICATION_LOG, recordPublication } from './forge-verification.mjs';
import { readPublicationTarget, judgeTarget } from './publication-target.mjs';
import { hasDraftDispatchEvidence, hasLegacyTerminalDraftHistory, publicationOperationId } from './publication-operations.mjs';
import { encodePublicationRef } from './publication-ref.mjs';
import { publicationRouteReceipt } from '../qualification/publication-routes.mjs';
import { BASE_ADVANCE, LEGACY_BASE_ADVANCE, bindingMismatch, buildPublicationBinding, changesGithubFiles, publicationBase, publicationEffectChange, publicationEffectRefusals, sameRevision, plainBranchName as validPrBase } from './publication-binding.mjs';
import { checkReceiptProblem, untestedResultProblem } from './owner-check-receipt.mjs';
import { addsLocalIdentity, changedFilesTitle, publicTitle, workerRunLines } from './public-text.mjs';
import { DRAFT_ROUTE, REFUSED_BEFORE_WRITE, draftRouteQualified, grantCovers, grantError, materializeRepo, publicationBar, readMaterializeGrant, refusedBeforeWrite } from './publication-permission.mjs';
export { checkReceiptProblem, BASE_ADVANCE, validPrBase, DRAFT_ROUTE, REFUSED_BEFORE_WRITE, draftRouteQualified, publicationBar, readMaterializeGrant };

// What Dalan itself established at publication, by its closed reason codes only. The forge's CI on this draft is a separate check.
export function publicationVerificationLine(verification) {
  const ids=(verification?.checks??[]).map(check=>check?.check_id).filter(id=>typeof id==='string'&&/^[A-Za-z0-9_./-]{1,128}$/.test(id));
  if(['passed','failed'].includes(verification?.state)) return 'Dalan verification (bridge_verified, owner host checks'+(ids.length?': '+ids.join(', '):'')+'): '+verification.state+'.';
  const reason=typeof verification?.reason==='string'&&/^[a-z][a-z0-9_]{0,63}$/.test(verification.reason)?verification.reason:'not_recorded';
  return 'Dalan verification: not_run ('+reason+'). The repository\'s CI on this pull request\'s head commit is the independent check.';
}

// What the owner may choose per repository (steward.json) for a base that moved (v3:479). allow_same_ref publishes the original
// verified commit, unchanged, with a "base advanced since verification" receipt; archive_only publishes it as a branch only, recorded
// stale; refuse stops before any write. Nothing is ever rebased. A base that is no ancestor of the tip always refuses.
// The receipt line a publication on a moved base carries. moved: {original_base, observed_tip, commits_behind, branch}.
export const movedBaseLine = moved => 'Base advanced since verification: this is the original verified commit, made on `' + moved.original_base.slice(0, 12)
  + '`; `' + moved.branch + '` was at `' + moved.observed_tip.slice(0, 12) + '`, ' + moved.commits_behind + ' commit' + (moved.commits_behind === 1 ? '' : 's')
  + ' later, when it was published. It was not rebased, and nothing checked it against the current base.';
export function ghLoginCount(text) {
  const lines = String(text ?? '').split(/\r?\n/).filter(line => /Logged in to github\.com\b/.test(line));
  const account = /^\s*(?:[✓✔]\s+)?Logged in to github\.com (?:account|as) [A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?(?: \([^)\r\n]+\))?\s*$/;
  return lines.every(line => account.test(line)) ? lines.length : 0;
}

const git = (dir, args, input, env, encoding = 'utf8', timeout) => spawnSync((env ?? process.env).DALAN_GIT || 'git',
  ['-C', dir, ...args], { input, encoding, maxBuffer: 64 * 1024 * 1024, env, timeout, killSignal: timeout ? 'SIGKILL' : undefined });

const MAX_MATERIALIZE_PATCH_BYTES = 64 * 1024 * 1024;
const MAX_PUBLICATION_GENERATION_SCAN = 1024;

export function materializeDecision(grant, repo, requestId, authority, routeQualified = draftRouteQualified) {
  if (typeof repo !== 'string' || !materializeRepo.test(repo) || !/^[-\w]{8,128}$/.test(requestId)) {
    throw grantError('materialize_result_invalid', 'expected one exact repository and a valid request ID');
  }
  const ownerPolicyCoversRepo = grantCovers(grant, repo);
  // Both the owner's publication policy and the work's publication grant must cover the repository.
  const workProblem = workGrantProblem(authority, repo);
  const eligible = ownerPolicyCoversRepo && !workProblem;
  const push = eligible && grant.mode === 'standing';
  const needs_approval = eligible && grant.mode === 'per_pr';
  const refusal = ownerPolicyCoversRepo ? workProblem : 'no_standing_grant';
  const reason = push ? 'standing_grant' : needs_approval ? 'per_pr_approval_required' : refusal;
  // A grant lets Dalan push a branch. A draft pull request is a second effect and needs draft: true on the same grant.
  // Even then, no draft is opened on a route that is not qualified and fenced for drafts (v3:476 "No drafts on an unfenced route").
  const draftAllowed = (push || needs_approval) && grant.draft === true;
  const draft_pr = draftAllowed && routeQualified(repo) === true;
  return { push, draft_pr, needs_approval, branch: 'dalan/' + requestId, reason, ...(draftAllowed && !draft_pr ? { draft_refused: 'draft_route_unfenced' } : {}) };
}

// What each closed reason code of a refused decision means and what to do. Wording follows docs/features/publish-pr.md.
const reasonHelp = {
  per_pr_approval_required: ['this job needs your approval to publish', id => 'if you approve this patch, run: dalan materialize ' + id + ' --dir DIR --approve'],
  no_standing_grant: ['the owner policy is absent or does not cover this repository', () => 'add {"mode":"standing","grant":["repo:OWNER/REPO"],"audience":"public","policy_revision":"2026-12-15-1"} to materialize.json in the bridge config folder (a regular file you own, mode 0600)'],
  per_pr_unproved: ['the owner policy asks for approval of each publication (mode per_pr), and this version of Dalan cannot prove such an approval, so nothing was pushed', id => 'apply the patch yourself with dalan apply ' + id + ' --dir DIR; or the owner sets mode standing in materialize.json'],
  permission_audience_unstated: ['the owner policy does not say that it is for a public repository, so nothing was pushed', id => 'the owner adds "audience": "public" to materialize.json; or apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  draft_not_allowed: ['the owner policy does not allow draft pull requests, so nothing was pushed', id => 'the owner adds "draft": true to materialize.json; or apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  result_not_current: ['this result was cancelled, replaced or corrected later, or it is not a completed result, so nothing was pushed', id => 'read the job with dalan get ' + id + ' and publish the job that replaced it, or apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  destination_not_input: ['the destination is not the repository, branch and commit that this job worked on, so nothing was pushed', id => 'publish to the repository and base branch that the job names, or apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  content_origin_not_public: ['the job received content other than one GitHub repository (an attached file, a local snapshot, an inline diff or the result of an earlier job), which may be private, so nothing was pushed', id => 'review the patch, then apply it yourself with dalan apply ' + id + ' --dir DIR'],
  no_work_grant: ['the job has no active relationship grant covering this repository', () => 'run dalan relationships list, and grant publication on the relationship only if you mean to'],
  relationship_ended: ['the relationship attached to this job ended', id => 'a new connection does not restore publication for this result; apply it yourself with dalan apply ' + id + ' --dir DIR'],
  attachment_standing_publication_forbidden: ['this job came through an attachment, which cannot publish on a standing grant', id => 'review it, then run dalan materialize ' + id + ' --dir DIR --approve, or apply it with dalan apply ' + id + ' --dir DIR'],
  attachment_lineage_unverified: ['the attachment this job came through could not be verified', id => 'apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  patch_outside_scope: ['the patch changes files outside what the job was allowed to change, so it is kept and not pushed', id => 'review it and apply it with dalan apply ' + id + ' --dir DIR'],
  private_content: ['a line or file name that the patch adds holds the home folder or the name of this computer, so nothing was pushed', id => 'take it out: apply the patch yourself with dalan apply ' + id + ' --dir DIR, or send the work back with that request'],
  report_not_completed: ['the worker did not report a completed result', id => 'read the result with dalan result ' + id],
  check_receipt_absent: ['no passed owner host check is recorded for this result, so nothing was pushed', id => process.platform === 'darwin' ? 'owner host checks need Linux, so on a Mac apply it yourself with dalan apply ' + id + ' --dir DIR' : 'turn on owner checks for the repository with dalan checks enable OWNER/REPO, then submit the work again; or apply it yourself with dalan apply ' + id + ' --dir DIR'],
  check_failed: ['the owner host checks of this result failed, so nothing was pushed', id => 'read the failure with dalan get ' + id + ', then apply and fix it yourself with dalan apply ' + id + ' --dir DIR'],
  draft_route_unfenced: ['no publication route is qualified for draft pull requests yet, so a request that needs a draft is refused before any write', id => 'publish the branch only with dalan materialize ' + id + ' --dir DIR --branch-only'],
  publication_audience_unenforced: ['the provider cannot enforce this repository’s audience at dispatch; nothing was pushed', id => 'keep the patch and review it in an authorized checkout with dalan apply '+id],
  verified_candidate_tree_mismatch: ['the isolated tree does not match what the owner checked', id => 'get the exact candidate checked again before publishing '+id],
  verified_candidate_parent_mismatch: ['the isolated commit parent does not match what the owner checked', id => 'get the exact candidate checked again before publishing '+id],
  w4_class_missing: ['this job has no qualified W4 publication class for this exact source and destination, so nothing was pushed', id => 'recover or apply the sealed patch locally with dalan apply ' + id + ' --dir DIR; copying it to the input repository does not grant publication authority'],
  publication_intent_not_declared: ['the requester did not say at submit what to do with this patch, so nothing was pushed', id => 'apply it yourself with dalan apply ' + id + ' --dir DIR, or submit the work again with dalan submit --publication branch (or draft), or with "publication": "branch" (or "draft") in the assignment or the dalan_submit tool'],
  publication_not_requested: ['the requester asked for the patch only, so nothing was pushed', id => 'apply it yourself with dalan apply ' + id + ' --dir DIR'],
  automatic_draft_off: ['the job asked for no publication, and the owner\'s auto_draft setting does not (or no longer) open a draft for it, so it stays a patch', id => 'apply it yourself with dalan apply ' + id + ' --dir DIR'],
  result_already_decided: ['the result was already applied, declined or filed as stale, so Dalan does not publish it on its own', id => 'if you still want it, publish it by hand with dalan materialize ' + id + ' --dir DIR, or apply it with dalan apply ' + id + ' --dir DIR'],
  already_on_target: ['the target branch already holds this change, so no draft was opened', id => 'nothing is left to do; record what became of the result with dalan decide ' + id + ' applied'],
  already_in_pull_request: ['an open pull request already holds this change, so no second one was opened', id => 'review that pull request; or apply this patch yourself with dalan apply ' + id + ' --dir DIR'],
  worker_opened_pull_request: ['the worker already opened a pull request for this change, so no second one was opened', id => 'review the pull request of the worker; dalan get ' + id + ' names it'],
  open_pulls_unread: ['the open pull requests of the repository could not be read, so Dalan does not know whether one already holds this change', () => 'run the command again in a few minutes; the steward tries again by itself within an hour'],
  github_files_changed: ['its patch changes files under .github or an action.yml, which decide what runs on GitHub, so Dalan never publishes it on its own', id => 'review it; then publish it by hand with dalan materialize ' + id + ' --dir DIR if the job asked for that, or apply it with dalan apply ' + id + ' --dir DIR'],
  draft_not_requested: ['the requester asked for a branch only, not a draft pull request', id => 'publish the branch only with dalan materialize ' + id + ' --dir DIR --branch-only'],
  publisher_credential_missing: ['the owner has no dedicated publisher login installed in single custody, so nothing was pushed', id => 'apply the patch yourself with dalan apply ' + id + ' --dir DIR; the owner installs the publisher login in the publisher-gh folder beside materialize.json with GH_CONFIG_DIR=<that folder> gh auth login --insecure-storage --with-token < TOKEN_FILE (folder 0700, hosts.yml 0600 holding the token) and records it in publisher.json'],
  publisher_attestation_invalid: ['publisher.json does not hold every field this version requires (the decision names the first field that fails), so nothing was pushed', id => 'apply the patch yourself with dalan apply ' + id + ' --dir DIR; the owner corrects publisher.json: schema, service, custody, principal, credential_kind, credential_id, generation, repositories, permissions and reserved_namespace are required, commit_email is optional, and nothing else is allowed'],
  publisher_credential_scope: ['the dedicated publisher login does not cover this repository, so nothing was pushed', id => 'apply the patch yourself with dalan apply ' + id + ' --dir DIR; to publish here, the owner adds the repository to the publisher token and to the repositories in publisher.json'],
  route_unqualified: ['the GitHub publication route has no qualification record that allows it, so nothing was pushed', id => 'apply the patch yourself with dalan apply ' + id + ' --dir DIR, or ask the owner to record the route in qualification/publication-routes/github-create-once.json'],
  protected_namespace: ['a branch rule protects the dalan/ branch namespace in this repository, so nothing was pushed', id => 'apply the patch yourself with dalan apply ' + id + ' --dir DIR, or ask the repository admin to exempt dalan/** from the rule and the publisher login from it, then publish again'],
  namespace_unavailable: ['Dalan could not read the repository visibility, the branch rules or the publisher login, so nothing was pushed', id => 'check that the publisher login can read the repository (gh auth status with the publisher folder), then run dalan materialize ' + id + ' --dir DIR again; or apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  visibility_changed: ['the repository changed between public and private while Dalan was publishing, so the next write was not made', id => 'check who can see the repository now; if you still mean to publish, run dalan materialize ' + id + ' --dir DIR again'],
  publisher_identity_mismatch: ['the login the publisher folder is signed in as is not the account named in publisher.json, so nothing was pushed', id => 'sign the publisher folder in as the account publisher.json names, or correct publisher.json; or apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  ledger_missing: ['no publication record is available, so nothing was pushed (the record is mandatory before any write)', id => 'publish through dalan materialize ' + id + ' --dir DIR on a running bridge, or apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  publication_binding_unavailable: ['no base branch is named for this job, and Dalan never targets the repository\'s default branch on its own, so nothing was pushed', id => 'send the work again with its target branch (CLI: dalan submit --base BRANCH; MCP: base_ref on the repository input), or apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  earlier_publication_differs: ['an earlier publication of this job holds another commit on the same base, so no second branch was started and nothing was pushed', id => 'to publish a separate branch anyway, run dalan materialize ' + id + ' --dir DIR --new-operation; or apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  earlier_publication_unresolved: ['an earlier publication of this job is still running, ended without a confirmed result, or ended in a conflict, so a later selection was not started and nothing was pushed', id => 'read it with dalan publication show ' + id + '~N (N is the generation the refusal names); settle an unconfirmed one with dalan publication resolve ' + id + '~N accept_observed|proved_nonapplication|abandon_with_tombstone --reason TEXT; then run dalan materialize ' + id + ' --dir DIR --new-operation for a separate branch'],
  earlier_publication_scan_exceeded: ['this job already has more earlier publication generations than one materialize run may scan, so the next free generation was not looked for and nothing was pushed', id => 'apply the patch yourself with dalan apply ' + id + ' --dir DIR'],
  base_moved_archive_only: ['the branch moved after the worker made this change and this repository\'s base_advance is archive_only, which never opens a draft', id => 'publish the branch only with dalan materialize ' + id + ' --dir DIR --branch-only, or set base_advance to allow_same_ref'],
};
// One line: the meaning and the fix for a closed reason code, or '' for a code with no entry.
export function publicationReasonHelp(reason, requestId, dir = 'DIR') {
  const row = Object.hasOwn(reasonHelp, reason) ? reasonHelp[reason] : null;
  return row ? row[0] + '. Fix: ' + row[1](requestId).replace(/\bDIR\b/g, () => dir) : '';
}

// R-205: --new-operation only does something when it starts a separate publication (generation 2 or later). Every other outcome, a refusal,
// a preview or a first publication, says so instead of silently ignoring the flag. Returns null when the flag was not asked for or took effect.
export function newOperationNote(requested, result) {
  if (!requested) return null;
  const started = Boolean(result?.published || result?.pr_url) && Number(result?.generation) > 1;
  return started ? null : '--new-operation had no effect: no separate publication was started (nothing earlier to publish beside, or nothing was published)';
}

export const shellWord = text => /^[\w@%+=:,./-]+$/.test(text) ? text : "'" + text.replaceAll("'", "'\\''") + "'";
const prerequisiteError = (code, message, fix, refusal = code) => refusedBeforeWrite(Object.assign(new Error(code + ': ' + message), { local_code: code, fix: [fix] }), refusal);

function publicationError(publicationCode, message, cause) {
  return Object.assign(new Error(message,{cause}),{publicationCode});
}

// A refusal from the publication record: nothing was sent. Each says what Dalan holds and what the owner can do.
function ledgerRefusal(reply,stage) {
  const code=reply?.code??'ledger_refused', op=reply?.op?.op_id;
  const words={
    ...publicationEffectRefusals,
    branch_drifted:'the branch Dalan published for this job is no longer on GitHub (deleted outside Dalan?); it is not pushed again and no pull request is opened',
    dispatch_uncertain:'an earlier attempt may have reached GitHub and is being checked read-only; nothing is sent again',
    claim_active:'another publication of this job is in flight or was cut off; nothing is sent until it settles or is read back',
    terminal:'this publication already ended as '+reply?.terminal,
    tombstoned:'the owner ended reconciliation of this publication and kept its branch name fenced',
    issue_deadline_passed:'the time allowed to start this publication has passed',
    ref_held_by_other_intent:'this branch name is held by a different publication',
    generation_conflict:'another change already holds this publication number',
    clock_discontinuity:'the clock reads earlier than this publication was reserved, so no new send is started',
    claim_stale:'a newer claim holds this publication, or this claim lapsed, so this holder sends nothing',
  };
  const error=Object.assign(publicationError(code==='branch_drifted'?'drifted':['dispatch_uncertain','claim_active','terminal','tombstoned'].includes(code)?'uncertain':'ledger_refused',
    'materialize: '+(words[code]??('the publication record refused the '+stage+' ('+code+')'))+'; nothing was sent'+(op?' (operation '+op+')':'')),{local_code:code,...(op?{operation:op}:{})});
  // A refused branch is a refusal before any write (v3:491). A refused draft comes after the branch was sent, so it is not.
  return stage==='branch'?refusedBeforeWrite(error,code):error;
}

export function publicationFailureText(error) {
  if(error?.publicationCode==='drifted') return 'the published branch is gone from GitHub; not recreated';
  if(error?.publicationCode==='uncertain') return 'an earlier publication attempt is unconfirmed; nothing sent again';
  if(error?.publicationCode==='ledger_unconfirmed'||error?.publicationCode==='ledger_refused') return 'publication record did not allow the send';
  if(error?.publicationCode==='deadline') return 'publication deadline reached';
  if(error?.publicationCode==='identity') return 'draft identity or state changed; publication not verified';
  if(error?.publicationCode==='authority') return 'publication authority changed';
  if(error?.publicationCode==='selection') return 'sealed publication inputs changed';
  if(error?.publicationCode==='content_unqualified') return 'prepared file types could not be verified for publication';
  if(error?.publicationCode==='object_read_failed') return 'local Git object read failed; try again after Git is available';
  if(error?.publicationCode==='draft_unconfirmed') return 'draft pull request not confirmed; look on GitHub for a draft of this branch before publishing again';
  if(error?.publicationCode==='attribution') return 'a pull request for this branch was not opened by the publisher login; not adopted, no second one opened';
  return 'could not verify publication';
}

function publicationBudget(timeoutMs) {
  // Bound the publication stages and Git cleanup. Local filesystem cleanup
  // still runs after those deadlines.
  if(!Number.isSafeInteger(timeoutMs)||timeoutMs<1) throw new Error('invalid publication deadline');
  const end=performance.now()+timeoutMs;
  const workEnd=end-Math.min(2000,Math.floor(timeoutMs/5));
  const deadline=()=>publicationError('deadline','materialize timed out');
  function remaining(cleanup=false) {
    const time=Math.floor((cleanup?end:workEnd)-performance.now());
    if(time<1) throw deadline();
    return time;
  }
  return {
    remaining,
    git(dir,args,input,env,encoding) {
      const result=git(dir,args,input,env,encoding,Math.min(10000,remaining()));
      if(result.error?.code==='ETIMEDOUT') throw deadline();
      return result;
    },
    async read(fn) {
      const timeout=remaining();
      const abort=new AbortController();
      let timer;
      const expired=new Promise((_,reject)=>{
        timer=setTimeout(()=>{ reject(deadline()); abort.abort(); },timeout);
      });
      try {
        const result=await Promise.race([Promise.resolve().then(()=>fn(abort.signal)),expired]);
        remaining();
        return result;
      }
      finally { clearTimeout(timer); }
    },
  };
}

// W3-12 (v3:455 "verified issuer/run receipts"): a passed state string is not a receipt. The bridge's own check runner writes one receipt
// per check run (report.delegated_result.receipts.e5_check_runs: request, report, frozen plan id and version, candidate tree digest,
// run id, exit code), and the report names the sealed candidate (patch sha256, base, Git tree). Publication needs, for every check the
// frozen plan names (and every frozen acceptance check), a receipt that is exactly this job's, this report's, this artifact's, this
// base's and this candidate tree's, under the frozen plan id and version, from a run that passed. Anything else is not a receipt.
// The proof comes from the bridge's Store (Amendment 15, publication-proof.mjs) and is asked again before every write. Matching repo
// names, an owner publication setting, a requester flag or a worker report is not that proof. Without it the sealed patch is kept.
export function w4DisclosureGate(got,{inputRepo,destinations,verify=null}={}) {
  const refuse={refusal:'w4_class_missing'};
  if(typeof verify!=='function'||!Array.isArray(destinations)||!destinations.length||
    destinations.some(repo=>typeof repo!=='string'||repo.toLowerCase()!==inputRepo?.toLowerCase())) return refuse;
  const pin=got?.assignment?.inputs?.[0], result=got?.report?.delegated_result, operation=result?.requirements?.publication;
  if(pin?.github_repo?.toLowerCase()!==inputRepo?.toLowerCase()||!['branch','draft'].includes(operation))return refuse;
  const a=got.assignment, binding=got.publication_source, requirements=result.requirements;
  if(a.inputs.length!==1||a.request_id!==got.request_id||typeof got.report.receipt_id!=='string'||
    !/^[a-f0-9]{64}$/.test(binding?.source_sha256??'')||binding.scope_sha256!==publicationScopeDigest(a)||
    binding.operation!==operation||binding.base_ref!==(requirements.pr_base??null)||
    binding.base_advance!==requirements.base_advance) return refuse;
  const expected={work:got.request_id,repo:inputRepo.toLowerCase(),source:pin.base_sha,report:got.report.receipt_id,
    relationship:got.publication_authority?.relationship_id??null,execution:got.execution,delivery:binding.delivery_adapter,
    operation,source_sha256:binding.source_sha256};
  let proof;
  try { proof=verify(Object.freeze({...expected})); } catch { return refuse; }
  // The issuer's own reason, when it gave one that Dalan can explain.
  if(typeof proof?.refusal==='string'&&Object.hasOwn(reasonHelp,proof.refusal)) return {refusal:proof.refusal};
  if(!proof||proof.execution_qualified!==true||proof.delivery_qualified!==true||proof.publication_qualified!==true||
    Object.keys(expected).some(k=>proof[k]!==expected[k]))return refuse;
  return {label:'exact W4 class verified',...(proof.untested===true?{untested:true}:{})};
}

// Shared owner-side publication path. Approval and formatting belong to the caller.
export const OWNER_BRANCH_ONLY_NOTE='owner chose branch-only; the requester asked for a draft';
export async function materialize({id, got, dir, grantFile, download, recheck,
  dryRun=false, approve=false, standingOnly=false, automatic=false, byName=false, prBase=null, defaultPrBase=null, requireDraft=false, branchOnly=false, newOperation=false, timeoutMs=30000, wait=ms=>new Promise(resolve=>setTimeout(resolve,ms)), routeQualified=undefined, routeRecordFile=undefined, ledger=null, recordPrepared=null, fetchBase=undefined, quietFetch=undefined}, {verifyW4=null}={}) {
  // R-006: these two options were removed when the base fetch moved into Dalan's private repository (it always fetches there and never writes the
  // checkout's FETCH_HEAD). A caller that still passes one must hear that it does nothing, not have it silently ignored.
  if(fetchBase!==undefined||quietFetch!==undefined) throw new TypeError('materialize: fetchBase and quietFetch are no longer options; the base is always fetched into the private repository and the checkout is left alone');
  if(got?.request_id!==id) throw new Error('materialize result does not match the requested work');
  if(prBase!==null&&!validPrBase(prBase)) throw Object.assign(
    new Error('publication_binding_unavailable: the pull request base must be one branch name such as main'),
    {local_code:'publication_binding_unavailable'});
  const grant=readMaterializeGrant(grantFile);
  if(got.status!=='finished'||got.revised_by||got.cancellation_requested===true||got.authority_revoked===true) {
    throw new Error('materialize needs a current, finished result');
  }
  const completed = row => row.report?.outcome === 'completed' && row.report.late !== true && row.report.result_authority !== false;
  const refused = (result, decision, reason, extra = {}) => ({...result, decision:{...decision,push:false,draft_pr:false,needs_approval:false,reason,...extra},
    reason, outcome:REFUSED_BEFORE_WRITE, refusal:reason, patch_available:true});
  // Automatic materialization is only for successful, authoritative results.
  // Explicit owner materialization keeps its existing review/approval policy.
  if(standingOnly && !completed(got)) {
    const decision={push:false,draft_pr:false,needs_approval:false,branch:null,reason:'report_not_completed'};
    return refused({request_id:id,repo:got.assignment?.inputs?.[0]?.github_repo??null,
      base_sha:got.assignment?.inputs?.[0]?.base_sha??null,files:[],published:false},decision,decision.reason);
  }
  const ev=got.report?.workspace_evidence, art=ev?.patch_artifact, inputs=got.assignment?.inputs;
  if(!Array.isArray(inputs)||inputs.length!==1||typeof inputs[0]?.github_repo!=='string'||typeof art?.artifact_id!=='string'||!art.artifact_id||!Number.isSafeInteger(art.size)||art.size<1||!/^[a-f0-9]{64}$/.test(art.sha256??'')) {
    throw new Error('materialize needs one repository and a sealed patch');
  }
  const repo=inputs[0].github_repo, base_sha=inputs[0].base_sha;
  if(/^[a-f0-9]{64}$/.test(base_sha??'')) throw prerequisiteError('unsupported_object_format','this repository uses SHA-256 object names, and Dalan publishes SHA-1 repositories only; nothing pushed',
    'apply the patch with dalan apply '+id+' --dir DIR and push it yourself');
  if(!/^[a-f0-9]{40}$/.test(base_sha??'')) throw new Error('materialize needs a pinned base commit');
  if(ev.base_sha!=null && inputs[0].base_sha!=null && ev.base_sha!==inputs[0].base_sha) {
    throw new Error('materialize needs one consistent pinned base commit');
  }
  // Finished bridge reports own this timestamp. It stabilizes an exact legacy commit replay,
  // but is not approval, a W3 author enrollment, or evidence that any remote write happened.
  const recordedTime=got.report?.created_at;
  let commitDate=null; // Older results without a report timestamp keep prior local date behavior.
  if(recordedTime!=null) {
    const valid=typeof recordedTime==='string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(recordedTime);
    const ms=valid?Date.parse(recordedTime):NaN;
    if(typeof got.report.receipt_id!=='string' || !/^[-\w]{1,160}$/u.test(got.report.receipt_id) ||
       !Number.isSafeInteger(ms) || ms<0 || new Date(ms).toISOString()!==recordedTime) {
      throw publicationError('selection','materialize needs a canonical recorded time for the sealed result');
    }
    commitDate=Math.floor(ms/1000)+' +0000';
  }
  const reportedExits=row=>(Array.isArray(row.worker_runs)?row.worker_runs:[])
    .map(run=>run?.exit_code).filter(Number.isInteger);
  // Equal patch bytes alone do not carry the selection to a different result, repo or base.
  const pinResult = row => {
    const source=row?.assignment?.inputs;
    if(!Array.isArray(source)||source.length!==1||typeof source[0]?.github_repo!=='string') return null;
    const report=row.report, evidence=report?.workspace_evidence, patch=evidence?.patch_artifact;
    return [
      source[0].github_repo.toLowerCase(),source[0].base_sha??null,evidence?.base_sha??null,
      patch?.artifact_id,patch?.size,patch?.sha256,evidence?.diff_sha256??null,
      report?.receipt_id??null,report?.outcome??null,report?.late===true,report?.result_authority===false,
      row.assignment.execution_scope??null,JSON.stringify(row.assignment.scope_paths??null),report?.created_at??null,
      row.assignment.title??null,report?.summary??null,reportedExits(row).join(','),
      JSON.stringify(report?.delegated_result?.requirements??null),
      JSON.stringify(report?.delegated_result?.candidate??null),
      JSON.stringify(report?.delegated_result?.verification??null),
      JSON.stringify(report?.delegated_result?.receipts?.e5_check_runs??null),
      JSON.stringify([row.assignment.scope_paths??[],row.assignment.scope_text??null,row.assignment.output_paths??[]]),
    ];
  };
  const originalPin=pinResult(got);
  // A result built on a sealed local attachment never reaches the forge from here, with or without --approve (v2 §15.3 D3/D15).
  const attached=got.report?.workspace_evidence?.local_attachment?{publish_restriction:'attachment_standing_publication_forbidden'}:null;
  const draftRoute=routeQualified??(r=>draftRouteQualified(r,{recordFile:routeRecordFile}));
  const decision=materializeDecision(grant,repo,id,attached??got.publication_authority,draftRoute);
  const result={request_id:id,repo,base_sha,files:[],decision,published:false,branch:decision.branch,reason:decision.reason};
  if(standingOnly && !decision.push) return decision.needs_approval ? result : refused(result,decision,decision.reason);
  // Judged for any decision that could write, approved or not, so a preview names the real blocker before the owner approves.
  const couldWrite=decision.push || decision.needs_approval;
  // W3-13: only a completed, on-time, authoritative result is published, on every path. No owner rule sanctions any other outcome yet (v3:455).
  if(couldWrite && !completed(got)) return refused(result,decision,'report_not_completed');
  // Publication needs this result's own passed owner host check receipt (v3:455; Lead 12-14: DD9 owner-plan checks are that receipt).
  // Forge CI on the pull request comes on top of it, never in place of it. Checked before the draft gates, so the owner sees this first.
  // The one exception is a draft of the owner's auto_draft setting from a worker that this setting trusts. Only the Store says so, in its
  // proof (untested), and it is asked again before each write. A check that failed still stops it.
  const frozen=got.report?.delegated_result?.requirements;
  // `byName`: the steward found that the setting no longer names the branch of a draft that the requester asked for too.
  const byOwnerSetting=frozen?.publication_by===OWNER_SETTING&&actsOnOwnerSetting(frozen,automatic,!byName);
  // The worker's own pull request is this draft already, whoever asks. The refusal carries its link.
  if(couldWrite && frozen?.publication_by===OWNER_SETTING && openedByWorker(got))
    return {...refused(result,decision,'worker_opened_pull_request'),worker_pull_request:workerPullRequest(got)};
  const checkState=got.report?.delegated_result?.verification?.state;
  const proved=couldWrite&&automatic&&byOwnerSetting&&checkState==='not_run'?w4DisclosureGate(got,{inputRepo:repo,destinations:[repo],verify:verifyW4}):null;
  const untested=proved?.untested===true;
  const receiptProblem=row=>(untested?untestedResultProblem:checkReceiptProblem)(row,{id,sha256:art.sha256,baseSha:base_sha});
  if(checkState!=='passed' && couldWrite && !untested) return refused(result,decision,checkState==='failed'?'check_failed':'check_receipt_absent');
  if(couldWrite && receiptProblem(got)) return refused(result,decision,'check_receipt_absent');
  // W3-09: publish only what the requester declared at admission and the bridge froze with the check plan (v3:551).
  // Nothing declared publishes nothing, unless the owner's auto_draft setting was frozen with the job (publication_by); patch_only never pushes; branch never opens a pull request; draft needs a draft.
  const intent=frozen?.publication;
  // Only the steward (automatic) acts on that setting and counts its drafts. For everyone else such a job asked for nothing.
  if(couldWrite && (intent===undefined || byOwnerSetting && !automatic)) return refused(result,decision,'publication_intent_not_declared');
  if(couldWrite && intent==='patch_only') return refused(result,decision,'publication_not_requested');
  if(couldWrite && intent==='branch' && requireDraft && !branchOnly) return refused(result,decision,'draft_not_requested');
  // W3-17: the owner may choose branch-only for a requested draft, but never silently: it is recorded as consent and shown in the result.
  const ownerNarrowing=branchOnly&&intent==='draft'?OWNER_BRANCH_ONLY_NOTE:null;
  if(intent==='branch') branchOnly=true;
  if(intent==='draft') requireDraft=true;
  const effectiveBase=publicationBase({prBase,frozen});
  if(couldWrite && !effectiveBase) return refused(result,decision,'publication_binding_unavailable');
  if(couldWrite) {
    const admission=w4DisclosureGate(got,{inputRepo:repo,destinations:[repo],verify:verifyW4});
    if(admission.refusal)return refused(result,decision,admission.refusal);
    result.disclosure=admission.label;
  }
  // The rule that admitted the job, read again now (v3:445, v3:503): an unqualified route writes nothing, not even a branch.
  const barFor=current=>publicationBar({grant:current,repo,effect:requireDraft&&!branchOnly?'draft':'branch',recordFile:routeRecordFile,fenced:draftRoute});
  const barred=couldWrite?barFor(grant):null;
  if(['no_standing_grant','route_unqualified','permission_audience_unstated'].includes(barred?.code)) return refused(result,decision,barred.code);
  // A request that needs a draft pull request and cannot get one stops here, before any write, unless the owner chose branch-only.
  if(barred && (decision.push || decision.needs_approval && approve)) throw grantError(barred.code,barred.message);
  // W3-31 (v3 Amendment 8): the ledger is mandatory. A write without one refuses here, before any temp file, push or pull request.
  if(!ledger && !dryRun && (decision.push || decision.needs_approval && approve)) return refused(result,decision,'ledger_missing');
  if(art.size>MAX_MATERIALIZE_PATCH_BYTES) throw new Error(`materialize patch exceeds the ${MAX_MATERIALIZE_PATCH_BYTES} byte limit`);
  const budget=publicationBudget(timeoutMs);
  const temp=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'dalan-materialize-')));
  let failure, cleanupPending=false;
  try {
    const downloaded=await budget.read(signal=>download(art,{signal}));
    const body=Buffer.isBuffer(downloaded)?downloaded:Buffer.from(downloaded);
    if(body.length!==art.size||createHash('sha256').update(body).digest('hex')!==art.sha256) throw new Error('materialize patch does not match the report');
    result.files=listPatchFiles(temp,body,gitEnv(publisherProcessEnv(temp)),budget.git);
    // The patch may touch only what the work was allowed to change. Anything else is kept as a patch and never pushed.
    const inScope=got.assignment?.execution_scope?writableScope(got.assignment):null;
    const edited=inScope?patchEditedFiles(body.toString('utf8')):null,outside=inScope?result.files.filter(file=>!inScope(file,edited)):[];
    if(outside.length) return refused(result,decision,'patch_outside_scope',{outside_scope:outside});
    // What decides what runs on GitHub is not published without a person, also not for a job that asked for a branch or a draft by name.
    // This does not make the branch harmless: it lies in the same repository, so the workflows that are already there run the changed code
    // before anyone reads it, with whatever secrets they get (docs/features/steward.md, "What runs on GitHub").
    if(couldWrite && automatic && changesGithubFiles(result.files)) return refused(result,decision,'github_files_changed');
    if(couldWrite && addsLocalIdentity(body.toString('utf8'),result.files)) return refused(result,decision,'private_content');
    if(!dryRun && (decision.push || decision.needs_approval && approve)) {
      // Custody is for the actual, already-approved publication only. Preview
      // and approval-required results never open the dedicated credential.
      const publisher=readPublisherCredential(grantFile);
      if(!publisher) {
        const field=publisherAttestationProblem(grantFile);
        return field?refused(result,decision,'publisher_attestation_invalid',{field}):refused(result,decision,'publisher_credential_missing');
      }
      if(!publisher.covers(repo)) return refused(result,decision,'publisher_credential_scope');

      // The title is the requester's own assignment title, bounded. Worker text never reaches a title or a body.
      // A job published by the owner's setting has no words written for the public: nothing of the request, the report or the job's
      // names goes into the title, the body or the commit, only the changed files, the commits and the check result. When no check ran,
      // the body also lists the commands the worker says it ran, as its own word (workerRunLines says which ones may be shown).
      const title=byOwnerSetting?changedFilesTitle(result.files):publicTitle(got.assignment?.title,id);
      const introduction=untested?'Dalan opened this draft because the owner of the repository trusts the worker that made this change. Dalan did not test it. Review the changes before you decide whether to merge them.'
        :byOwnerSetting?'Dalan opened this draft because the owner of the repository lets it do so for finished work that passed the owner\'s check. Review the changes before you decide whether to merge them.'
        :'The requester can review the changes a worker made and decide whether to merge them.';
      const unverified='Dalan has not verified this change on this head; merge only after the repository\'s own required checks pass on this exact head.';
      // Only these facts, each one a value Dalan holds itself: ids, digests, commits and the verification state.
      const bridgeVerified=['passed','failed'].includes(got.report?.delegated_result?.verification?.state);
      const shownFiles=result.files.filter(file=>/^[\w@+./-]{1,200}$/.test(file)).slice(0,20);
      const evidence=(headSha,atBase)=>byOwnerSetting?[
        '## Facts',
        'Changed files ('+result.files.length+'): '+[...shownFiles.map(file=>'`'+file+'`'),...(shownFiles.length<result.files.length?[(result.files.length-shownFiles.length)+' more']:[])].join(', '),
        'Base: `'+base_sha+'`',
        ...(headSha?['Head: `'+headSha+'`']:[]),
        ...(untested?workerRunLines(got.worker_runs,{id,clean:redactSinkText,atBase}):[]),
      ]:[
        '## Facts',
        'Job: `'+id+'`',
        ...(typeof got.report?.receipt_id==='string' && /^[-\w]+$/u.test(got.report.receipt_id)?['Result receipt: `'+got.report.receipt_id+'`']:[]),
        'Result digest (sealed patch SHA-256): `'+art.sha256+'`',
        'Base: `'+base_sha+'`',
        ...(headSha?['Head: `'+headSha+'`']:[]),
        'Read the result: `dalan get '+id+'`',
      ];
      // A base that moved changes nothing about the head: it is still the verified commit. materializePatch adds the receipt line that
      // says the base advanced since verification.
      const buildDescription=(movedLines,headSha,atBase)=>[introduction,...(bridgeVerified?[]:[unverified]),...evidence(headSha,atBase),
        ...(movedLines??[]),publicationVerificationLine(got.report?.delegated_result?.verification)].join('\n\n');
      // W3-37: base_advance was frozen with the job at admission. It is read from the job and nowhere else, on every entry point;
      // a job with none (admitted before it was frozen) takes the conservative value.
      const baseAdvance=frozen?.base_advance??LEGACY_BASE_ADVANCE;
      // W3.3: the route is read again at the dispatch cut and must still be the one the job started on.
      const startRoute=publicationRouteReceipt(repo,{recordFile:routeRecordFile});
      Object.assign(result,await materializePatch({got,publisher,dir,temp,body,sha256:art.sha256,baseSha:base_sha,files:result.files,commitDate,
        repo,branch:decision.branch,ownerNarrowing,declaredEffect:intent,draft:decision.draft_pr&&!branchOnly,requireDraft:requireDraft&&!branchOnly,ledger,title,buildDescription,introduction,onlyNew:frozen?.publication_by===OWNER_SETTING,prBase:effectiveBase,baseAdvance,policyRevision:grant?.revision,
        qualification:startRoute,newOperation,budget,wait,recordPrepared,verifyW4,
        rememberCleanup:()=>{ cleanupPending=true; },recheck:async(phase='push')=>{
          const current=await budget.read(signal=>recheck({signal}));
          const after=phase==='pr' ? 'the branch was pushed, so it exists, but no draft pull request was opened' : 'nothing pushed';
          const currentPin=pinResult(current);
          if(current?.request_id!==id||current.status!=='finished'||current.revised_by||
             current.cancellation_requested===true||current.authority_revoked===true||
             !originalPin||!currentPin||!originalPin.every((value,index)=>value===currentPin[index])||
             (standingOnly && !completed(current))) {
            throw publicationError('selection','materialize result changed before publication; '+after);
          }
          const unproved=w4DisclosureGate(current,{inputRepo:repo,destinations:[repo],verify:verifyW4}).refusal;
          if(unproved) {
            const refusal=Object.assign(publicationError('authority',unproved+': publication authority is no longer verified; '+after),
              {local_code:unproved});
            throw phase==='pr'?refusal:refusedBeforeWrite(refusal,unproved);
          }
          if(receiptProblem(current)) {
            throw publicationError('selection','materialize check receipt changed before publication; '+after);
          }
          const currentlyWritable=current.assignment.execution_scope?writableScope(current.assignment):null;
          if(currentlyWritable && result.files.some(file=>!currentlyWritable(file,patchEditedFiles(body.toString('utf8'))))) {
            throw publicationError('selection','materialize scope changed before publication; '+after);
          }
          const currentGrant=readMaterializeGrant(grantFile);
          const nowRoute=publicationRouteReceipt(repo,{recordFile:routeRecordFile});
          if(barFor(currentGrant)?.code==='route_unqualified'||nowRoute.state!==startRoute.state||nowRoute.receipt_id!==startRoute.receipt_id) {
            const stopped=publicationError('authority','route_unqualified: the publication route is no longer the qualified one it started on; '+after);
            throw phase==='pr'?stopped:refusedBeforeWrite(stopped,'route_unqualified');
          }
          const currentDecision=materializeDecision(currentGrant,repo,id,current.publication_authority,draftRoute);
          if(!currentDecision.push && !(currentDecision.needs_approval && approve)) {
            throw publicationError('authority','materialize authority changed before publication ('+currentDecision.reason+(currentDecision.reason==='relationship_ended'?': '+adviceFor('relationship_ended').fix:'')+'); '+after);
          }
          if(decision.draft_pr && !currentDecision.draft_pr || barFor(currentGrant)) {
            throw publicationError('authority','materialize draft permission changed before publication; '+after);
          }
          // W3-06: the grant is the reviewed policy revision recorded at reserve. Any other revision, even one that still allows this, stops here.
          if(!sameRevision(grant?.revision,currentGrant?.revision)) {
            throw publicationError('authority','materialize policy revision changed before publication; '+after);
          }
        }}));
    }
    result.published=!!(result.pr_url||result.verified_head_sha);
    if(result.verified_head_sha) {
      // The binding later reads of the forge's checks use: this job's sealed patch became this exact head SHA.
      // A failed write is reported, never hidden, and never undoes the draft.
      try { recordPublication(grantFile,{request_id:id,repo,patch_sha256:art.sha256,branch:result.branch,pr_url:result.pr_url,head_sha:result.verified_head_sha,generation:result.generation,visibility:result.visibility,
        ...(result.base_moved?{base_moved:result.base_moved,...(result.stale?{stale:true}:{})}:{})}); }
      catch(error) { result.audit_error='could not write '+PUBLICATION_LOG+': '+error.message; }
    }
    return result;
  } catch(error) {
    failure=error;
    throw error;
  } finally {
    if(!cleanupPending) {
      try { fs.rmSync(temp,{recursive:true,force:true}); }
      catch { cleanupPending=true; }
    }
    if(cleanupPending) (failure??result).cleanup_pending=true;
  }
}

// Only a matching GitHub push URL is eligible. Match the exact path, not a substring
// or an arbitrary remote helper. Do not use an implicit push refspec or default remote.
// git@ALIAS:owner/repo is accepted when ssh resolves ALIAS to github.com.
function githubPushRepo(url, resolvesToGithub = () => false) {
  const ssh = /^git@github\.com:([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i.exec(url);
  const absolute = /^(?:https:\/\/github\.com|ssh:\/\/git@github\.com)\/([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i.exec(url);
  const aliased = /^git@([a-z0-9][a-z0-9_.-]*):([a-z0-9_.-]+\/[a-z0-9_.-]+)$/i.exec(url);
  const alias = aliased && aliased[1].toLowerCase() !== 'github.com' && resolvesToGithub(aliased[1]) ? aliased[2] : undefined;
  return (ssh?.[1] ?? absolute?.[1] ?? alias)?.replace(/\.git$/i, '').toLowerCase();
}

// The host a remote URL names, or null when it is a local path.
const remoteHost = url => (/^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]*@)?([^/:]+)/i.exec(url) ?? /^(?:[^@/\s]+@)?([^:/\s]+):/.exec(url))?.[1].toLowerCase() ?? null;

// Does `ssh -G ALIAS` resolve to github.com? A missing ssh or a timeout means no.
// Paths alone do not qualify how the outgoing tree represents them. Require
// exact raw entry evidence; this is a mode boundary, not a content/history scan.
function verifyPreparedEntries(changed, files) {
  const refuse=(capability)=>capability
    ? refusedBeforeWrite(publicationError('content_unqualified','materialize cannot publish '+(capability==='attributes'?'an':'a')+' '+capability+' entry; Dalan publishes regular files only, so the patch stays a patch'),'unsupported_entry:'+capability)
    : publicationError('content_unqualified','materialize needs complete regular-file tree evidence');
  const kind=mode=>mode==='160000'?'gitlink':mode==='120000'?'symlink':mode==='000000'||mode==='100644'||mode==='100755'?null:'mode';
  if(changed.error || changed.status!==0 || !Buffer.isBuffer(changed.stdout)) throw refuse();
  let records;
  try { records=decodePatchPathOutput(changed.stdout).split('\0'); }
  catch { throw refuse(); }
  if(records.pop()!=='' || !records.length || records.length%2!==0) throw refuse();

  const allowed=new Set(files), seen=new Set(), outgoing=new Set(), outgoingPaths=[];
  const regular=mode=>mode==='100644' || mode==='100755';
  const zero='0'.repeat(40);
  for(let i=0;i<records.length;i+=2) {
    const entry=/^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([AMD])$/u.exec(records[i]);
    const name=records[i+1];
    if(!entry || entry[0]!==records[i] || !name || seen.has(name)) throw refuse();
    const [,before,after,oldObject,newObject,status]=entry;
    // W3-21: a .gitattributes entry (added, changed or removed, in any directory) can make Git filter, convert or textconv the bytes
    // that were scanned, so such a delta is never published.
    if(name.split('/').pop()==='.gitattributes') throw refuse('attributes');
    const oldRegular=regular(before) && oldObject!==zero;
    const newRegular=regular(after) && newObject!==zero;
    const verified=status==='A' ? before==='000000' && oldObject===zero && newRegular
      : status==='D' ? oldRegular && after==='000000' && newObject===zero
      : oldRegular && newRegular && (before!==after || oldObject!==newObject);
    if(!verified) throw refuse(kind(before)??kind(after)??undefined);
    if(!allowed.has(name)) {
      throw publicationError('selection','materialize private index changed paths outside the sealed patch');
    }
    seen.add(name);
    if(status!=='D') { outgoing.add(newObject); outgoingPaths.push(name); }
  }
  return {objects:[...outgoing],paths:outgoingPaths};
}

// Narrow publication check: plain UTF-8 only, using the existing artifact
// scanner. The match, object bytes and path are never included in a refusal.
// A pass is not a claim about other encodings, formats, or reachable history.
function scanPublicationText(bytes, budget) {
  const refuse=()=>publicationError('content_unqualified','materialize publication text needs a qualified local scan');
  budget.remaining();
  const text=bytes.toString('utf8');
  if(!Buffer.from(text).equals(bytes) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(text)) {
    throw refuse();
  }
  let rule;
  try { rule=artifactSecretRule(bytes); }
  catch { throw refuse(); }
  if(rule!==null) throw refuse();
  budget.remaining();
}

const localObjectReadEnvironment=env=>({...env,GIT_NO_LAZY_FETCH:'1',GIT_ALLOW_PROTOCOL:''});

// A failed read is not proof that an object is absent. Both fail closed; only a
// successful read with unqualified content is a permanent content refusal.
function objectReadFailed(result) {
  if(result.error || result.status!==0)
    throw publicationError('object_read_failed','materialize local Git object read failed; try again after Git is available');
}

// Inspect the actual new-side blobs, not diff text or working-tree files. This
// rejects standard LFS declarations and scans these exact changed bytes only.
function verifyPreparedBlobs(worktree, objects, budget, env) {
  if(!objects.length) return;
  const refuse=()=>publicationError('content_unqualified','materialize needs bounded local prepared file bytes');
  const maxBytes=16*1024*1024;
  if(objects.length>4096) throw refuse();

  const input=Buffer.from(objects.join('\n')+'\n');
  const localRead=localObjectReadEnvironment(env);
  const localBatch=option=>{
    const result=budget.git(worktree,['cat-file',option],input,localRead,'buffer');
    objectReadFailed(result);
    if(!Buffer.isBuffer(result.stdout)) throw refuse();
    return result.stdout;
  };
  const metadata=localBatch('--batch-check').toString('latin1').split('\n');
  if(metadata.pop()!=='' || metadata.length!==objects.length) throw refuse();
  let total=0;
  const sizes=metadata.map((row,i)=>{
    const match=/^([a-f0-9]{40}) blob (0|[1-9][0-9]*)$/u.exec(row);
    if(!match || match[1]!==objects[i]) throw refuse();
    const size=Number(match[2]);
    if(!Number.isSafeInteger(size) || size>maxBytes-total) throw refuse();
    total+=size;
    return size;
  });

  const bytes=localBatch('--batch');
  const lfs=Buffer.from('version https://git-lfs.github.com/spec/v1');
  let offset=0;
  for(let i=0;i<objects.length;i++) {
    const header=Buffer.from(metadata[i]+'\n');
    if(!bytes.subarray(offset,offset+header.length).equals(header)) throw refuse();
    offset+=header.length;
    const blob=bytes.subarray(offset,offset+sizes[i]);
    if(blob.length!==sizes[i] || bytes[offset+sizes[i]]!==10) throw refuse();
    offset+=sizes[i]+1;
    if(createHash('sha1').update('blob '+blob.length+'\0').update(blob).digest('hex')!==objects[i]) throw refuse();
    if(blob.subarray(0,lfs.length).equals(lfs) &&
       (blob.length===lfs.length || blob[lfs.length]===10 || blob[lfs.length]===13)) {
      throw refusedBeforeWrite(publicationError('content_unqualified','materialize cannot qualify a Git LFS pointer'),'unsupported_entry:lfs');
    }
    scanPublicationText(blob,budget);
  }
  if(offset!==bytes.length) throw refuse();
}

// W3-27: every object this push would newly disclose, enumerated from the Git object graph (not from the changed-path list):
// `rev-list --objects HEAD --not BASE`. Each is checked: the commit is the one verifyPreparedCommit read, every new tree's entry names
// get the path scan, and every new blob not already scanned (`expectedBlobs`) gets the same LFS and secret scan as a changed blob.
// Anything of another kind, or anything that cannot be read, is content_unqualified.
export function verifyDisclosedObjects(worktree,{head,parent,expectedBlobs,budget,env}) {
  const refuse=()=>publicationError('content_unqualified','materialize cannot qualify every object this push would disclose');
  const local=localObjectReadEnvironment(env);
  const listed=budget.git(worktree,['rev-list','--objects',head,'--not',parent],undefined,local);
  objectReadFailed(listed);
  if(typeof listed.stdout!=='string') throw refuse();
  const ids=[];
  for(const line of listed.stdout.split('\n')) {
    if(!line) continue;
    const id=/^([a-f0-9]{40})(?: |$)/u.exec(line)?.[1];
    if(!id) throw refuse();
    ids.push(id);
  }
  if(ids.length>8192 || new Set(ids).size!==ids.length) throw refuse();
  const checked=budget.git(worktree,['cat-file','--batch-check'],Buffer.from(ids.join('\n')+'\n'),local,'buffer');
  objectReadFailed(checked);
  if(!Buffer.isBuffer(checked.stdout)) throw refuse();
  const rows=checked.stdout.toString('latin1').split('\n');
  if(rows.pop()!=='' || rows.length!==ids.length) throw refuse();
  const known=new Set(expectedBlobs), extraBlobs=[];
  rows.forEach((row,i)=>{
    const match=/^([a-f0-9]{40}) (commit|tree|blob) (0|[1-9][0-9]*)$/u.exec(row);
    if(!match || match[1]!==ids[i]) throw refuse();
    if(match[2]==='commit') {
      if(ids[i]!==head) throw refuse();
    } else if(match[2]==='tree') {
      const names=budget.git(worktree,['ls-tree','-z','--name-only',ids[i]],undefined,local,'buffer');
      objectReadFailed(names);
      if(!Buffer.isBuffer(names.stdout)) throw refuse();
      const entries=names.stdout.toString('latin1').split('\0');
      if(entries.pop()!=='') throw refuse();
      for(let at=0,n=0;n<entries.length;n++) {
        const length=Buffer.byteLength(entries[n],'latin1');
        scanPublicationText(names.stdout.subarray(at,at+length),budget);
        at+=length+1;
      }
    } else if(!known.has(ids[i])) extraBlobs.push(ids[i]);
  });
  if(!ids.includes(head)) throw refuse();
  verifyPreparedBlobs(worktree,extraBlobs,budget,env);
  const closure_sha256=createHash('sha256').update(JSON.stringify([...rows].sort())).digest('hex');
  return {objects:ids.length,extra_blobs:extraBlobs.length,closure_sha256};
}

// The owner check names the complete Git tree and parent, not just a patch digest.
export function preparedCandidateProblem(expected,{tree,parent}) {
  if(!expected||!/^[a-f0-9]{40}$/.test(expected.base_sha??'')||expected.base_sha!==parent)
    return 'verified_candidate_parent_mismatch';
  if(!/^[a-f0-9]{40}$/.test(expected.git_tree??'')||expected.git_tree!==tree)
    return 'verified_candidate_tree_mismatch';
  return null;
}

// Validate the exact object the private index produced. The reported tree and
// parent are not enough: the commit can also carry different identity, text or
// headers. This uses the publisher login's identity, not an enrolled signer.
function verifyPreparedCommit(worktree,{head,tree,parent,title,introduction,env,budget}) {
  const identity=role=>env['GIT_'+role+'_NAME']+' <'+env['GIT_'+role+'_EMAIL']+'> '+env['GIT_'+role+'_DATE'];
  const expected=Buffer.from([
    'tree '+tree,'parent '+parent,'author '+identity('AUTHOR'),'committer '+identity('COMMITTER'),
    '',title,'',introduction,'',
  ].join('\n'));
  const read=budget.git(worktree,['cat-file','commit',head],undefined,localObjectReadEnvironment(env),'buffer');
  if(read.error || read.status!==0 || !Buffer.isBuffer(read.stdout) || !read.stdout.equals(expected) ||
     createHash('sha1').update('commit '+expected.length+'\0').update(expected).digest('hex')!==head) {
    throw publicationError('selection','materialize prepared commit bytes do not match the selected unsigned commit');
  }
  scanPublicationText(read.stdout,budget);
  // The digest of exactly what leaves: the whole commit object, which names its tree, parent, author, committer and message.
  return {oid:head,tree_oid:tree,parent_oid:parent,bytes_base64:read.stdout.toString('base64'),
    sha256:createHash('sha256').update(read.stdout).digest('hex')};
}

async function materializePatch({got=null, ownerNarrowing=null, declaredEffect=null, publisher, dir, temp, body, sha256, baseSha, files, commitDate, repo, branch, title, buildDescription, introduction, recheck, onlyNew=false, prBase, baseAdvance, policyRevision=null, qualification=null, newOperation=false, draft=false, requireDraft=false, ledger=null, budget, wait, verifyW4=null, rememberCleanup, recordPrepared}) {
  if(typeof dir!=='string' || !path.isAbsolute(dir)) throw new Error('materialize requires a checkout directory');
  // `branch` arrives as the legacy name dalan/<request id>; the branch published is named below, once the commit it holds exists.
  const legacyBranch = branch;
  let ref = 'refs/heads/' + branch;
  let draftRefused=null;
  if (!materializeRepo.test(repo) || !/^dalan\/[-\w]{8,128}$/.test(branch) || !/^[a-f0-9]{40}$/.test(baseSha)) {
    throw new Error('materialize needs a pinned GitHub repo and a scoped branch');
  }
  const scanEpoch=artifactSecretRuleEpoch();
  const requireCurrentScan=()=>{
    if(artifactSecretRuleEpoch()!==scanEpoch) {
      throw publicationError('content_unqualified','materialize local scan policy changed before publication');
    }
  };
  if(!BASE_ADVANCE.includes(baseAdvance)) throw new Error('materialize: base_advance must be allow_same_ref, archive_only or refuse');
  let description=buildDescription(null);
  for(const field of [title,introduction,description]) scanPublicationText(Buffer.from(field),budget);
  const run = (program, cwd, args, label, cleanup, env, onStarted) => {
    const r = spawnSync(program, args, {cwd, ...(env?{env}:{}), encoding:'utf8', maxBuffer:1024*1024, timeout:Math.min(10000,budget.remaining(cleanup)), killSignal:'SIGKILL'});
    if(r.pid > 0) onStarted?.();
    if(r.error?.code==='ETIMEDOUT') throw publicationError('deadline','materialize: '+label+' could not run (timed out)',r.error);
    if(r.error || r.status!==0) {
      // Say what git or gh said. Redact first, so a cut cannot split a secret.
      const said=redactSinkText(String(r.stderr??'').trim()).replace(/\s+/g,' ').slice(-600);
      throw new Error('materialize: '+label+' failed'+(r.status==null?'':' (exit '+r.status+')')+(said?': '+said:''));
    }
    return r.stdout.trim();
  };
  const gitBinary=publisherExecutable(process.env.DALAN_GIT,'git'), ghBinary=publisherExecutable(process.env.DALAN_GH,'gh');
  const privateEnv={...gitEnv(publisherProcessEnv(temp)),DALAN_GIT:gitBinary};
  const gitCmd = (cwd, args, label, cleanup, githubAuth=false) => run(gitBinary,cwd,['-c','core.hooksPath=/dev/null', ...args],label,cleanup,githubAuth?publisherGitEnv(publisher,{},ghBinary):privateEnv);
  delete privateEnv.GIT_ASKPASS;
  privateEnv.GIT_TERMINAL_PROMPT='0';
  privateEnv.GIT_NO_REPLACE_OBJECTS='1';
  const prepGit=(cwd,args,label,cleanup,env=privateEnv)=>run(gitBinary,cwd,
    ['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',...args],label,cleanup,env);
  // Author and committer are the publisher login's (publisher.json principal); the checkout's own identity is never read.
  const publisherIdentity=()=>{
    const env=publisherCommitIdentity(publisher,commitDate??undefined);
    if(!env) throw prerequisiteError('git_identity_missing','the publisher attestation names no usable commit identity (principal or commit_email); nothing pushed',
      'repair publisher.json: principal must be the publisher GitHub login, and commit_email, if present, one plain email address');
    return {...privateEnv,...env};
  };
  const ghRepo = 'github.com/' + repo;
  const ghCmd = (args, label, onStarted) => run(ghBinary,temp,args,label,undefined,publisherGhEnv(publisher),onStarted);
  // The target as Dalan first read it, and each later read of it (v3:445, v3:471, v3:574). Before the push a bad read refuses with nothing
  // written; after it, the branch exists and only the draft is withheld.
  let target=null;
  const checkTarget=(phase,requireExistingBranch=false)=>{
    let read;
    try { read=readPublicationTarget(ghCmd,{repo,branch}); }
    catch(error) {
      if(error.publicationCode) throw error;
      read={problem:{code:'namespace_unavailable',detail:String(error.message).slice(0,240)}};
    }
    const problem=judgeTarget(read,{baseline:target,principal:publisher.attestation.principal,requireEnforceableAudience:true,requireExistingBranch});
    if(problem) {
      if(phase==='pr') throw Object.assign(publicationError('authority','materialize: '+problem.code+': '+problem.detail+'; the branch was pushed, so it exists, but no draft pull request was opened'),{local_code:problem.code});
      throw grantError(problem.code,problem.detail+'; nothing pushed');
    }
    target??=read;
    return read;
  };
  // Require a real checkout, including when it is a linked worktree.
  gitCmd(dir,['rev-parse','--show-toplevel'],'verify checkout');
  {
    const format=spawnSync(gitBinary,['rev-parse','--show-object-format'],{cwd:dir,env:privateEnv,encoding:'utf8',timeout:Math.min(10000,budget.remaining())});
    if(format.status===0 && format.stdout.trim() && format.stdout.trim()!=='sha1') {
      throw prerequisiteError('unsupported_object_format','this checkout uses '+format.stdout.trim()+' object names, and Dalan publishes SHA-1 repositories only; nothing pushed',
        'apply the patch with dalan apply '+branch.slice('dalan/'.length)+' --dir '+shellWord(dir)+' and push it yourself');
    }
  }
  const id = branch.slice('dalan/'.length), urls = new Map(), found = [];
  // Only literal local URLs are hints. Includes, rewrites and SSH alias
  // expansion cannot make another repository look like the enrolled one.
  const remotes=budget.git(dir,['config','--local','--no-includes','--null','--get-regexp','^remote\\..*\\.(url|pushurl)$'],
    undefined,privateEnv);
  if(remotes.error||![0,1].includes(remotes.status))throw grantError('push_remote_unavailable','literal checkout remote metadata could not be read');
  const literal=new Map();
  for(const record of (remotes.stdout??'').split('\0').filter(Boolean)) {
    const entry=/^remote\.([A-Za-z0-9_.-]{1,128})\.(url|pushurl)\n([^\u0000-\u001f\u007f]{1,2048})$/u.exec(record);
    if(!entry)throw grantError('push_remote_unavailable','literal checkout remote metadata was not understood');
    const [,remote,type,value]=entry;
    if(!literal.has(remote))literal.set(remote,{url:[],pushurl:[]});
    literal.get(remote)[type].push(value);
  }
  for(const [remote,parts] of literal) {
    const values=parts.pushurl.length?parts.pushurl:parts.url;
    found.push({remote,values});
    if(values.length===1&&githubPushRepo(values[0])===repo.toLowerCase())urls.set(remote,values[0]);
  }
  // R-05: gate every real destination before any write: the publisher push URL the branch actually goes to and
  // the repository `gh pr create --repo` opens the draft against (ghRepo is both its base and head repo); binding
  // and intent repos are added by the assertW4 callers below. A checkout remote is not a destination: remotes are
  // read only to check one push URL matches this repository, so they keep their prerequisite errors below.
  const destinations=[githubPushRepo(publisherRemote(repo)), ghRepo.slice('github.com/'.length)];
  const assertW4=(extra=[],phase='push')=>{
    if(!w4DisclosureGate(got,{inputRepo:repo,destinations:[...destinations,...extra],verify:verifyW4}).refusal) return;
    const detail='this job has no qualified W4 publication class for the exact source and destination';
    throw phase==='pr'?Object.assign(publicationError('authority','materialize: w4_class_missing: '+detail+'; the branch was pushed, so it exists, but no draft pull request was opened'),{local_code:'w4_class_missing'})
      :grantError('w4_class_missing',detail+'; nothing pushed');
  };
  assertW4();
  if (urls.size !== 1) {
    const seen = found.length ? found.map(({remote,values})=>remote+' ('+values.length+' literal URL'+(values.length===1?'':'s')+')').join(', ') : 'none';
    const hosts = found.flatMap(({values})=>values.map(remoteHost)).filter(Boolean);
    const target = shellWord(dir), github = 'git@github.com:'+repo+'.git';
    if (urls.size > 1) {
      throw prerequisiteError('push_remote_ambiguous','materialize requires one matching GitHub push URL for '+repo+', but '+[...urls.keys()].join(', ')+' all match; remotes: '+redactSinkText(seen),
        'remove or repoint all but one: git -C '+target+' remote remove NAME');
    }
    const name_ = repo.toLowerCase().split('/')[1];
    const forks = found.flatMap(({values})=>values.map(url=>githubPushRepo(url))).filter(other=>other && other!==repo.toLowerCase() && other.split('/')[1]===name_);
    if (forks.length) {
      throw prerequisiteError('unsupported_fork','this checkout pushes to '+[...new Set(forks)].join(', ')+', a fork of '+repo+', and Dalan publishes only to the repository the work was for; nothing pushed',
        'apply the patch with dalan apply '+id+' --dir '+target+' and push it to your fork yourself');
    }
    // A dotted host that is not GitHub is another forge. A bare name is an ssh alias, which only needs its URL fixed.
    if (hosts.some(host=>host.includes('.')) && !hosts.includes('github.com')) {
      throw prerequisiteError('forge_unsupported','Dalan publishes to GitHub only; the remotes found are '+redactSinkText(seen),
        'apply the patch with dalan apply '+id+' --dir '+target+' and push it yourself','unsupported_host');
    }
    const name = found.some(({remote})=>remote==='origin') || !found.length ? 'origin' : found[0].remote;
    throw prerequisiteError('no_push_remote','materialize requires one matching GitHub push URL for '+repo+'; remotes found: '+redactSinkText(seen),
      found.length ? 'git -C '+target+' remote set-url --push '+name+' '+github : 'git -C '+target+' remote add origin '+github);
  }
  // Check what the publish needs before anything is pushed: a GitHub CLI that is signed in, and a commit identity.
  const readLoginCount=()=>{
    const gh = spawnSync(ghBinary,['auth','status','--hostname','github.com'],{cwd:temp,env:publisherGhEnv(publisher),encoding:'utf8',
      timeout:Math.min(10000,budget.remaining()),killSignal:'SIGKILL'});
    if(gh.error?.code==='ENOENT') throw prerequisiteError('gh_missing','the GitHub CLI (gh) was not found','install the GitHub CLI (https://cli.github.com), then sign the publisher login in: GH_CONFIG_DIR='+shellWord(publisher.dir)+' gh auth login --insecure-storage --with-token < TOKEN_FILE');
    if(gh.error?.code==='ETIMEDOUT') throw publicationError('deadline','materialize: gh auth status could not run (timed out)',gh.error);
    if(gh.error || gh.status!==0) {
      const said=redactSinkText(String(gh.stderr??'').trim()).replace(/\s+/g,' ').slice(-600);
      throw prerequisiteError('gh_not_signed_in','the dedicated publisher login is not signed in to github.com'+(said?' ('+said+')':''),'sign the publisher login in again: GH_CONFIG_DIR='+shellWord(publisher.dir)+' gh auth login --insecure-storage --with-token < TOKEN_FILE');
    }
    return ghLoginCount([gh.stdout??'',gh.stderr??''].join('\n'));
  };
  {
    const loginCount=readLoginCount();
    // v3:476 amendment: a draft needs one owner service and ONE gh login. Without that proof, publish the branch only (or refuse a required draft).
    if(draft && loginCount!==1) {
      if(requireDraft) throw prerequisiteError('draft_route_unfenced','gh did not prove exactly one github.com login, so the draft route is not fenced (v3:476); nothing pushed',
        'verify the dedicated gh configuration reports only the owner\'s github.com account, or publish the branch only');
      draft=false; draftRefused='draft_route_unfenced';
    }
    publisherIdentity();
  }
  // The checkout's own remote only proves it is a clone of this repository. Every network step reaches GitHub over HTTPS with the
  // publisher login, so a url.insteadOf to ssh or an ssh key can never stand in for it.
  const remote = publisherRemote(repo);
  const warnings=[];
  // The durable record of this publication (v3 W3.3). Reserve is the one call that gates a write: no positive reply, no send. Settling and
  // observing after a send are evidence only; a lost reply there is kept as a warning and read back later, never retried as a write.
  let operation=null, intent=null;
  const ledgerCall=async(action,payload)=>budget.read(signal=>ledger[action]({...payload,...(action==='reserve'?intent:{op_id:operation})},{signal}));
  const reserveWrite=async stage=>{
    let reply;
    try { reply=await ledgerCall('reserve',{stage}); }
    catch(error) {
      const unconfirmed=Object.assign(publicationError('ledger_unconfirmed','materialize could not confirm the publication record, so nothing was sent for the '+stage+' ('+String(error.message).slice(0,200)+')',error),{local_code:'ledger_unconfirmed'});
      throw stage==='branch'?refusedBeforeWrite(unconfirmed,'ledger_unconfirmed'):unconfirmed;
    }
    if(reply?.ok!==true) throw ledgerRefusal(reply,stage);
    operation=reply.op.op_id;
    claimEpoch=reply.epoch;
    return reply.claim;
  };
  // W3-48: immediately before the send, the claim must still be the current one at the epoch it was granted. Stale sends nothing.
  let claimEpoch=null;
  const recheckClaim=async(stage,claim)=>{
    let reply;
    try { reply=await ledgerCall('check',{claim,epoch:claimEpoch}); }
    catch(error) {
      const unconfirmed=Object.assign(publicationError('ledger_unconfirmed','materialize could not recheck the publication record, so nothing was sent for the '+stage+' ('+String(error.message).slice(0,200)+')',error),{local_code:'ledger_unconfirmed'});
      throw stage==='branch'?refusedBeforeWrite(unconfirmed,'ledger_unconfirmed'):unconfirmed;
    }
    if(reply?.ok!==true) throw ledgerRefusal(reply,stage);
  };
  const evidence=async(action,payload)=>{
    if(!ledger||typeof ledger[action]!=='function') return null;
    try { return await ledgerCall(action,payload); }
    catch(error) { warnings.push('the publication record could not take '+action+' ('+String(error.message).slice(0,120)+'); it will be read back later'); return null; }
  };
  // M-048 (v3:577): the pull request base is the branch the job, the owner or the steward named; the pinned base must already be part of
  // it. The repository's default branch is never read: it can change between two runs. No named base is no binding, and nothing is written.
  if(!prBase) throw refusedBeforeWrite(Object.assign(new Error('materialize: no base branch is named for this job, and the repository\'s default branch is never used; nothing pushed'),{local_code:'publication_binding_unavailable'}),'publication_binding_unavailable');
  const targetBase = prBase;
  if(targetBase===branch) throw new Error('materialize cannot target its own branch for a push');
  gitCmd(dir,['check-ref-format','refs/heads/'+targetBase],'verify pull request base branch');
  // Where the target branch is now. A base that is still its tip, or an ancestor of it, is fine; anything else is refused. The branch is
  // fetched into a private ref and read there, so the clone's FETCH_HEAD is left as the owner had it.
  // A base commit that is missing is told apart from one that is not on the branch: only the second is the job's fault.
  const unavailable=reason=>Object.assign(new Error(`materialize: ${reason}; try again later`),{local_code:'base_commit_unavailable'});
  const observeTarget=()=>{
  let targetTip=null, moved=null;
  {
      if(!haveBase()) throw unavailable(`the job's base commit ${baseSha.slice(0,12)} could not be fetched from ${ghRepo}`);
      const privateRef=`refs/dalan/materialize-base/${process.pid}-${randomBytes(6).toString('hex')}`;
      let verdict, failure;
      try {
        try { gitCmd(prepRepo,['fetch','--no-tags','--no-write-fetch-head',remote,`+refs/heads/${targetBase}:${privateRef}`],'fetch the target branch',undefined,true); }
        catch(error) { if(error.publicationCode) throw error; throw unavailable(`the ${targetBase} branch of ${ghRepo} could not be fetched`); }
        targetTip=prepGit(prepRepo,['rev-parse','--verify',privateRef+'^{commit}'],'read the target branch tip');
        verdict=budget.git(prepRepo,['merge-base','--is-ancestor',baseSha,privateRef],undefined,privateEnv).status;
        if(verdict===0 && targetTip!==baseSha) {
          const behind=Number(prepGit(prepRepo,['rev-list','--count',baseSha+'..'+targetTip],'count commits behind the target branch'));
          moved={original_base:baseSha,observed_tip:targetTip,commits_behind:Number.isSafeInteger(behind)?behind:0,branch:targetBase};
        }
      } catch(error) { failure=error; }
      // Removed with the same hardened git as every other step here (no hooks, no fsmonitor, no inherited GIT_DIR). A ref that stays is
      // reported, not hidden.
      try { prepGit(prepRepo,['update-ref','-d',privateRef],'remove the private base ref',true); }
      catch(error) { warnings.push(`the private ref ${privateRef} could not be removed (${String(error.message).slice(0,150)}); delete it with git update-ref -d`); }
      if(failure) { if(warnings.length) failure.warnings=warnings; throw failure; }
      const withWarnings=error=>{ if(warnings.length) error.warnings=warnings; return error; };
      if(verdict===1) throw withWarnings(Object.assign(new Error(`materialize: the job's base commit ${baseSha.slice(0,12)} is not part of the ${targetBase} branch of ${ghRepo}, so a pull request into ${targetBase} would carry unrelated history. Pin the job to a commit on ${targetBase}, or name the branch the job was made on with --base BRANCH (pr_base in steward.json)`),{local_code:'base_not_on_pr_base'}));
      if(verdict!==0) throw withWarnings(unavailable(`git could not compare the job's base commit with the ${targetBase} branch of ${ghRepo}`));
  }
  if(moved && baseAdvance==='refuse') {
    throw Object.assign(new Error(`materialize: the ${targetBase} branch of ${ghRepo} moved ${moved.commits_behind} commit${moved.commits_behind===1?'':'s'} past the job's base commit ${baseSha.slice(0,12)}, and this repository's base_advance is "refuse"; nothing was pushed`),{local_code:'base_moved_refused',base_moved:moved});
  }
  return moved;
  };
  // W3-21: all preparation git (target reads, the private index, the commit, the push) runs in a private bare repository in the temp
  // folder. It borrows the checkout's objects through objects/info/alternates (and a copy of its shallow file) and nothing else, so the
  // checkout's .git/config, info/attributes and hooks are never read and its refs are never written.
  const prepRepo = path.join(temp,'prep.git');
  {
    prepGit(temp,['init','--quiet','--bare','--template=','--object-format=sha1',prepRepo],'create private preparation repository');
    const place=name=>prepGit(dir,['rev-parse','--path-format=absolute','--git-path',name],'locate checkout '+name);
    fs.mkdirSync(path.join(prepRepo,'objects','info'),{recursive:true});
    fs.writeFileSync(path.join(prepRepo,'objects','info','alternates'),place('objects')+'\n');
    const shallow=place('shallow');
    if(fs.existsSync(shallow)) fs.copyFileSync(shallow,path.join(prepRepo,'shallow'));
  }
  // M-019 (v3:583): a missing pinned base is fetched into this private repository, like the target branch, never inside the checkout,
  // whose .git/config (a proxy, http.sslVerify, http.extraHeader, url rewrites) would otherwise apply to a fetch made with the publisher
  // login. Only from the already matched push URL; its objects land in prep.git, and the checkout and its FETCH_HEAD stay the owner's.
  const haveBase=()=>budget.git(prepRepo,['cat-file','-e',baseSha+'^{commit}'],undefined,privateEnv).status===0;
  if(!haveBase()) {
    try { gitCmd(prepRepo,['fetch','--no-tags','--no-write-fetch-head',remote,baseSha],'fetch pinned base commit',undefined,true); }
    catch(error) { if(error.publicationCode) throw error; }
  }
  // Does the job's base commit have this file or folder? One question too many counts as no. A git that fails stops
  // the publication: the commit is known to be here, and a "no" by accident would give the next run another text than this one stored.
  const asked=new Map();
  const baseHas=name=>{
    if(!asked.has(name)) {
      if(asked.size>=100) return false;
      asked.set(name,name!==''&&gitCmd(prepRepo,['--literal-pathspecs','ls-tree','-z','--full-tree','--name-only',baseSha,'--',name],'look for a file at the base commit')===name+'\0');
    }
    return asked.get(name);
  };
  // Does the target branch, or the head of an open pull request, already hold this change? It does when merging the change into it leaves
  // its tree as it is, whatever commit brought it there. Only the 100 newest open pull requests are looked at.
  const changeAlreadyThere=head=>{
    const holds=commit=>{
      const merged=budget.git(prepRepo,['merge-tree','--write-tree','--no-messages',commit,head],undefined,privateEnv);
      return !merged.error && merged.status===0 && merged.stdout.trim()===prepGit(prepRepo,['rev-parse',commit+'^{tree}'],'read the tree to compare');
    };
    if(moved && holds(moved.observed_tip)) return 'already_on_target';
    const scratch='refs/dalan/open-pulls/';
    try {
      const pulls=JSON.parse(ghCmd(['pr','list','--repo',ghRepo,'--state','open','--limit','100','--json','number,headRefOid'],'list open pull requests'))
        .filter(pull=>Number.isSafeInteger(pull?.number)&&pull.number>0&&/^[a-f0-9]{40}$/.test(pull.headRefOid??''));
      if(pulls.length) gitCmd(prepRepo,['fetch','--no-tags','--no-write-fetch-head',remote,...pulls.map(({number})=>'+refs/pull/'+number+'/head:'+scratch+number)],'fetch the open pull requests',undefined,true);
      return pulls.some(({number})=>holds(scratch+number))?'already_in_pull_request':null;
    } catch(error) {
      if(error.publicationCode==='deadline') throw error;
      throw grantError('open_pulls_unread','the open pull requests of '+ghRepo+' could not be read ('+String(error.message).slice(0,200)+'); nothing pushed');
    }
  };
  // The named base needs its commit and its branch before anything is built.
  let moved = observeTarget();
  const worktree = path.join(temp,'checkout');
  // The receipt survives a failed removal. It names only this checkout and its linked worktree.
  fs.writeFileSync(path.join(temp,'cleanup.json'),JSON.stringify({checkout:dir,worktree}),{mode:0o600,flag:'wx'});
  let branchState, draftAttempted = false;
  let initialBranchReadback = 'not_observed', finalBranchReadback = 'not_observed';
  let draftReadback = 'not_observed';
  try {
    if(createHash('sha256').update(body).digest('hex')!==sha256) {
      throw publicationError('selection','materialize sealed patch changed during preparation');
    }
    const commitEnv=publisherIdentity();
    // No checkout means no checkout filters and no unrelated worktree files to stage.
    // Build the one commit this publication pushes: the sealed patch applied as written in a private index on the job's own base,
    // checked and committed. A moved base never changes this commit.
    const prepare=parentSha=>{
    prepGit(prepRepo,['worktree','add','--detach','--no-checkout',worktree,parentSha],'create no-checkout detached worktree');
    prepGit(worktree,['read-tree',parentSha],'seed private index from the parent commit');
    const applyArgs=['-c','apply.ignoreWhitespace=no','apply','--cached','--whitespace=nowarn'];
    for(const phase of [['--check'],[]]) {
      const applied=budget.git(worktree,[...applyArgs,...phase,'-'],body,privateEnv);
      if(applied.error || applied.status!==0) throw publicationError('selection','materialize sealed patch could not be prepared in the private index');
    }
    const baseTree=prepGit(worktree,['rev-parse',parentSha+'^{tree}'],'read parent tree');
    const preparedTree=prepGit(worktree,['write-tree'],'read prepared private index tree');
    if(/^[a-f0-9]{40}$/.test(baseTree) && preparedTree===baseTree) {
      throw Object.assign(publicationError('selection','materialize: the patch changes nothing on its base, so nothing was pushed (no_change)'),
        {outcome:'no_change',refusal:'no_change',patch_available:true});
    }
    if(!/^[a-f0-9]{40}$/.test(baseTree) || !/^[a-f0-9]{40}$/.test(preparedTree)) {
      throw publicationError('selection','materialize private index did not produce a changed tree');
    }
    const changed=budget.git(worktree,['diff-tree','-r','--raw','--no-abbrev','-z','--no-renames',
      '--ignore-submodules=none','--no-ext-diff','--no-textconv','--no-relative',baseTree,preparedTree],
      undefined,privateEnv,'buffer');
    const prepared=verifyPreparedEntries(changed,files);
    if(prepared.paths.length>4096 || prepared.paths.reduce((n,name)=>n+Buffer.byteLength(name),0)>512*1024) {
      throw publicationError('content_unqualified','materialize path scan exceeds its local budget');
    }
    for(const name of prepared.paths) scanPublicationText(Buffer.from(name),budget);
    verifyPreparedBlobs(worktree,prepared.objects,budget,privateEnv);
    const candidateProblem=preparedCandidateProblem(got?.report?.delegated_result?.candidate,{tree:preparedTree,parent:parentSha});
    if(candidateProblem)throw grantError(candidateProblem,'the isolated preparation is not the candidate the owner verified');
    prepGit(worktree,['-c','i18n.commitEncoding=UTF-8','commit','--no-gpg-sign','--cleanup=verbatim','-m',title,'-m',introduction],
      'commit private index with the publisher identity',
      undefined,commitEnv);
    const [preparedHead,parent,committedTree,...preparedExtra]=prepGit(worktree,['show','-s','--format=%H %P %T','HEAD'],
      'read exact prepared commit').split(/\s+/u);
    if(!/^[a-f0-9]{40}$/.test(preparedHead) || parent!==parentSha || committedTree!==preparedTree || preparedExtra.length) {
      throw publicationError('selection','materialize commit no longer matches the prepared parent and tree');
    }
    const preparedObject=verifyPreparedCommit(worktree,{head:preparedHead,tree:preparedTree,parent:parentSha,title,introduction,env:commitEnv,budget});
    const outgoingDigest=preparedObject.sha256;
    const closure=()=>verifyDisclosedObjects(worktree,{head:preparedHead,parent:parentSha,expectedBlobs:[],budget,env:privateEnv});
    const {closure_sha256}=closure();
    const recheckOutgoing=()=>{
      requireCurrentScan();
      if(verifyPreparedCommit(worktree,{head:preparedHead,tree:preparedTree,parent:parentSha,title,introduction,env:commitEnv,budget}).sha256!==outgoingDigest||
         closure().closure_sha256!==closure_sha256)
        throw publicationError('content_unqualified','materialize outgoing content changed before publication');
    };
    return {preparedHead,preparedTree,preparedObject,outgoingDigest,closure_sha256,recheckOutgoing};
    };
    const {preparedHead,preparedTree,preparedObject,outgoingDigest,closure_sha256,recheckOutgoing}=prepare(baseSha);
    // A moved base keeps the original verified commit (v3:479 allow_same_ref: "It is not a rebase"). archive_only keeps it too, as a
    // branch only, recorded stale; a request that needs a draft is refused before any write rather than turned into that archive.
    let stale=false;
    if(moved && baseAdvance==='archive_only') {
      if(draft && requireDraft) {
        throw Object.assign(new Error(`materialize: the ${moved.branch} branch moved past the job's base commit ${baseSha.slice(0,12)}, this repository's base_advance is "archive_only", and this request needs a draft; nothing was pushed`),{local_code:'base_moved_archive_only',base_moved:moved});
      }
      draft=false; stale=true;
    }
    // The branch is named for what it holds: this change, on this base, as this publication of the job (publication-ref).
    const [namespace,name]=repo.toLowerCase().split('/');
    let named, refFields, link=null, unresolved=null, differs=null;
    const selectedEffect=draft||requireDraft?'draft':'branch';
    const fieldsFor=generation=>[namespace,'github.com',namespace,name,namespace,name,'refs/heads/'+targetBase,baseSha,id,generation,preparedHead];
    try {
      // M-140 (v3:571, v3:594): the generation is the ledger's, never a count in a local log that a lost write or another home resets: the
      // first intent of a job is 1, an earlier intent that is this very intent keeps its number, and a new one takes the next free number.
      refFields=fieldsFor(1);
      named=encodePublicationRef(refFields);
      // W3-18: a later owner selection (another --base, or branch-only for a draft) is a new intent under the next free number, linked to the
      // earlier one. An earlier intent of this job that is this very intent is adopted, so the ledger's own state rules apply and nothing is
      // minted again. A new one is made only when every earlier intent is resolved. The earlier ones are only read.
      // M-218 (v3:609): --new-operation is the owner's explicit choice of a separate publication (after abandon_with_tombstone, say): it adopts
      // nothing and links a new intent to the latest one. Without it, a different commit on the same base and effect is never a silent second branch.
      if(ledger&&typeof ledger.peek==='function'&&declaredEffect) {
        // Every earlier generation, to the first absent number: a cap would mint a number that already exists (R-002). Each read is bounded by
        // the publication budget, and generations are numbered without gaps. The scan itself is bounded, though: at most
        // MAX_PUBLICATION_GENERATION_SCAN generations, and never more than the remaining budget can pay for at 10 ms a
        // read (floor 32, so a nearly spent budget still scans a little). Past the bound it refuses by name before any
        // write instead of minting a taken number or exhausting the budget on sequential reads.
        const generationScanBound=Math.max(32,Math.min(MAX_PUBLICATION_GENERATION_SCAN,Math.floor(budget.remaining()/10)||0));
        const earlier=[];
        for(let n=1;;n++) {
          if(n>generationScanBound) throw refusedBeforeWrite(Object.assign(publicationError('ledger_refused',
            'materialize: this job already has '+generationScanBound+' earlier publication generations, so the next free generation was not scanned for and nothing was sent'),
            {local_code:'earlier_publication_scan_exceeded'}),'earlier_publication_scan_exceeded');
          const reply=await budget.read(signal=>ledger.peek({op_id:publicationOperationId(id,n)},{signal}));
          if(!reply?.op) break;
          earlier.push(reply.op);
        }
        if(earlier.length) {
          // The newest selection on this base governs it; an older draft must not be revived after a branch-only selection.
          const sameBase=earlier.findLast(op=>op.intent_fields?.[6]==='refs/heads/'+targetBase&&op.intent_fields?.[7]===baseSha);
          const from=(!newOperation&&sameBase)||earlier.at(-1);
          const gateEarlier=op=>assertW4([op.binding==null?op.repo:op.binding.repo_name_at_reserve,
            ...(Array.isArray(op.intent_fields)?[op.intent_fields[2]+'/'+op.intent_fields[3],op.intent_fields[4]+'/'+op.intent_fields[5]]:[undefined,undefined])]);
          const exact=sameBase&&sameBase.intent_sha256===encodePublicationRef(fieldsFor(sameBase.generation)).sha256;
          let narrowing=false;
          // A different commit on this base is neither adopted nor linked. Preserve the immutable-intent refusal first.
          if(!newOperation&&(!sameBase||exact)) {
            // The destination gate comes first: an earlier op that names another repository is never read for its effect, bound or not.
            gateEarlier(from);
            const change=publicationEffectChange(from.binding?.effect?.selected,selectedEffect);
            const code=change==='unbound'?'publication_effect_unbound':change==='widening'?'publication_effect_widening':
              change==='narrowing'&&!ownerNarrowing?'publication_effect_requires_owner_link':null;
            if(code) throw refusedBeforeWrite(Object.assign(publicationError('ledger_refused',
              'materialize: generation '+from.generation+': '+publicationEffectRefusals[code]+'; nothing was sent'),{local_code:code}),code);
            narrowing=change==='narrowing';
          }
          if(!newOperation&&exact&&!narrowing) {
            gateEarlier(sameBase);
            refFields=fieldsFor(sameBase.generation); named=encodePublicationRef(refFields);
          } else {
            const reason=newOperation?'owner_new_target':!sameBase?'owner_base':exact&&narrowing?'owner_narrowed':null;
            if(!reason) differs=sameBase.generation;
            else {
              gateEarlier(from);
              // An unresolved indeterminate send may still land late, so it may not be followed by a new link. A conflict ends its lineage for
              // good: only the owner's explicit --new-operation (a different ref, R-012) follows one; another selection is sent to that choice.
              const stuck=earlier.filter(op=>!op.terminal||(op.terminal==='observed_conflict'&&reason!=='owner_new_target')||(op.terminal==='publication_indeterminate'&&!op.resolution));
              unresolved=stuck.length?stuck.map(op=>({generation:op.generation,terminal:op.terminal??null})):null;
              link={from:from.op_id,reason,declared:declaredEffect,selected:selectedEffect};
              refFields=fieldsFor(earlier.length+1);
              named=encodePublicationRef(refFields);
            }
          }
        }
      }
    } catch(error) { if(error?.refusal) throw error; throw publicationError('selection','materialize cannot name a branch for base '+targetBase+': '+error.message,error); }
    if(differs!==null) throw refusedBeforeWrite(Object.assign(publicationError('ledger_refused','materialize: an earlier publication of this job (generation '+differs+') holds another commit on the same base, so no second branch is started; nothing was sent. To publish a separate branch anyway, run again with --new-operation'),{local_code:'earlier_publication_differs'}),'earlier_publication_differs');
    if(unresolved!==null) {
      const describe=({generation,terminal})=>'generation '+generation+(terminal==='observed_conflict'?' ended in a conflict, so a later selection is not started; to publish a separate branch anyway, run again with --new-operation':' is not settled, so a later selection is not started');
      throw refusedBeforeWrite(Object.assign(publicationError('ledger_refused','materialize: an earlier publication of this job ('+unresolved.map(describe).join('; ')+'); nothing was sent'),{local_code:'earlier_publication_unresolved'}),'earlier_publication_unresolved');
    }
    branch=named.ref.slice('refs/heads/'.length);
    ref=named.ref;
    if(ledger) { intent={request_id:id,repo,fields:refFields,binding:null,...(ledger.sealedPatchBinding===true?{sealed_patch_sha256:sha256}:{}),...(link?{link}:{})}; operation=publicationOperationId(id,refFields[9]); }
    // One read answers two questions: is there already a branch for exactly this commit, and did an earlier version already open dalan/<id>
    // for this job? A branch of the old name is never given a second pull request.
    const legacyRef='refs/heads/'+legacyBranch;
    const listed = gitCmd(worktree,['ls-remote','--heads',remote,ref,legacyRef],'inspect scoped remote branch',undefined,true);
    const seen = listed ? listed.split(/\r?\n/).map(line=>line.split(/\s+/)) : [];
    if(seen.some(cols=>cols.length!==2 || !/^[a-f0-9]{40}$/.test(cols[0]) || ![ref,legacyRef].includes(cols[1]))) throw new Error('materialize received an invalid remote ref');
    if(seen.some(cols=>cols[1]===legacyRef)) {
      throw publicationError('identity','materialize found '+legacyBranch+' from an earlier publication of this job; it is not replaced and no second pull request is opened');
    }
    const tip = seen.find(cols=>cols[1]===ref)?.[0];
    // A draft that the worker was to open itself must bring something new: an open pull request may be the worker's, unreported. Not asked again once its branch is there: then it is under way.
    if(onlyNew && !tip) {
      const there=changeAlreadyThere(preparedHead);
      if(there) throw grantError(there,'this change needs no draft of its own; nothing pushed');
    }
    checkTarget('push');
    // The head is known now: the body names it, and the binding below (also the one a held draft intent is compared with) names the body.
    description=buildDescription(moved?[movedBaseLine(moved)]:null,preparedHead,baseHas);
    scanPublicationText(Buffer.from(description),budget);
    // The binding of this publication (W3-10, W3-29, W3-38): what the intent was read against, once, under the publisher login. The ledger
    // keeps it with the intent, and a later reserve of the same publication (the draft, or a run after a crash) must still match it.
    if(ledger) intent.binding={...buildPublicationBinding({repo,baseRef:'refs/heads/'+targetBase,baseOid:baseSha,target,policyRevision,baseAdvance,qualification,publisher,outgoingDigest,scanEpoch,
      outgoing:{commit:preparedHead,tree:preparedTree,parent:baseSha,ref,closure_sha256,
        scope_sha256:createHash('sha256').update(JSON.stringify([got?.assignment?.execution_scope??null,got?.assignment?.scope_paths??null,[...files].sort()])).digest('hex'),
        draft_sha256:createHash('sha256').update(JSON.stringify([title,description])).digest('hex')}}),effect:{declared:declaredEffect,selected:selectedEffect},sealed_patch_sha256:sha256,prepared_object:preparedObject};
    const draftFenceError=detail=>Object.assign(publicationError('authority','materialize: '+detail),
      {local_code:'draft_route_unfenced'});
    const checkDraftIntent=async()=>{
      const held=(await evidence('peek',{}))?.op;
      if(!held?.binding || held.op_id!==operation || held.request_id!==id || held.branch_ref!==ref ||
         held.intent_sha256!==named.sha256 || held.commit_oid!==preparedHead ||
         held.binding.effect?.selected!=='draft' || bindingMismatch(held.binding,intent.binding).length) {
        throw draftFenceError('reserved branch has no matching Store draft intent; no draft is adopted or opened');
      }
      return held;
    };
    let legacyDraftReadback=false;
    if(tip) {
      branchState = 'observed';
      initialBranchReadback = tip===preparedHead ? 'exact_prepared_head' : 'different_head';
      if(draft&&ledger) legacyDraftReadback=hasLegacyTerminalDraftHistory(await checkDraftIntent());
      if(ledger&&!legacyDraftReadback) await evidence('observe',{kind:'branch_head',head:tip});
      // An equivalent tree is not proof of the prepared commit or a prior dispatch receipt.
      if(tip!==preparedHead) {
        throw publicationError('identity','materialize existing branch does not identify the exact prepared commit');
      }
    }
    await recheck('push');
    assertW4([...(intent?[intent.binding?.repo_name_at_reserve]:[]),refFields[2]+'/'+refFields[3],refFields[4]+'/'+refFields[5]]);
    checkTarget('push');
    requireCurrentScan();
    // Expect absence at the server, even if another publisher races this push.
    const headOf=out=>{ const [h,r,...more]=String(out).split(/\s+/); return r===ref&&more.length===0&&/^[a-f0-9]{40}$/.test(h)?h:null; };
    if(recordPrepared) await recordPrepared({operation,repo,branch,head:preparedHead,base:targetBase,base_oid:baseSha,
      patch_sha256:sha256,generation:refFields[9],intent_sha256:named.sha256,selected_effect:selectedEffect});
    if (!tip) {
      // The record is reserved, and answered positively, before the first byte leaves. A lost or refused reply sends nothing.
      const claim=ledger?await reserveWrite('branch'):null;
      if(ledger&&ownerNarrowing) await evidence('observe',{kind:'owner_consent',consent:'branch_only',declared:'draft',published:'branch',note:ownerNarrowing});
      recheckOutgoing();
      if(ledger) await recheckClaim('branch',claim);
      branchState = 'push_unconfirmed';
      try { gitCmd(worktree,['push','--no-follow-tags','--force-with-lease='+ref+':',remote,preparedHead+':'+ref],'create scoped remote branch',undefined,true); }
      catch(error) {
        if(ledger) await evidence('settle',{claim,outcome:'unknown'});
        // A forge refusal is not a second permission check: do not retry or infer durable nonapplication from stderr.
        if(/\bGH006:\s*Protected branch update failed\b|\bGH013:\s*Repository rule violations found\b/i.test(String(error.message)))
          throw Object.assign(publicationError('authority','materialize: protected_namespace: GitHub refused the branch update; no retry was attempted',error),{local_code:'protected_namespace'});
        throw error;
      }
      branchState = 'push_succeeded';
      if(ledger) {
        await evidence('settle',{claim,outcome:'sent'});
        // The draft needs the branch seen first, so read it back now rather than only at the end.
        let seenNow=null;
        try { seenNow=headOf(gitCmd(worktree,['ls-remote','--heads',remote,ref],'verify pushed branch',undefined,true)); } catch { /* the final read-back decides */ }
        await evidence('observe',{kind:'branch_head',head:seenNow});
      }
    }
    const expectedHead=preparedHead;
    // After a failed or lost create, and for a branch that already existed: read every pull request for this head, open or not, and adopt
    // one only if the publisher login opened it. Anything else is named and left alone, and no second pull request is ever created.
    // W3-38: a pull request is adopted only if the publisher principal stored in the intent at reserve opened it. A credential rotated to
    // another principal since then adopts nothing from the old one, and opens nothing either.
    let adoptAs=publisher.attestation.principal;
    const listDrafts=(cause,allBases=false)=>{
      let found;
      try {
        found=ghCmd(['pr','list','--repo',ghRepo,'--state','all',...(allBases?[]:['--base',targetBase]),'--head',branch,'--json','url','--jq','.[].url'],'find existing pull request');
      } catch(error) {
        throw publicationError('draft_unconfirmed','draft lookup did not confirm an existing pull request',cause??error);
      }
      return found.split(/\s+/).filter(Boolean);
    };
    const findDraft=cause=>{
      const urls=listDrafts(cause);
      if(!urls.length) throw publicationError('draft_unconfirmed','no prior draft pull request was confirmed',cause);
      const prefix='https://github.com/'+repo.toLowerCase()+'/pull/';
      const mine=urls.filter(url=>{
        if(!url.toLowerCase().startsWith(prefix) || !/^[1-9]\d*$/.test(url.slice(prefix.length))) return false;
        let author;
        try { author=ghCmd(['api',`repos/${repo}/pulls/${url.slice(prefix.length)}`,'--jq','.user.login'],'read who opened the pull request'); }
        catch(error) { throw publicationError('draft_unconfirmed','could not read who opened an existing pull request',error); }
        return author.toLowerCase()===adoptAs.toLowerCase();
      });
      if(mine.length!==1) {
        throw Object.assign(publicationError('attribution',mine.length?'more than one pull request for this branch was opened by the publisher login; none is adopted and no second one is opened'
          :'a pull request for this branch exists but the publisher login ('+target.login+') did not open it; it is not adopted and no second one is opened',cause),{noneOfOurs:mine.length===0});
      }
      return mine[0];
    };
    // After a lost create reply GitHub may be slow to answer, or to list what it just made. Read again with growing pauses
    // while the publication's time lasts. Reads only: nothing here creates.
    const readLostDraft=async cause=>{
      for(const pause of [1000,2000,4000,8000]) {
        try { return findDraft(cause); }
        catch(error) {
          let left=0;
          try { left=budget.remaining(); } catch { /* out of time: report the last reading */ }
          // The list can already hold somebody else's pull request and not yet ours. Leave time for the reading after the pause.
          if(error.publicationCode!=='draft_unconfirmed'&&!error.noneOfOurs||left<=pause+2000) throw error;
          await wait(pause);
        }
      }
      return findDraft(cause);
    };
    let pr_url=null;
    try {
      if(draft) {
      // The push can finish after the owner changes or withdraws approval.
      await recheck('pr');
      assertW4([...(intent?[intent.binding?.repo_name_at_reserve]:[]),refFields[2]+'/'+refFields[3],refFields[4]+'/'+refFields[5]],'pr');
      checkTarget('pr');
      requireCurrentScan();
      draftReadback = 'unconfirmed';
      if(ledger&&readLoginCount()!==1) throw draftFenceError('exactly one github.com publisher login was not confirmed; no draft is adopted or opened');
      // Without a Store ledger there is no draft intent to match: that path keeps its earlier, unfenced behaviour.
      const held=ledger?await checkDraftIntent():null;
      if(held) adoptAs=held.binding.publisher.principal;
      const draftNeverClaimed=held?held.terminal===null && held.stage==='observed_branch' &&
        Array.isArray(held.observations) && !held.observations.some(o=>o.stage==='draft'):false;
      if(tip&&!draftNeverClaimed) {
        // A branch-only proof cannot attribute a draft, even after the operation reaches a terminal.
        if(held&&!hasDraftDispatchEvidence(held) && !(legacyDraftReadback && hasLegacyTerminalDraftHistory(held))) throw draftFenceError('no matching Store draft dispatch; no draft is adopted or opened');
        // Observation does not authorize a fresh effect. Only reconcile an already visible draft.
        pr_url=findDraft();
        if(held?.pr_url && held.pr_url!==pr_url) throw draftFenceError('draft readback does not match the original Store pull request');
      } else {
        if(ledger&&listDrafts(undefined,true).length) throw draftFenceError('a pull request already exists without a matching Store draft dispatch; no draft is adopted or opened');
        const requireExactDraftHead=()=>{
          // Bind the fresh read to the same repository/owner, readable branch
          // and publisher as the original target. Then independently query
          // the exact canonical HTTPS ref; a rules answer or old push receipt
          // is not evidence of what the ref names now.
          checkTarget('pr',true);
          const refused=(code,detail,cause)=>Object.assign(publicationError('authority',
            'materialize: '+detail+'; no draft pull request was opened',cause),{local_code:code});
          let current;
          try { current=headOf(gitCmd(worktree,['ls-remote','--heads',remote,ref],'read current draft head',undefined,true)); }
          catch(error) { throw refused('draft_head_unverified','the approved draft branch head could not be read',error); }
          if(current===null) throw refused('draft_head_unverified','the approved draft branch head could not be verified');
          if(current!==expectedHead) throw refused('draft_head_changed','the draft branch no longer names the approved commit');
        };
        requireExactDraftHead();
        const claim=ledger?await reserveWrite('draft'):null;
        recheckOutgoing();
        scanPublicationText(Buffer.from(description),budget);
        if(ledger) await recheckClaim('draft',claim);
        // Ledger awaits can outlive the first observation. No await between
        // this independent check and create (not an atomic provider fence).
        // The first claim check can outlive the first head observation, and
        // these provider reads can in turn outlive the claim or owner approval.
        requireExactDraftHead();
        await recheck('pr');
        assertW4([...(intent?[intent.binding?.repo_name_at_reserve]:[]),refFields[2]+'/'+refFields[3],refFields[4]+'/'+refFields[5]],'pr');
        if(ledger) await recheckClaim('draft',claim);
        // No provider probe after the last Store gate. This is not an atomic
        // provider fence; the exact-head check above is an observation.
        requireCurrentScan();
        let createStarted = false;
        try {
          pr_url=ghCmd(['pr','create','--repo',ghRepo,'--draft','--base',targetBase,'--head',branch,
            '--title',title,'--body',description],'open draft pull request',()=>{ createStarted=true; draftAttempted=true; });
          draftAttempted=true;
          if(ledger) await evidence('settle',{claim,outcome:'sent'});
        } catch(error) {
          // A lost create reply is evidence only: look up, never repeat the create.
          if(!createStarted) throw error;
          if(ledger) await evidence('settle',{claim,outcome:'unknown'});
          pr_url=await readLostDraft(error);
        }
        if(!pr_url) pr_url=findDraft();
      }
      const prefix='https://github.com/'+repo.toLowerCase()+'/pull/';
      if(!pr_url.toLowerCase().startsWith(prefix) || !/^[1-9]\d*$/.test(pr_url.slice(prefix.length))) {
        throw new Error('materialize did not receive the draft pull request URL');
      }
      const prHead=ghCmd(['api',`repos/${repo}/pulls/${pr_url.slice(prefix.length)}`,
        '--jq','.head.repo.full_name + " " + .head.sha + " " + .head.ref + " " + .base.repo.full_name + " " + .base.ref + " " + .state + " " + (.draft|tostring)'],'verify draft repository and head');
      const [headRepo,headSha,headRef,baseRepo,baseRef,prState,isDraft,...extra]=prHead.split(/\s+/);
      if(headRepo?.toLowerCase()!==repo.toLowerCase() || headSha!==expectedHead || headRef!==branch || baseRepo?.toLowerCase()!==repo.toLowerCase() || baseRef!==targetBase || prState!=='open' || isDraft!=='true' || extra.length) {
        // A parsed mismatch is evidence; a missing or malformed answer never proves a different draft.
        if(extra.length===0 && materializeRepo.test(headRepo??'') && materializeRepo.test(baseRepo??'') &&
           /^[a-f0-9]{40}$/.test(headSha??'') && headRef && baseRef &&
           (prState==='open'||prState==='closed') && (isDraft==='true'||isDraft==='false')) {
          draftReadback = 'different_identity_or_state';
        }
        // A parsed pull request at this ref with another head or base contradicts the intent and ends its lineage (W3-43).
        const contradicts = draftReadback==='different_identity_or_state' &&
          (headSha!==expectedHead || baseRef!==targetBase || baseRepo.toLowerCase()!==repo.toLowerCase());
        if(ledger&&!legacyDraftReadback) await evidence('observe',{kind:'draft',exact:false,state:prState,
          ...(contradicts?{contradicts:true,pr_url,head:headSha,base:baseRef}:{})});
        throw publicationError('identity','draft identity or state changed; publication not verified');
      }
      draftReadback = 'exact_open_draft';
      if(ledger&&!legacyDraftReadback) {
        const observed=await evidence('observe',{kind:'draft',exact:true,pr_url,state:'open',head:headSha});
        if(observed?.op?.pr_url!==pr_url || !hasDraftDispatchEvidence(observed.op))
          throw draftFenceError('Store did not confirm the original draft dispatch and exact readback');
      }
      }
    } catch(error) {
      const next=error.publicationCode==='draft_unconfirmed'?'. Look on GitHub for a draft of this branch. Run the same command again to read it: it does not open a second one':'';
      throw Object.assign(new Error('materialize branch '+branch+' exists; draft pull request not confirmed. '+error.message+next,
        {cause:error}),{publicationCode:error.publicationCode,...(error.local_code?{local_code:error.local_code}:{})});
    }
    // The existing scoped branch must identify the exact prepared commit.
    // Refuse success if its head moved before the final observation.
    finalBranchReadback = 'unconfirmed';
    const remoteHead=gitCmd(worktree,['ls-remote','--heads',remote,ref],'verify published head',undefined,true);
    const [head,remoteRef,...extra]=remoteHead.split(/\s+/);
    if(remoteRef===ref && extra.length===0 && /^[a-f0-9]{40}$/.test(head)) {
      finalBranchReadback = head===expectedHead ? 'exact_prepared_head' : 'different_head';
    }
    if(ledger&&!legacyDraftReadback) await evidence('observe',{kind:'branch_head',head:remoteRef===ref&&extra.length===0&&/^[a-f0-9]{40}$/.test(head??'')?head:null});
    if(head!==expectedHead || remoteRef!==ref || extra.length) {
      throw publicationError('identity','materialize published head changed; draft may exist, publication not verified');
    }
    budget.remaining();
    // M-024: a record that refuses to end the publication is not silence: the result says so, and the bridge sweep ends it at its bound.
    if(ledger&&!legacyDraftReadback) {
      const completed=await evidence('complete',{});
      if(completed&&completed.ok!==true) warnings.push('the publication record did not record this publication as published ('+String(completed.code??'no reply').slice(0,60)+'); it ends by its reconciliation bound');
    }
    return {...(ledger?{operation}:{}),...(ownerNarrowing?{owner_narrowing:ownerNarrowing}:{}),branch,pr_url,verified_head_sha:head,visibility:target.visibility,protection_sources:target.protection_sources,target_base:targetBase,generation:refFields[9],...(moved?{base_moved:moved}:{}),...(stale?{stale:true}:{}),...(draftRefused?{draft_refused:draftRefused}:{}),...(warnings.length?{warnings}:{})};
  } catch (error) {
    // These are local observations, not authorship, approval or a durable action receipt.
    if (branchState) error.remote_effect = Object.freeze({
      branch, branch_state:branchState, draft_attempted:draftAttempted,
      branch_readback:Object.freeze({initial:initialBranchReadback,final:finalBranchReadback}),
      draft_readback:draftReadback,
    });
    throw error;
  } finally {
    try { prepGit(prepRepo,['worktree','remove','--force',worktree],'remove temporary worktree',true); }
    catch {
      // A failed add or remove may leave a registration without a worktree directory.
      try {
        const records=prepGit(prepRepo,['worktree','list','--porcelain','-z'],'check temporary worktree registration',true);
        if(records.split('\0').includes('worktree '+worktree)) rememberCleanup();
      } catch { rememberCleanup(); }
    }
  }
}

// git apply from a subdirectory can silently skip root-relative paths.
export function worktreeRoot(dir, env, runGit=git) {
  const root = runGit(dir, ['rev-parse', '--show-toplevel'], undefined, env, 'buffer');
  return root.status === 0 ? decodePatchPathOutput(root.stdout).replace(/\r?\n$/, '') : null;
}

function statIfPresent(file) {
  try { return fs.lstatSync(file); }
  catch(error) { if(error.code==='ENOENT'||error.code==='ENOTDIR') return null; throw error; }
}

// What the patch can touch, read before it runs: each named file's bytes, mode or link target, or its absence, and the
// directories that do not exist yet (a new file may create them).
function snapshot(root, files) {
  const entries = [], newDirs = new Set();
  for (const file of new Set(files)) {
    const target = path.join(root, file);
    const stat = statIfPresent(target);
    if (!stat) {
      entries.push({ target, absent: true });
      for (let parent = path.dirname(target); parent.startsWith(root + path.sep) && !statIfPresent(parent); parent = path.dirname(parent)) newDirs.add(parent);
    } else if (stat.isSymbolicLink()) entries.push({ target, link: fs.readlinkSync(target) });
    else if (stat.isFile()) entries.push({ target, data: fs.readFileSync(target), mode: stat.mode & 0o7777 });
    else if (stat.isDirectory()) entries.push({ target, dir: true, mode: stat.mode & 0o7777 });
    else entries.push({ target, opaque: true });
  }
  return { entries, newDirs: [...newDirs].sort((a, b) => b.length - a.length) };
}

// Puts every snapshotted file back. A file that already equals its snapshot is not rewritten, so a read-only directory
// that stopped the patch does not stop the restore. Returns the names it could not restore. The order matters when the
// patch turned a file into a folder or a folder into a file: first the new files go, then the new folders, then each old
// folder comes back, and last the old files and links.
function restore(snap) {
  const failed = [];
  const attempt = (entries, put) => { for (const entry of entries) { try { put(entry, statIfPresent(entry.target)); } catch { failed.push(path.basename(entry.target)); } } };
  const clear = (target, now) => { if (now?.isDirectory()) fs.rmdirSync(target); else if (now) fs.unlinkSync(target); };
  attempt(snap.entries.filter(entry => entry.absent), (entry, now) => clear(entry.target, now));
  for (const dir of snap.newDirs) { try { fs.rmdirSync(dir); } catch {} }
  attempt(snap.entries.filter(entry => entry.dir), (entry, now) => {
    if (now?.isDirectory()) return;
    clear(entry.target, now);
    fs.mkdirSync(entry.target, { recursive: true }); fs.chmodSync(entry.target, entry.mode);
  });
  attempt(snap.entries.filter(entry => entry.link !== undefined || entry.data), (entry, now) => {
    if (entry.link !== undefined) {
      if (now?.isSymbolicLink() && fs.readlinkSync(entry.target) === entry.link) return;
      clear(entry.target, now);
      fs.mkdirSync(path.dirname(entry.target), { recursive: true });
      fs.symlinkSync(entry.link, entry.target);
    } else {
      if (now?.isFile() && (now.mode & 0o7777) === entry.mode && fs.readFileSync(entry.target).equals(entry.data)) return;
      clear(entry.target, now);
      fs.mkdirSync(path.dirname(entry.target), { recursive: true });
      fs.writeFileSync(entry.target, entry.data, { mode: entry.mode }); fs.chmodSync(entry.target, entry.mode);
    }
  });
  return failed;
}

// The patch must apply onto the job's base or a descendant of it, so HEAD has to contain base. Returns null when it does,
// else the reason in one sentence.
export function baseProblem(dir, baseSha, env, runGit=git) {
  if (!/^[0-9a-f]{40,64}$/.test(baseSha ?? '')) return 'the job records no base commit';
  const head = runGit(dir, ['rev-parse', '--verify', 'HEAD'], undefined, env);
  if (head.status !== 0) return `${dir} is not a git checkout with a HEAD`;
  const known = runGit(dir, ['cat-file', '-e', `${baseSha}^{commit}`], undefined, env);
  if (known.status !== 0) return `base ${baseSha.slice(0, 12)} is not in this checkout; use a checkout that already contains it`;
  const anc = runGit(dir, ['merge-base', '--is-ancestor', baseSha, 'HEAD'], undefined, env);
  if (anc.status === 1) return `base ${baseSha.slice(0, 12)} is not an ancestor of HEAD ${head.stdout.trim().slice(0, 12)}; the patch was built on a different line of history`;
  return anc.status === 0 ? null : `could not compare base and HEAD: ${anc.stderr.trim()}`;
}

// Refuse ambiguous byte sequences while inspection is still read-only.
export function decodePatchPathOutput(bytes) {
  const decoded = bytes.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(bytes)) throw new Error('not applied: patch path inspection is not valid UTF-8');
  return decoded;
}

// The files a patch names, renames as old and new, read from the patch alone (no check against the tree).
function patchPaths(dir, body, env, direction, runGit) {
  const numstat = runGit(dir, ['apply', '--numstat', '-z', ...direction, '-'], body, env, 'buffer');
  if (numstat.error || numstat.status !== 0) throw new Error(`git apply --numstat failed: ${(numstat.stderr?.toString('utf8') || numstat.error?.message || '').trim().slice(0, 300)}`);
  const records = decodePatchPathOutput(numstat.stdout).split('\0');
  const files = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record) continue;
    const firstTab = record.indexOf('\t'), secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab < 0 || secondTab < 0) throw new Error('git apply --numstat returned an invalid path record');
    const file = record.slice(secondTab + 1);
    if (file) files.push(file);
    else {
      const oldPath = records[index + 1], newPath = records[index + 2];
      if (!oldPath || !newPath) throw new Error('git apply --numstat returned an incomplete rename record');
      files.push(oldPath, newPath);
      index += 2;
    }
  }
  return files;
}

export function listPatchFiles(dir, body, env, runGit=git) {
  // Some git apply versions report only the destination in forward numstat.
  // Ask the same parser in reverse too, so rollback captures both endpoints
  // without interpreting a human-readable rename summary or its quoting.
  return [...new Set([...patchPaths(dir, body, env, [], runGit), ...patchPaths(dir, body, env, ['--reverse'], runGit)])];
}

export function resolveUploadedApplyPatch(got, inspectionDir, fetch) {
  const writable=got.assignment?.execution_scope==='implementation'?writableScope(got.assignment):null,allowsPath=writable?(file,text)=>writable(file,patchEditedFiles(text)):null;
  return selectUploadedPatch(got,{fetch,parseFiles:patch=>listPatchFiles(inspectionDir,patch),allowsPath});
}

// Checks the digest, the base and `git apply --check`, then applies. Preflight failures touch nothing; a failed apply
// process restores the files it touched (a restore that itself fails is named in the error). Returns the list of touched file names. With checkOnly, it stops after
// the checks and the file list and writes nothing, so a caller can take an authorization between the check and the write.
export function applyPatch({ dir, patch, sha256, baseSha, env, checkOnly = false, runGit=git }) {
  const body = Buffer.from(patch);
  if (sha256 && createHash('sha256').update(body).digest('hex') !== sha256) throw new Error('patch sha256 does not match the recorded evidence; not applied');
  const problem = baseProblem(dir, baseSha, env, runGit);
  if (problem) throw new Error(`not applied: ${problem}`);
  dir = worktreeRoot(dir, env, runGit);
  if (!dir) throw new Error('not applied: could not resolve the repository worktree top level');
  const check = runGit(dir, ['apply', '--check', '-'], body, env);
  if (check.status !== 0) throw new Error(`not applied: git apply --check failed: ${(check.stderr || '').trim().slice(0, 300)}`);
  const files = listPatchFiles(dir, body, env, runGit);
  // A matching worktree file isn't necessarily owned by this checkout's index.
  // Protect an existing untracked path in both preflight and the actual apply.
  const existing = files.filter(file => statIfPresent(path.join(dir, file)));
  const listed = (args, paths) => {
    const names = [];
    // In groups, because one command line cannot hold the names of a very large patch.
    for (let at = 0; at < paths.length; at += 200) {
      const run = runGit(dir, ['--literal-pathspecs', 'ls-files', ...args, '-z', '--', ...paths.slice(at, at + 200)], undefined, env, 'buffer');
      if (run.error || run.status !== 0) throw new Error('not applied: could not verify tracked paths in the checkout');
      names.push(...decodePatchPathOutput(run.stdout).split('\0').filter(Boolean));
    }
    return names;
  };
  const tracked = new Set(listed(['--cached'], existing));
  for (const file of existing.filter(name => !tracked.has(name))) {
    if (!statIfPresent(path.join(dir, file))?.isDirectory()) throw new Error(`not applied: patch touches untracked path ${JSON.stringify(file)}`);
    // The patch puts a file where a folder is. That is safe only when Git tracks everything in the folder.
    const [left] = listed(['--others'], [file]);
    if (left !== undefined) throw new Error(`not applied: the patch replaces the folder ${JSON.stringify(file)} with a file, and Git does not track ${JSON.stringify(left)} in that folder. Move it out of the folder, then apply the patch again.`);
  }
  if (checkOnly) return files;
  // git apply checks everything first but writes file by file, so a write error can leave some files changed. Keep what it
  // may touch and put it back on any failure: the tree is the one it was, or the error names what could not be restored.
  const before = snapshot(dir, files);
  let run;
  try { run = runGit(dir, ['apply', '-'], body, env); }
  catch(error) {
    const failed=restore(before);
    if(failed.length) throw new Error(`git apply stopped and ${failed.join(', ')} could not be restored`,{cause:error});
    throw error;
  }
  if (run.status !== 0) {
    const failed = restore(before), reason = (run.stderr || run.error?.message || '').trim().slice(0, 300);
    throw new Error(failed.length
      ? `git apply failed after a clean check, and ${failed.join(', ')} could not be restored; the checkout is partially changed: ${reason}`
      : `git apply failed after a clean check; every touched file was restored to its earlier content: ${reason}`);
  }
  return files;
}

// `dalan apply` onto files that no longer fit the patch, for the person at the keyboard: which files, that nothing changed, and
// what to do. Any other refusal comes back unchanged. The words "git apply --check failed" stay: other programs look for them.
export function applyConflict(error, { dir, patch, again, aside }) {
  // `aside`: the job's commit, the command that applies the job, and the name of a new folder next to this checkout.
  const elsewhere = root => {
    const folder = quote(path.join(path.dirname(root), aside.name));
    return [
      `apply it in a new folder, on the commit that the job started from: git -C ${quote(root)} worktree add --detach ${folder} ${aside.base} && ${aside.apply} --dir ${folder}`,
      'if that folder exists already, use another name for it, everywhere in that line and in the next one',
      `bring the change back from there as a commit: git -C ${folder} add -A && git -C ${folder} commit -m 'Change from Dalan' && git -C ${quote(root)} cherry-pick "$(git -C ${folder} rev-parse HEAD)"`,
    ];
  };
  const quote = value => /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
  const resend = 'or send the job again, so that the worker starts from the files as they are now';
  if (/^not applied: base \S+ is not an ancestor of HEAD /.test(error.message)) return Object.assign(error, { fix: [...elsewhere(worktreeRoot(dir)), resend] });
  const detail = /^not applied: (git apply --check failed: [\s\S]*)$/.exec(error.message)?.[1];
  const root = detail && worktreeRoot(dir);
  if (!root) return error;
  let rows;
  try {
    const names = listPatchFiles(root, Buffer.from(patch));
    const lines = args => {
      const run = git(root, ['--literal-pathspecs', ...args, '--', ...names], undefined, undefined, 'buffer');
      return run.status === 0 ? decodePatchPathOutput(run.stdout).split('\0').filter(Boolean) : null;
    };
    rows = lines(['status', '--porcelain', '-z', '--no-renames', '--untracked-files=all']);
    const tracked = lines(['ls-files', '-z']);
    if (!rows || !tracked) return error;
    // A file that git ignores is in no status line, but it is in the way of the patch as any other new file is.
    const known = new Set([...tracked, ...rows.map(row => row.slice(3))]);
    rows.push(...names.filter(name => !known.has(name) && fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })?.isDirectory() === false).map(name => `?? ${name}`));
  } catch { return error; }
  const named = keep => rows.filter(row => row.startsWith('??') !== keep).map(row => quote(row.slice(3))).join(' ');
  const edited = named(true), untracked = named(false), inRepo = `git -C ${quote(root)}`;
  return Object.assign(error, {
    message: `not applied: the patch does not fit the files in ${root} as they are now. ${rows.length ? `You have changes there that are not committed: ${[edited, untracked].filter(Boolean).join(' ')}` : 'They are not the files that the job started from'}. No file was changed. (${detail})`,
    fix: rows.length ? [
      ...(untracked ? [`give your own new files another name, because the patch writes files with these names: ${untracked}`] : []),
      ...(edited ? [`put your changes aside: ${inRepo} stash push -- ${edited}`, 'if git refuses that, stop here: the last step would bring back an older stash of yours'] : []),
      `apply the patch: ${again}`,
      // Without the "add", git refuses to bring back changes to a file that the patch changed too.
      ...(edited ? [`bring your changes back: ${inRepo} add -A -- ${edited} && ${inRepo} stash pop`, 'where both changed the same lines, git marks them in the file and keeps your copy in the stash'] : []),
    ] : [...elsewhere(root), resend],
  });
}

// The same refusal for a job that is recorded as applied. The record says that, not the files: they show only whether they
// hold the change now, never who put it there. Any other refusal comes back unchanged.
export function appliedBefore(error, { id, at, dir, patch }) {
  const detail = /^not applied: ((?:git apply --check failed|base \S+ is not an ancestor of HEAD |patch touches untracked path )[\s\S]*)$/.exec(error.message)?.[1];
  const root = detail && worktreeRoot(dir);
  if (!root) return error;
  const day = /^\d{4}-\d\d-\d\d(?=T)/.exec(at ?? '')?.[0];
  return Object.assign(error, {
    message: `${id} is already recorded as applied${day ? `, on ${day}` : ''}. Nothing was written now. ${patchMatchesWorktree(root, patch)
      ? `The files in ${root} already hold this change` : `The change does not fit the files in ${root} as they are now`}. (${detail})`,
    fix: ['to put the change into another checkout, add --dir PATH'],
  });
}

// Read-only reverse-applicability check. A match does not establish who applied
// the change, its origin or its value. Empty patches never count as a match.
export function patchMatchesWorktree(dir, patch) {
  const body = Buffer.from(patch);
  if (!body.length) return false;
  dir = worktreeRoot(dir);
  if (!dir) return false;
  return git(dir, ['apply', '--check', '--reverse', '-'], body).status === 0;
}

// Observe reverse applicability once per remembered patch. This cannot identify who
// applied a change or whether it was useful, and never records an owner decision.
export async function detectPresentPatches(builds, cwd, { fetchPatch, onError = () => {} }) {
  const done = [];
  for (const b of builds.filter(x => !x.observed)) {
    try {
      const patch = cwd ? await fetchPatch(b) : null;
      if (!patch || !patchMatchesWorktree(cwd, patch)) continue;
      b.observed = true;
      done.push(b.rid);
    } catch (e) { onError(b, e); }
  }
  return done;
}

// Reused by the steward to check a fix patch exactly as a first publication is checked.
export { publicationBudget, githubPushRepo, verifyPreparedEntries, scanPublicationText, verifyPreparedBlobs };
