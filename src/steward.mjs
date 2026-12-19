// One steward pass: publish finished patches, repair failing pull requests Dalan opened, record merged work.
// It is level-triggered and pure over `ops`: it reads the observed state, compares it with the record, and takes the next
// step. Every external effect has a key and an intent row written first, so a repeat pass cannot repeat it.
import { excludeMatcher, repoPolicy } from './steward-policy.mjs';
import { sha256 } from './steward-record.mjs';
import { legacyRequestId } from './publication-ref.mjs';

const HOUR_MS = 3600 * 1000;
const STEWARD_JOB = /^steward-(?:fix|merge)-/;
// The base branch moved and the change no longer fits it, or is already in it: nothing was pushed and the owner decides.
// A refusal that cannot change; the others can change when the owner edits a grant or the policy.
const TERMINAL_REASONS = new Set(['relationship_ended', 'patch_outside_scope', 'report_not_completed', 'check_failed', 'check_receipt_absent', 'publication_intent_not_declared', 'publication_not_requested', 'draft_not_requested']);
// Final refusals only the owner can act on: the pass lists each job once, when it ends, and the bridge pages the owner with it.
const OWNER_ALERT_REASONS = new Set(['check_receipt_absent', 'check_failed']);
const MAX_PUBLISH_ERROR_ATTEMPTS = 5;
const NO_EVIDENCE = 'no_failure_evidence';
const MAX_NO_EVIDENCE_PASSES = 3;
const SUBMIT_LEAD_MS = 48 * HOUR_MS;
const MAX_APPLY_ERROR_ATTEMPTS = 5;
// Refusals that change when the owner or the world changes, so they are tried again: never final, never a failed attempt.
const WAITING_CODES = new Set(['base_not_on_pr_base', 'base_commit_unavailable']);
// An apply that cannot work however often it is tried: the patch itself.
const APPLY_REFUSALS = new Set(['patch_does_not_apply', 'patch_empty']);
// A publisher setting only the owner can change. The owner is told with the repair; the apply is tried again when the retry is due
// (an hour, or a changed policy), and spends no part of the automatic retry budget.
const OWNER_SETTING_REFUSALS = new Set(['publisher_credential_missing', 'publisher_credential_scope', 'publisher_identity_unusable', 'publisher_attestation_invalid']);
// Request IDs stay within the bridge's limit (`/^[-\w]{8,128}$/`).
const MAX_REQUEST_ID = 128;

const parse = text => { try { return JSON.parse(text) ?? {}; } catch { return {}; } };
const first = text => String(text ?? '').split('\n')[0].slice(0, 300);
const pullNumber = url => Number(/\/pull\/(\d+)$/.exec(String(url))?.[1]) || null;
const fullHead = value => typeof value==='string'&&/^[a-f0-9]{40}$/.test(value);
const exactPr = (url,repo) => pullNumber(url)&&String(url).toLowerCase()===`https://github.com/${repo.toLowerCase()}/pull/${pullNumber(url)}`;
const head7 = sha => String(sha).slice(0, 7);
const head12 = sha => String(sha).slice(0, 12);

// One check of one workflow: the name of a job alone is not unique across workflows.
export const checkKey = (workflow, name) => `${workflow ?? ''}\t${name ?? ''}`;

// steward-<kind>-<owner>-<repo>-<repohash8>-<pr>-<head12>: unique per repository, so two repositories never share a job ID. The
// repository part is clipped, never the tail, so the whole ID fits the limit.
export function requestIdFor(kind, repo, pr, head) {
  // `a-b/c` and `a/b-c` share a slug, so the first 8 hex of the exact repository name follows it: no two repositories share an ID.
  const prefix = `steward-${kind}-`, tail = `-${sha256(String(repo)).slice(0, 8)}-${pr}-${head12(head)}`;
  const slug = String(repo).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, MAX_REQUEST_ID - prefix.length - tail.length).replace(/-+$/, '');
  return `${prefix}${slug}${tail}`;
}

// Publication cannot be proved to have failed for good when the branch already exists: materialize never replaces it.
const branchExists = error => !!error?.remote_effect?.branch_state || error?.publicationCode === 'draft_unconfirmed';
const terminalError = error => error?.publicationCode === 'content_unqualified' || ['base_moved_refused', 'base_moved_archive_only'].includes(error?.local_code) ||
  /sealed patch could not be prepared/.test(error?.message ?? '');

export function fixBrief({ repo, pull, failures }) {
  return [`Pull request ${pull.url} on ${repo} fails CI at commit ${head7(pull.headSha)}.`, '',
    'Make the smallest change that makes the failing checks pass. Work from the pinned base commit, which is the head of that pull request branch. Change only what the failures require and leave unrelated files alone. Run the failing checks if you can.', '',
    'Failing checks and the lines of their logs that name the error:', '', failures].join('\n');
}
export async function runStewardPass({ policy, record, ops, now = () => new Date(), dryRun = false }) {
  const actions = [], errors = [], refused = [];
  const counts = { published: 0, fix_submitted: 0, fix_applied: 0, decided: 0, needs_owner: 0, waiting: 0 };
  const act = (object, action, key, result, count) => { actions.push({ object, action, key, result }); if (count) counts[count]++; };
  const guard = async (object, work) => { try { await work(); } catch (error) { errors.push({object,message:first(error?.message??error),
    ...(/^steward_preview_(?:route_unqualified|credentials_unavailable|remote_unavailable)$/.test(error?.local_code??'')?{code:error.local_code}:{})}); } };
  const write = fn => { if (!dryRun) fn(); };
  const fingerprint = sha256(policy.policy_sha256 + (ops.grantFingerprint?.() ?? ''));
  const retryDue = row => {
    if (row?.state !== 'retry') return true;
    return parse(row.detail).fingerprint !== fingerprint || now().getTime() - Date.parse(row.updated_at) >= HOUR_MS;
  };
  const settleRetry = (key, reason, extra = {}) => record.settle(key, 'retry', JSON.stringify({ reason, fingerprint, ...extra }));
  // A refusal that waits for the grant or the policy to change. It is no failed attempt, so it starts the count again.
  const waitRetry = (key, reason, extra = {}) => { settleRetry(key, reason, extra); record.resetAttempts(key); };
  const pullsByRepo = new Map(), baseFailuresByRepo = new Map(), baseTips = new Map();
  const pullsOf = async repo => { if (!pullsByRepo.has(repo)) pullsByRepo.set(repo, await ops.listPulls(repo)); return pullsByRepo.get(repo); };
  const baseFailures = async (repo, branch) => {
    const key = `${repo}@${branch ?? ''}`;
    if (!baseFailuresByRepo.has(key)) baseFailuresByRepo.set(key, await ops.baseFailures(repo, branch));
    return baseFailuresByRepo.get(key);
  };
  // An `excluded` note stays good while the job's own repository still lists that pattern, so an excluded job is not fetched every
  // pass. A pattern listed for another repository says nothing about this job.
  const stillExcluded = (row, id) => {
    const { pattern, repo } = parse(row.detail), entry = repo ? repoPolicy(policy, repo) : null;
    return !!entry && entry.exclude.includes(pattern) && excludeMatcher([pattern])(id);
  };
  const owned = async id => (await ops.owns(id)) || record.get(`publish:${id}`)?.state === 'done';

  // ---- 1. Publish finished patches ----
  const publishing = Object.values(policy.repos).some(entry => entry.publish);
  if (publishing) await guard('publish', async () => {
    // Every receipt submitted since a little before the cutover, minus what is already settled. The extra 48 hours let a job
    // submitted shortly before the cutover and finished after it publish; publish_since still decides by the finish time.
    const sinceMs = Date.parse(policy.publish_since) - SUBMIT_LEAD_MS;
    const candidates = [];
    for (const item of await ops.scanReceipts({ sinceMs, settled: record.settledPublishIds(policy.policy_sha256) })) {
      if (STEWARD_JOB.test(item.id)) { ineligible(item.id, 'steward_job'); continue; }
      candidates.push(item);
    }
    const options = {
      onUnreadable: (id, error) => errors.push({ object: id, message: `its state could not be read: ${first(error?.message)}` }),
      // The bridge answered for this one receipt with an error. It is written down under this policy, so the job is not asked about
      // every pass, and it is reported once, the first time.
      onItemError: (id, message) => {
        if (!record.get(`ineligible:${id}`)) errors.push({ object: id, message: `its owner state could not be read: ${first(message)}` });
        ineligible(id, `owner_state_error: ${first(message)}`, { policyBound: true });
      },
    };
    for (const job of await ops.statuses(candidates, options)) {
      if (job.status === 'cancelled') { ineligible(job.id, 'cancelled'); continue; }
      if (job.status !== 'finished') continue;
      await guard(job.id, () => publishOne(job.id));
    }
  });

  // A job that can never publish is written down once, so later passes do not fetch it again. `policyBound` reasons depend on
  // the policy file and are forgotten when it changes.
  function ineligible(id, reason, { policyBound = false } = {}) {
    write(() => record.note(`ineligible:${id}`, id, 'ineligible', JSON.stringify({ reason, ...(policyBound ? { policy: policy.policy_sha256 } : {}) })));
  }

  async function publishOne(id) {
    const key = `publish:${id}`, row = record.get(key);
    if (row && (row.state === 'done' || row.state === 'terminal')) return;
    if (!retryDue(row)) { act(id, 'publish', key, 'waiting_to_retry', 'waiting'); return; }
    const excluded = record.get(`excluded:${id}`);
    if (excluded && stillExcluded(excluded, id)) return;
    const got = await ops.getJob(id);
    const input = got?.assignment?.inputs?.[0], art = got?.report?.workspace_evidence?.patch_artifact;
    const entry = input?.github_repo ? repoPolicy(policy, input.github_repo) : null;
    if (got?.status !== 'finished') return;
    if (!entry?.publish) { ineligible(id, 'repository_not_published', { policyBound: true }); return; }
    if (got.revised_by) { ineligible(id, 'revised'); return; }
    if (got.cancellation_requested === true) { ineligible(id, 'cancelled'); return; }
    if (got.assignment?.execution_scope !== 'implementation') { ineligible(id, 'not_implementation'); return; }
    if (!art?.artifact_id) { ineligible(id, 'no_patch'); return; }
    if (!(Date.parse(got.report?.created_at) >= Date.parse(policy.publish_since))) { ineligible(id, 'finished_before_publish_since', { policyBound: true }); return; }
    const pattern = entry.exclude.find(item => excludeMatcher([item])(id));
    if (pattern) {
      write(() => record.note(`excluded:${id}`, id, 'excluded', JSON.stringify({ pattern, repo: entry.name })));
      act(id, 'publish', key, 'excluded');
      return;
    }
    if (dryRun) { act(id, 'publish', key, 'would_publish'); return; }
    const preparedKey=`publication_prepared:${id}`;
    const prepared=parse(record.get(preparedKey)?.detail);
    const authority={patch:art.sha256,policy:policy.policy_sha256,entry:entry.name,clone:entry.clone,prBase:entry.pr_base??null,grant:ops.grantFingerprint?.()??''};
    if(prepared.operation) {
      // Only the owner's exact core receipt can mark the prepared head as published.
      const receipt=await ops.readPublicationReceipt?.(id,prepared.operation);
      const exact=prepared.authority?.patch===art.sha256&&prepared.repo===entry.name&&
        receipt?.op_id===prepared.operation&&receipt.request_id===id&&receipt.repo===prepared.repo&&
        receipt.branch_ref==='refs/heads/'+prepared.branch&&receipt.commit_oid===prepared.head&&
        receipt.intent_fields?.[6]==='refs/heads/'+prepared.base;
      if(exact&&receipt.terminal==='published'&&receipt.stage==='observed_draft'&&exactPr(receipt.pr_url,prepared.repo)) {
        const pr=pullNumber(receipt.pr_url);
        record.addPushed(entry.name,pr,prepared.head);
        record.settle(key,'done',JSON.stringify({url:receipt.pr_url,pr,branch:prepared.branch,head:prepared.head}));
        act(id,'publish',key,'recovered exact published draft receipt','published');
        return;
      }
      if(exact&&receipt.terminal==='published'&&receipt.stage==='observed_branch'&&!receipt.pr_url) {
        record.settle(key,'done',JSON.stringify({url:null,pr:null,repo:entry.name,branch:prepared.branch,head:prepared.head,base:prepared.base}));
        act(id,'publish',key,'recovered exact published branch receipt','published');
        return;
      }
      if((receipt&&!exact) || JSON.stringify(prepared.authority)!==JSON.stringify(authority)) {
        act(id,'publish',key,'publication_authority_changed: review the original prepared record','needs_owner');
        return;
      }
    }
    if(prepared.operation&&row?.attempts>=MAX_PUBLISH_ERROR_ATTEMPTS) {
      act(id,'publish',key,'publication_readback_pending: retry cap reached; review the original prepared record','needs_owner');
      return;
    }
    const recordPrepared=next=>{
      if(!next.operation||next.repo!==entry.name||!fullHead(next.head)) throw new Error('steward could not record exact publication candidate');
      const value=JSON.stringify({...next,authority});
      if(prepared.operation&&JSON.stringify(prepared)!==value) throw new Error('steward publication candidate changed; review the original prepared record');
      if(!prepared.operation) record.note(preparedKey,id,'publication_prepared',value);
    };
    write(() => record.forget(`excluded:${id}`));
    const intent = record.begin({ key, object: id, action: 'publish', input: art.sha256 ?? art.artifact_id });
    // A row still in `intent` was begun by a pass that died. A loop of such deaths ends at the same cap as a loop of errors.
    if (intent.attempts > MAX_PUBLISH_ERROR_ATTEMPTS) {
      record.settle(key, 'terminal', JSON.stringify({ reason: 'gave_up', message: 'the pass was interrupted every time' }));
      throw new Error(`publish gave up after ${intent.attempts - 1} interrupted attempts`);
    }
    let result;
    try { result = await ops.materialize({ id, clone: entry.clone, prBase: entry.pr_base ?? null, recordPrepared }); }
    catch (error) {
      // The base commit is not on the pull request base yet, or could not be fetched: the branch or the network can change that.
      if (WAITING_CODES.has(error?.local_code)) { waitRetry(key, error.local_code, { message: first(error.message) }); act(id, 'publish', key, `waiting: ${first(error.message)}`, 'waiting'); return; }
      if (branchExists(error) && !record.get(preparedKey)) { record.settle(key, 'terminal', JSON.stringify({ reason: 'branch_pushed_draft_unconfirmed', message: first(error.message) })); act(id, 'publish', key, 'branch_pushed_draft_unconfirmed', 'needs_owner'); return; }
      if (terminalError(error)) { record.settle(key, 'terminal', JSON.stringify({ reason: error.local_code ?? error.publicationCode ?? 'refused', message: first(error.message) })); act(id, 'publish', key, `refused: ${first(error.message)}`); return; }
      if (intent.attempts >= MAX_PUBLISH_ERROR_ATTEMPTS && !record.get(preparedKey)) { record.settle(key, 'terminal', JSON.stringify({ reason: 'gave_up', message: first(error.message) })); throw new Error(`publish gave up after ${intent.attempts} attempts: ${first(error.message)}`); }
      settleRetry(key, 'error', { message: first(error.message) });
      throw error;
    }
    const checkpoint=parse(record.get(preparedKey)?.detail);
    if(checkpoint.operation&&(result?.pr_url||result?.published)&&
      (result.verified_head_sha!==checkpoint.head||result.branch!==checkpoint.branch||
        (result.pr_url&&!exactPr(result.pr_url,checkpoint.repo)))) {
      settleRetry(key,'publication_receipt_mismatch');
      act(id,'publish',key,'publication_receipt_mismatch: use the exact core receipt','needs_owner');
      return;
    }
    if (result?.pr_url) {
      const pr = pullNumber(result.pr_url);
      if (pr && result.verified_head_sha) record.addPushed(entry.name, pr, result.verified_head_sha);
      record.settle(key, 'done', JSON.stringify({ url: result.pr_url, pr, branch: result.branch, head: result.verified_head_sha }));
      // A leftover the publication step could not clean up is said out loud, not dropped.
      act(id, 'publish', key, `published ${result.pr_url}${result.warnings?.length ? ` (warning: ${result.warnings.join('; ')})` : ''}`, 'published');
      return;
    }
    if (result?.published && result.verified_head_sha) {
      // The owner's grant allows the branch and no draft: there is no pull request for the steward to watch or repair.
      record.settle(key, 'done', JSON.stringify({ url: null, pr: null, repo: entry.name, branch: result.branch, base: result.target_base ?? entry.pr_base ?? null, head: result.verified_head_sha }));
      act(id, 'publish', key, `published branch ${result.branch} (no pull request: the grant does not allow a draft)`, 'published');
      return;
    }
    const reason = result?.decision?.reason ?? result?.reason ?? 'not_published';
    if (TERMINAL_REASONS.has(reason)) {
      record.settle(key, 'terminal', JSON.stringify({ reason })); act(id, 'publish', key, `refused: ${reason}`);
      if (OWNER_ALERT_REASONS.has(reason)) { refused.push({ object: id, reason }); counts.needs_owner++; }
      return;
    }
    waitRetry(key, reason);
    act(id, 'publish', key, `waiting: ${reason}`, 'waiting');
  }

  // The job a branch belongs to. A legacy branch (dalan/<request id>) names it; a content-addressed branch (dalan/v1/<hash>) is mapped
  // through the record of what was published, never by parsing the name. A branch with no record belongs to no known job.
  function idForBranch(branch, repo) {
    const legacy = legacyRequestId(branch);
    if (legacy) return legacy;
    for (const row of record.byAction('publish')) if (row.state === 'done' && parse(row.detail).branch === branch) return row.key.slice('publish:'.length);
    return ops.requestIdForBranch?.(branch, repo) ?? null;
  }

  // When autonomous discovery cannot prove publisher identity, reconcile
  // only durable exact receipts through the ordinary number-scoped reader.
  // Historical publication evidence does not authorize new repair, use or
  // publish effects under this read path.
  if (ops.getRecordedPull) {
    const wanted = new Map();
    for (const row of record.byAction('publish')) {
      if (row.state !== 'done' || row.key !== 'publish:' + row.object) continue;
      const {url,pr,head,branch} = parse(row.detail);
      const match = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,8})$/.exec(url ?? '');
      if (!match || pr !== Number(match[2]) || !/^[a-f0-9]{40}$/.test(head ?? '') ||
          typeof branch !== 'string' || !branch) continue;
      const entry = repoPolicy(policy, match[1]);
      if (!entry || !(entry.repair || entry.publish && entry.decide_merged) ||
          !record.isPushed(entry.name,pr,head)) continue;
      const object = entry.name + '#' + pr, prior = wanted.get(object);
      const receipt = {id:row.object,entry,url,pr,head,branch};
      // Ambiguous original jobs or intent for the same number are not authority.
      wanted.set(object,prior === undefined ? receipt : null);
    }
    for (const [object,receipt] of wanted) {
      if (!receipt) continue;
      await guard(object, async () => {
        const {id,entry,url,pr,head,branch} = receipt;
        if (!(await ops.owns(id))) return;
        const pull = await ops.getRecordedPull(entry.name,pr);
        if (pull?.number !== pr || pull.url?.toLowerCase() !== url.toLowerCase() ||
            pull.headSha !== head || pull.head !== branch || pull.isCrossRepository !== false ||
            pull.headRepositoryOwner?.toLowerCase() !== entry.name.split('/')[0].toLowerCase()) return;
        const state = pull.state === 'merged' && pull.merged === true ? 'merged'
          : pull.merged === false && ['open','closed'].includes(pull.state) ? pull.state : null;
        if (state) act(object,'reconcile_pull','reconcile:'+object,'observed_'+state);
      });
    }
  }

  // ---- 2. Repair failing pull requests ----
  for (const [name, entry] of Object.entries(policy.repos)) {
    if (ops.getRecordedPull || !entry.repair) continue;
    await guard(name, async () => {
      for (const pull of await pullsOf(name)) await guard(`${name}#${pull.number}`, () => repairOne(name, entry, pull));
    });
  }

  async function repairOne(repo, entry, pull) {
    const id = idForBranch(pull.head, repo), obj = `${repo}#${pull.number}`;
    if (!id || pull.state !== 'open' || pull.merged) return;
    if (!(await owned(id))) return;
    const state = value => write(() => record.note(`pr:${obj}`, obj, 'pr_state', value));
    // 1. A commit Dalan did not publish or push means a person took the branch.
    if (!record.isPushed(repo, pull.number, pull.headSha)) {
      const key = `human_owned:${obj}`;
      if (!record.get(key)) { write(() => record.begin({ key, object: obj, action: 'human_owned', input: pull.headSha })); write(() => record.settle(key, 'terminal', pull.headSha)); act(obj, 'human_owned', key, `head ${head7(pull.headSha)} was not pushed by Dalan`); }
      state('human_owned');
      return;
    }
    if (record.get(`human_owned:${obj}`)) { state('human_owned'); return; }
    const currentHead = head12(pull.headSha);
    for (const row of record.byAction('fix_job', obj)) {
      if ((row.state === 'intent' || row.state === 'retry') && !row.key.endsWith(`:${currentHead}`)) write(() => record.settle(row.key, 'terminal', 'superseded: the branch moved'));
    }
    // 2. Apply a finished fix, or note that one is still running. A job for this head that ends without a usable patch, or whose
    //    patch cannot be applied, hands the pull request to the owner and is not sent again for this head.
    let running = false, held = false, stopped = null;
    const stop = (applyKey, fixId, reason, message) => {
      write(() => {
        if (!record.get(applyKey)) record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: fixId });
        record.settle(applyKey, 'terminal', JSON.stringify({ reason, message }));
      });
      act(obj, 'needs_owner', applyKey, message, 'needs_owner');
      stopped = stopped ?? message;
    };
    for (const job of record.byAction('fix_job', obj).filter(row => row.state === 'done')) {
      const fixId = parse(job.detail).request_id ?? fixIdOf(job.key, obj);
      const applyKey = `apply:${fixId}`, applied = record.get(applyKey), forThisHead = job.key.endsWith(`:${currentHead}`);
      if (applied?.state === 'done') continue;
      if (applied?.state === 'terminal') {
        // A stop for this head stays a stop; anything else is finished business.
        const detail = parse(applied.detail);
        if (forThisHead && detail.reason && detail.reason !== 'superseded') stopped = stopped ?? detail.message;
        continue;
      }
      if (applied?.state === 'retry' && !retryDue(applied)) { act(obj, 'apply_fix', applyKey, 'waiting_to_retry', 'waiting'); running = held = true; continue; }
      // A merge job from an earlier version is not used: the steward never builds a merge.
      if (job.key.startsWith('merge:')) { write(() => { if (!record.get(applyKey)) record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: fixId }); record.settle(applyKey, 'terminal', JSON.stringify({ reason: 'superseded' })); }); continue; }
      const got = await ops.getJob(fixId);
      const settleOld = reason => write(() => { if (!record.get(applyKey)) record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: fixId }); record.settle(applyKey, 'terminal', JSON.stringify({ reason })); });
      if (got.status !== 'finished') {
        if (got.status === 'cancelled' || got.status === 'failed') {
          if (forThisHead) stop(applyKey, fixId, 'no_patch', `fix job ${fixId} returned no patch`); else settleOld('superseded');
          continue;
        }
        running = true; continue;
      }
      const art = got.report?.workspace_evidence?.patch_artifact, baseSha = got.assignment?.inputs?.[0]?.base_sha;
      if (got.report?.outcome !== 'completed' || !art?.artifact_id) {
        if (forThisHead) stop(applyKey, fixId, 'no_patch', `fix job ${fixId} returned no patch`); else settleOld('superseded');
        continue;
      }
      // A fix is made against the branch head and is stale once the branch head moved.
      const madeAgainst = baseSha;
      if (madeAgainst !== pull.headSha) {
        if (forThisHead) stop(applyKey, fixId, 'wrong_base', `fix job ${fixId} was made for ${head7(madeAgainst)}, not for the branch head ${head7(pull.headSha)}`);
        else { write(() => { if (!record.get(applyKey)) record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: fixId }); record.settle(applyKey, 'terminal', 'fix_stale'); }); act(obj, 'fix_stale', applyKey, `fix was made for ${head7(madeAgainst)}, the branch is at ${currentHead}`); }
        continue;
      }
      if (dryRun) { act(obj, 'apply_fix', applyKey, 'would_apply'); running = true; continue; }
      const intent = record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: art.sha256 ?? fixId });
      if (intent.attempts > MAX_APPLY_ERROR_ATTEMPTS) {
        stop(applyKey, fixId, 'gave_up', `fix job ${fixId} could not be applied: the pass was interrupted ${intent.attempts - 1} times`);
        continue;
      }
      let outcome;
      try {
        outcome = await ops.buildFix({ clone: entry.clone, repo, branch: pull.head, expectedSha: pull.headSha, got, art, message: `Fix CI on ${pull.head} (${fixId})` });
      } catch (error) {
        // One bad fix never stops the rest of this pull request. A refusal that cannot change ends here; anything else is tried
        // again, up to a cap.
        const message = first(error?.message ?? error);
        if (APPLY_REFUSALS.has(error?.local_code)) stop(applyKey, fixId, 'apply_refused', error.local_code === 'merge_drops_changes' ? message : `fix job ${fixId} cannot be applied: ${message}`);
        else if (OWNER_SETTING_REFUSALS.has(error?.local_code)) {
          const note = `fix job ${fixId} cannot be applied: ${message}`;
          write(() => waitRetry(applyKey, error.local_code, { message }));
          act(obj, 'needs_owner', applyKey, note, 'needs_owner');
          stopped = stopped ?? note;
        } else if (intent.attempts >= MAX_APPLY_ERROR_ATTEMPTS) {
          stop(applyKey, fixId, 'gave_up', `fix job ${fixId} could not be applied after ${intent.attempts} attempts: ${message}`);
          errors.push({ object: obj, message: `applying ${fixId} gave up after ${intent.attempts} attempts: ${message}` });
        } else {
          settleRetry(applyKey, 'error', { message });
          errors.push({ object: obj, message: `applying ${fixId}: ${message}` });
          running = true;
        }
        continue;
      }
      if (outcome.stale) { record.settle(applyKey, 'terminal', 'fix_stale'); act(obj, 'fix_stale', applyKey, 'the branch moved before the fix was built'); state('waiting'); return; }
      // The steward never writes to the branch. The fix stays a recorded result for the owner.
      const readyMessage = `fix ready: commit ${head7(outcome.sha)} for ${pull.head} was built from job ${fixId} and kept in ${entry.clone}; nothing was pushed. Fix: read it with dalan get ${fixId}, then apply it with dalan apply ${fixId}`;
      write(() => record.settle(applyKey, 'terminal', JSON.stringify({ reason: 'fix_ready', sha: outcome.sha, job: fixId, message: readyMessage })));
      act(obj, 'fix_ready', applyKey, readyMessage, 'needs_owner');
      stopped = stopped ?? readyMessage;
      continue;
    }
    if (stopped) { state('needs_owner'); return; }
    if (running) { state('fix_running'); if (!held) act(obj, 'wait', `pr:${obj}`, 'a fix job is running', 'waiting'); return; }
    // 3. A conflict with the base branch comes first: checks on a conflicting head do not test what will be merged.
    // The steward does not merge or rewrite to recover: the conflict is recorded once for this head and the owner resolves it.
    if (pull.mergeable === 'conflicting') {
      const conflictKey = `conflict:${obj}:${currentHead}`;
      const message = `the pull request conflicts with ${pull.base}; the steward does not merge or rewrite the branch. Fix: resolve it yourself on a checkout of ${pull.head}, or submit the work again on the current ${pull.base}`;
      write(() => { if (!record.get(conflictKey)) { record.begin({ key: conflictKey, object: obj, action: 'conflict', input: pull.headSha }); record.settle(conflictKey, 'terminal', JSON.stringify({ reason: 'conflict', message })); } });
      act(obj, 'conflict', conflictKey, message, 'needs_owner');
      state('needs_owner');
      return;
    }
    // 4. Checks still running.
    if (pull.checks.some(check => check.state === 'pending')) { state('waiting_checks'); act(obj, 'wait', `pr:${obj}`, 'checks are running', 'waiting'); return; }
    // 5. Failed checks. A cancelled check was replaced by a newer run, so it is not a failure.
    const failed = pull.checks.filter(check => check.state === 'failed');
    if (!failed.length) { state('passing'); return; }
    const onBase = await baseFailures(repo, entry.pr_base ?? null);
    const own = failed.filter(check => !onBase.has(checkKey(check.workflow, check.name)));
    if (own.length) { await submit('fix', { repo, entry, pull, obj, state, failed: own }); return; }
    state('blocked_by_default_branch');
    act(obj, 'blocked_by_default_branch', `pr:${obj}`, `${failed.map(check => check.name).join(', ')} also fail on the base branch`, 'waiting');
  }

  // A job's request ID is recoverable from its key: fix:<repo>#<pr>:<head12> -> steward-fix-<repo>-<repohash8>-<pr>-<head12>.
  function fixIdOf(key, obj) {
    const [kind, , head] = key.split(':'), [repo, pr] = obj.split('#');
    return requestIdFor(kind, repo, Number(pr), head);
  }

  function noEvidence(key, obj, state) {
    const attempts = record.begin({ key, object: obj, action: 'fix_job', input: NO_EVIDENCE }).attempts;
    if (attempts >= MAX_NO_EVIDENCE_PASSES) {
      record.settle(key, 'terminal', JSON.stringify({ reason: NO_EVIDENCE, passes: attempts }));
      state('needs_owner');
      act(obj, 'needs_owner', key, `no failure evidence after ${attempts} passes: the logs of the failed checks could not be read`, 'needs_owner');
      return;
    }
    settleRetry(key, NO_EVIDENCE);
    state('waiting_checks');
    act(obj, 'wait', key, `no failure evidence yet (pass ${attempts} of ${MAX_NO_EVIDENCE_PASSES}); no fix job sent`, 'waiting');
  }

  async function submit(kind, { repo, entry, pull, obj, state, failed }) {
    const key = `${kind}:${obj}:${head12(pull.headSha)}`, requestId = requestIdFor(kind, repo, pull.number, pull.headSha);
    let row = record.get(key);
    if (row?.state === 'done') { state('fix_running'); return; }
    if (row?.state === 'terminal') { state(parse(row.detail).reason === NO_EVIDENCE ? 'needs_owner' : 'waiting'); return; }
    // Jobs that were never sent (no failure evidence yet) do not use up the budget.
    const originalId=idForBranch(pull.head,repo);
    const original=originalId&&await ops.getJob(originalId);
    const assignment=original?.assignment, paths=assignment?.scope_paths;
    const scopeSafe=Array.isArray(paths)&&paths.length>0&&!paths.includes('.')&&
      !assignment.deny_path_terms?.length&&!assignment.output_paths?.length&&!assignment.scope_excluded?.length&&
      !assignment.read_paths?.length&&assignment.paged_read_scope!==true;
    const sameAuthority=original?.request_id===originalId&&original.status==='finished'&&!original.revised_by&&
      !original.cancellation_requested&&!original.authority_revoked&&assignment?.execution_scope==='implementation'&&
      assignment.inputs?.length===1&&assignment.inputs[0].github_repo===repo&&
      original.target_worker===entry.repair.worker&&original.execution===entry.repair.execution&&scopeSafe;
    const snapshot=sameAuthority?JSON.stringify({originalId,repo,head:pull.headSha,paths,worker:original.target_worker,
      execution:original.execution,policy:policy.policy_sha256,grant:ops.grantFingerprint?.()??''}):null;
    const scopeKey='repair_scope:'+key, priorScope=record.get(scopeKey)?.detail;
    if(!snapshot||(row?.payload&&!priorScope)||(priorScope&&priorScope!==snapshot)) {
      state('needs_owner');
      act(obj,'needs_owner',key,'repair_authority_changed: verify the original worker, execution and repository write scope','needs_owner');
      return;
    }
    const used = record.byAction('fix_job', obj).filter(item => item.payload).length;
    if (!row?.payload && used >= entry.repair.max_fix_attempts) {
      const stopKey = `needs_owner:${obj}`;
      if (!record.get(stopKey)) { write(() => { record.begin({ key: stopKey, object: obj, action: 'needs_owner', input: String(used) }); record.settle(stopKey, 'terminal', `${used} fix jobs used`); }); }
      state('needs_owner');
      act(obj, 'needs_owner', stopKey, `${used} of ${entry.repair.max_fix_attempts} fix jobs used`, 'needs_owner');
      return;
    }
    if (dryRun) { act(obj, 'submit_fix', key, 'would_submit'); return; }
    if (!row?.payload) {
      // A fix brief with no failure in it only gets a blocked job back. Wait for the logs; they often appear a minute later.
      const failures = await ops.failureBrief(repo, failed);
      if (!failures.evidence) { noEvidence(key, obj, state); return; }
      const brief = fixBrief({ repo, pull, failures: failures.text });
      const payload = JSON.stringify({ schema_version: 1, request_id: requestId, brief, inputs: [{ github_repo: repo, base_sha: pull.headSha }],
        expected_output: 'A patch against the pinned base commit that fixes the problem described in the brief.',
        execution_scope: 'implementation', scope_paths: paths });
      if(!priorScope) record.note(scopeKey,obj,'repair_scope',snapshot);
      row = record.begin({ key, object: obj, action: 'fix_job', input: payload, payload });
    } else row = record.begin({ key, object: obj, action: 'fix_job', input: row.payload, payload: row.payload });
    // The stored bytes are the job: a retry never rebuilds a brief for an ID already used.
    try { await ops.submit({ payload: row.payload, worker: original.target_worker, execution: original.execution }); }
    catch (error) { record.settle(key, 'retry', first(error.message)); throw error; }
    record.settle(key, 'done', JSON.stringify({ request_id: requestId, expected_head: pull.headSha }));
    state('fix_running');
    act(obj, 'submit_fix', key, `submitted ${requestId}`, 'fix_submitted');
  }

  // ---- 3. Record decisions for merged work ----
  for (const [name, entry] of Object.entries(policy.repos)) {
    if (ops.getRecordedPull || !entry.decide_merged || !(entry.publish || entry.repair)) continue;
    await guard(name, async () => {
      for (const pull of await pullsOf(name)) {
        if (!pull.merged && pull.state !== 'closed') continue;
        await guard(`${name}#${pull.number}`, async () => {
          const id = idForBranch(pull.head, name), obj = `${name}#${pull.number}`;
          if (!id) return;
          if (!(record.get(`publish:${id}`)?.state === 'done' || record.byAction('fix_job', obj).length)) return;
          // A known/adopted or locally built head is not evidence this job was used.
          const published=parse(record.get(`publish:${id}`)?.detail);
          if(published.head!==pull.headSha || published.pr!==pull.number || published.branch!==pull.head ||
            published.url!==pull.url || !record.isPushed(name,pull.number,pull.headSha)) return;
          write(() => record.note(`pr:${obj}`, obj, 'pr_state', pull.merged ? 'merged' : 'closed'));
          const jobs = [id];
          if (!jobs.length || jobs.every(jobId => record.get(`decide:${jobId}`)?.state === 'done')) return;
          let note = `merged in ${pull.url}`;
          if (!pull.merged) {
            // Closed without a merge. The changes may still have landed (folded into another pull request, or squashed by hand), so
            // the steward records `applied` only when the base already holds them, and otherwise records nothing: whether closed work
            // was useful is the owner's call, and the bridge's own sweep marks it stale.
            // The base tip is read once per pass for each base branch, and a pull request is merged against it only when the base tip
            // or its head changed since the last check, so closed pull requests cost one remote read per base branch per pass.
            const tipKey = `${name}\0${pull.base}`;
            if (!baseTips.has(tipKey)) baseTips.set(tipKey, await ops.baseTip(name, entry, pull.base));
            const baseTip = baseTips.get(tipKey), checkKey = `onbase:${obj}`, seen = `${baseTip} ${pull.headSha}`;
            const onBase = baseTip == null ? null
              : record.get(checkKey)?.detail === seen ? false : await ops.changesOnBase(name, entry, pull, baseTip);
            if (onBase !== true) {
              if (onBase === false && !dryRun && record.get(checkKey)?.detail !== seen) write(() => record.note(checkKey, obj, 'onbase_checked', seen));
              if (dryRun) act(obj, 'decide', `decide:${obj}`, onBase === false ? 'would_leave_undecided (closed; its changes are not on the base)' : 'would_leave_undecided (closed; git could not tell)');
              return;
            }
            note = `pull request #${pull.number} closed; its changes are on ${pull.base}`;
          }
          for (const jobId of jobs) {
            // A merge is a use of the result: record it with the merge commit and where it can be seen (H-06).
            if (pull.merged && pull.mergeCommit) await integrate(jobId, pull.mergeCommit, pull.url);
            await decide(jobId, note);
          }
        });
      }
    });
  }

  // ---- 4. Record decisions for branches published without a pull request ----
  // A grant that allows the branch and no draft leaves no pull request, so sections 2 and 3 never see the job. The same test applies:
  // `applied` once the base already holds the branch's changes, otherwise nothing. The base tip is the one read for section 3, the
  // `onbase:` row keeps a "not on the base" answer, and nothing is written to the remote.
  for (const row of record.byAction('publish').filter(item => item.state === 'done')) {
    const detail = parse(row.detail), id = row.key.slice('publish:'.length), entry = detail.repo ? repoPolicy(policy, detail.repo) : null;
    if (detail.url !== null || !detail.branch || !detail.head || !detail.base || !entry?.decide_merged || !(entry.publish || entry.repair)) continue;
    if (record.get(`decide:${id}`)?.state === 'done') continue;
    await guard(`${detail.repo}@${detail.branch}`, async () => {
      const obj = `${detail.repo}@${detail.branch}`, tipKey = `${detail.repo}\0${detail.base}`;
      if (!baseTips.has(tipKey)) baseTips.set(tipKey, await ops.baseTip(detail.repo, entry, detail.base));
      const baseTip = baseTips.get(tipKey), checkKey = `onbase:${obj}`, seen = `${baseTip} ${detail.head}`;
      const onBase = baseTip == null ? null
        : record.get(checkKey)?.detail === seen ? false : await ops.changesOnBase(detail.repo, entry, { head: detail.branch, headSha: detail.head, base:detail.base }, baseTip);
      if (onBase !== true) {
        if (onBase === false && !dryRun && record.get(checkKey)?.detail !== seen) write(() => record.note(checkKey, obj, 'onbase_checked', seen));
        return;
      }
      await decide(id, `branch ${detail.branch} has no pull request; its changes are on ${detail.base}`);
    });
  }

  // `integrated`, once per job: the merge commit that holds the result and the pull request that shows it.
  async function integrate(jobId, revision, receipt) {
    const key = `integrate:${jobId}`;
    if (record.get(key)?.state === 'done') return;
    if (dryRun) { act(jobId, 'integrate', key, `would_record_integrated ${revision}`); return; }
    record.begin({ key, object: jobId, action: 'integrate', input: `${revision} ${receipt}` });
    try { await ops.integrated(jobId, revision, receipt); }
    catch (error) { record.settle(key, 'retry', first(error.message)); throw error; }
    record.settle(key, 'done', `${revision} ${receipt}`);
    act(jobId, 'integrate', key, `integrated (${revision.slice(0, 12)} in ${receipt})`, 'integrated');
  }

  // `applied`, once per job: the pull request merged, or it closed and the base already holds its changes. Decisions are append-only.
  async function decide(jobId, note) {
    const key = `decide:${jobId}`;
    if (record.get(key)?.state === 'done') return;
    if (dryRun) { act(jobId, 'decide', key, 'would_record_applied'); return; }
    record.begin({ key, object: jobId, action: 'decide', input: `applied ${note}` });
    try { await ops.decide(jobId, 'applied', note); }
    catch (error) { record.settle(key, 'retry', first(error.message)); throw error; }
    record.settle(key, 'done', note);
    act(jobId, 'decide', key, `applied (${note})`, 'decided');
  }

  return { actions, errors, counts, refused };
}
