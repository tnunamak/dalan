// One steward pass: publish finished patches, repair failing pull requests Dalan opened, record merged work.
// It is level-triggered and pure over `ops`: it reads the observed state, compares it with the record, and takes the next
// step. Every external effect has a key and an intent row written first, so a repeat pass cannot repeat it.
import { excludeMatcher, repoPolicy } from './steward-policy.mjs';
import { OWNER_DENIAL_CLASSIFICATION } from './owner-http-problems.mjs';
import { OWNER_STATE_INVALID_RESPONSE } from './steward-receipts.mjs';
import { OWNER_SETTING, actsOnOwnerSetting } from './delegated-frozen-requirements.mjs';
import { dealtWith } from './publication-proof.mjs';
import { openedByWorker } from './worker-self-push.mjs';
import { pullRequestFacts } from './no-pull-request.mjs';
import { sha256 } from './steward-record.mjs';
import { encodePublicationRef, legacyRequestId } from './publication-ref.mjs';

const HOUR_MS = 3600 * 1000;
// Records of a publication that the steward cannot use. The status names each one; GitHub is not asked about them.
const UNUSABLE_RECEIPTS = new Set(['publication_receipt_incomplete', 'repository_not_in_settings']);
const CLOSED_PULL_REREAD_MS = 24 * HOUR_MS;
// Why the steward does nothing for a pull request that it recorded. `publisher_proof_unreadable` is not here: it can pass by itself.
const PROOF_FAILURES = new Set(['publication_receipt_ambiguous', 'publication_receipt_unverified', 'recorded_pull_changed', 'recorded_base_unknown', 'recorded_head_changed',
  'recorded_repair_unverified', 'recorded_pull_identity_unverified', 'publisher_identity_unverified', 'branch_activity_unverified', 'branch_activity_unordered',
  'branch_head_activity_changed', 'publisher_push_identity_unverified', 'recorded_pull_state_unverified', 'merge_commit_unverified']);
// The ones that GitHub can answer differently a moment later, because its lists follow a push or a merge with a delay. They are asked
// again on each pass for an hour, then once a day like the others.
const LATE_ANSWERS = new Set(['branch_activity_unverified', 'branch_head_activity_changed', 'merge_commit_unverified']);
// The bridge refuses these for good: the job has a newer revision, or its use is already recorded with another commit.
const FINAL_DECISION_REFUSAL = /^(stale_revision|integrated_revision_conflict)\b/;
const STEWARD_JOB = /^steward-(?:fix|merge)-/;
// The base branch moved and the change no longer fits it, or is already in it: nothing was pushed and the owner decides.
// A refusal that cannot change; the others can change when the owner edits a grant or the policy.
const TERMINAL_REASONS = new Set(['relationship_ended', 'patch_outside_scope', 'report_not_completed', 'check_failed', 'check_receipt_absent', 'candidate_root_ancestor_untrusted', 'publication_intent_not_declared', 'publication_not_requested', 'draft_not_requested', 'github_files_changed', 'result_already_decided', 'already_on_target', 'already_in_pull_request', 'worker_opened_pull_request']);
// Final refusals only the owner can act on: the pass lists each job once, when it ends, and the bridge pages the owner with it.
const OWNER_ALERT_REASONS = new Set(['check_receipt_absent', 'check_failed', 'candidate_root_ancestor_untrusted', 'github_files_changed']);
const MAX_PUBLISH_ERROR_ATTEMPTS = 5;
const PREPARED_READBACK_GRACE_MS = 15 * 60_000; // Match the core reconciliation horizon; never retry from absence.
// A draft that only the owner's setting asks for waits this long for a free place (or for anything else), then stays a patch.
const OWNER_DRAFT_WAIT_MS = 3 * 24 * HOUR_MS;
const NO_EVIDENCE = 'no_failure_evidence';
const MAX_NO_EVIDENCE_PASSES = 3;
const LEGACY_OWNER_DENIALS_PER_PASS = 32;
const LEGACY_OWNER_DENIAL_CURSOR = 'legacy-owner-denial-cursor';
const MAX_DENIAL_OTHER_ERRORS = 5;
const OMISSION_REPORT_INTERVAL = 5;
const MAX_SCOPE_RETRIES = 24;
const MAX_APPLY_ERROR_ATTEMPTS = 5;
// Refusals that change when the owner or the world changes, so they are tried again: never final, never a failed attempt.
const WAITING_CODES = new Set(['base_not_on_pr_base', 'base_commit_unavailable', 'automatic_draft_off', 'open_pulls_unread']);
// An apply that cannot work however often it is tried: the patch itself.
const APPLY_REFUSALS = new Set(['patch_does_not_apply', 'patch_empty']);
// A publisher setting only the owner can change. The owner is told with the repair; the apply is tried again when the retry is due
// (an hour, or a changed policy), and spends no part of the automatic retry budget.
const OWNER_SETTING_REFUSALS = new Set(['publisher_credential_missing', 'publisher_credential_scope', 'publisher_identity_unusable', 'publisher_attestation_invalid']);
// Request IDs stay within the bridge's limit (`/^[-\w]{8,128}$/`).
const MAX_REQUEST_ID = 128;

const sameRepo = (a,b) => typeof a==='string' && typeof b==='string' && a.toLowerCase()===b.toLowerCase();
// Dalan answered and said no. A lost connection, a restart (503), a timeout or a full hour (429) says nothing about the job.
// Too many open jobs end by themselves, so that refusal is tried again for a day (once an hour) before the owner is told. Places held for
// repair after a fault do not: they need the owner, like any other refusal.
const waitsForRoom = error => error.code==='settlement_capacity_full' && error.subreason!=='repair_held_capacity' && ['declined','unconfirmed'].includes(error.request_certainty);
const FIX_CAPACITY_MAX = 24;
// `dalan submit` also refuses by itself, before it asks the bridge: no such worker, or a repository that the worker may not read (any more).
const definiteAnswer = error => error?.code==='refused_before_send' || Number.isInteger(error?.http_status) && error.http_status>=400 && error.http_status<500 && ![408,429].includes(error.http_status);
const normalizedInputs = inputs => Array.isArray(inputs) ? inputs.map(v=>({...v,github_repo:typeof v.github_repo==='string'?v.github_repo.toLowerCase():v.github_repo})) : inputs;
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
  const prefix = `steward-${kind}-`, tail = `-${sha256(String(repo).toLowerCase()).slice(0, 8)}-${pr}-${head12(head)}`;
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
  const counts = { published: 0, fix_submitted: 0, fix_applied: 0, decided: 0, integrated: 0, needs_owner: 0, waiting: 0 };
  const act = (object, action, key, result, count) => { actions.push({ object, action, key, result }); if (count) counts[count]++; };
  const guard = async (object, work) => { try { await work(); } catch (error) { errors.push({object,message:first(error?.message??error),
    ...(error?.code === OWNER_STATE_INVALID_RESPONSE ? {code:error.code} : {}),
    ...(/^steward_preview_(?:route_unqualified|credentials_unavailable|remote_unavailable)$/.test(error?.local_code??'')?{code:error.local_code}:{})}); } };
  const write = fn => { if (!dryRun) fn(); };
  const fingerprint = sha256(policy.policy_sha256 + (ops.grantFingerprint?.() ?? ''));
  const retryDue = row => {
    if (row?.state !== 'retry') return true;
    return parse(row.detail).fingerprint !== fingerprint || now().getTime() - Date.parse(row.updated_at) >= HOUR_MS;
  };
  const settleRetry = (key, reason, extra = {}, options) => record.settle(key, 'retry', JSON.stringify({ reason, fingerprint, ...extra }), options);
  // Reset the row's attempt counter in the same write; the independent retry budgets live in detail.
  const waitRetry = (key, reason, extra = {}) => settleRetry(key, reason, extra, { resetAttempts:true });
  const ended = key => ['done', 'terminal'].includes(record.get(key)?.state);
  const fixSentIn = new Set(); // Repositories that got a fix job in this pass: one each, so that old failing drafts do not all send one at once.
  const pullOpen = new Map(); // One answer of GitHub per recorded draft and pass.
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
  // A frozen duty is independent of today's freshly eligible scan. Resolve
  // it first, even if this repository, its cutoff or the owner grants changed.
  const preparedIds = new Set(record.byAction('publication_prepared').map(row => row.object));
  for (const id of preparedIds) await guard(id, () => recoverPrepared(id));
  const publishing = Object.values(policy.repos).some(entry => entry.publish);
  if (publishing) await guard('publish', async () => {
    // Stage at most four bounded pages before applying observations or publication effects.
    const pageSize = 125, maxPages = 4;
    const at = now().getTime(), publishSince = Date.parse(policy.publish_since);
    const legacyIds = new Set();
    const settled = record.settledPublishIds(policy.policy_sha256, { legacyOwnerDenials: legacyIds, evidenceStillApplies: evidence =>
      (evidence.reason === 'finished_before_publish_since' && Number.isFinite(evidence.finishedAt) && evidence.finishedAt < publishSince) ||
      (evidence.reason === 'repository_not_published' && typeof evidence.repo === 'string' && !repoPolicy(policy, evidence.repo)?.publish) });
    // Recheck ambiguous denials only through the ordinary receipt path. Preselect a rotating cohort from the
    // recorded IDs and treat the rest as settled for this scan, so the bound covers receipt-header reads as
    // well as owner-state calls; without this every legacy header would be opened on every pass.
    const legacy = [...legacyIds].sort();
    const previous = record.get(LEGACY_OWNER_DENIAL_CURSOR)?.detail ?? '';
    const next = legacy.findIndex(id => id > previous);
    const start = next < 0 ? 0 : next;
    const recheck = [...legacy.slice(start), ...legacy.slice(0, start)].slice(0, LEGACY_OWNER_DENIALS_PER_PASS);
    const recheckIds = new Set(recheck);
    for (const id of legacy) if (!recheckIds.has(id)) settled.add(id);
    for (const row of record.byAction('publish_observation')) {
      if (Date.parse(parse(row.detail).retry_at) > at) settled.add(row.object);
    }
    for (const row of record.byAction('excluded')) {
      if (stillExcluded(row, row.object)) settled.add(row.object);
    }
    const deferUntilNextPass = (id, reason) => write(() => record.note(
      `observe-publish:${id}`, id, 'publish_observation',
      JSON.stringify({ reason, retry_at: new Date(at + 15 * 60 * 1000).toISOString() }),
    ));
    const skipNames = new Set(record.byAction('publish_receipt_observation')
      .filter(row => Date.parse(parse(row.detail).retry_at) > at).map(row => row.object));
    const fileErrors = [], stewardJobs = [];
    const finishFileError = (name,diagnostic) => {
      errors.push({ object: name, message: 'its receipt could not be read as a private owner file', ...diagnostic });
      write(() => record.note(
        `observe-publish-file:${name}`, name, 'publish_receipt_observation',
        JSON.stringify({ retry_at: new Date(at + 15 * 60 * 1000).toISOString(), ...(diagnostic?.reason ? { reason: diagnostic.reason } : {}) }),
      ));
    };
    const cursor = parse(record.get('steward:receipt-scan-cursor')?.detail).name ?? null;
    let nextCursor;
    const candidates = [];
    for (const item of await ops.scanReceipts({ settled, limit: pageSize * maxPages, skipNames, onUnreadable: (...args) => fileErrors.push(args), cursor,
      onCursor: name => { nextCursor = name; },
    })) {
      if (settled.has(item.id)) continue;
      if (preparedIds.has(item.id)) continue;
      if (STEWARD_JOB.test(item.id)) { stewardJobs.push(item.id); continue; }
      candidates.push(item);
      if (candidates.length === pageSize * maxPages) break;
    }
    const observations = [];
    const options = {
      onOmitted: id => {
        if (!recheckIds.has(id)) { deferUntilNextPass(id, 'owner_state_unreadable'); return; }
        // A reply that omits this receipt says nothing about ownership. Keep it in the cohort, but
        // count this read attempt so it cannot keep later receipts from getting their turn.
        const detail = parse(record.get(`ineligible:${id}`)?.detail);
        const sinceReport = (detail.omissions_since_report ?? OMISSION_REPORT_INTERVAL) + 1;
        const report = sinceReport >= OMISSION_REPORT_INTERVAL;
        if (report) errors.push({ object: id, code: 'owner_state_omitted', message: 'the bridge omitted this receipt from its owner-state reply; it remains queued for recheck' });
        write(() => record.note(`ineligible:${id}`, id, 'ineligible', JSON.stringify({ ...detail, omissions_since_report: report ? 0 : sinceReport })));
      },
      onUnreadable: (id, error) => { deferUntilNextPass(id, 'owner_state_unreadable'); errors.push({ object: id, message: `its state could not be read: ${first(error?.message)}` }); },
      onItemError: (id, message, classification) => {
        const reason = first(message);
        // Only a recorded not_owned denial is cohort-bound; a legacy note for another error (for example
        // temporarily_unavailable) is not a denial and must not hide the job or suppress a fresh error.
        const detail = parse(record.get(`ineligible:${id}`)?.detail);
        const denialRow = detail.reason === 'owner_state_error: not_owned';
        if (reason === 'not_owned' && classification === OWNER_DENIAL_CLASSIFICATION) {
          if (!denialRow) errors.push({ object: id, message: `its owner state could not be read: ${reason}` });
          ineligible(id, 'owner_state_error: not_owned', { policyBound: true, classification });
          return;
        }
        if (reason === 'not_owned') {
          // An unclassified denial is ambiguous (an old bridge, or a newer steward than the bridge): never
          // upgrade it into a permanent refusal, but record it like a legacy denial so later passes recheck
          // it only inside the bounded cohort instead of re-asking every pass. Report it once, when first seen.
          if (!denialRow) errors.push({ object: id, message: `its owner state could not be read: ${reason}` });
          ineligible(id, 'owner_state_error: not_owned');
          return;
        }
        // Any other item error (for example temporarily_unavailable during an outage) is not conclusive for
        // a recorded denial: keep that row in its cohort rather than forgetting it into an unbounded
        // every-pass candidate. Only a conclusive status above or a proven denial forgets or upgrades a
        // denial row. But a permanent error misreported as temporary would then hide the job forever, so
        // count consecutive such errors on the row and re-report after a bounded number, then start the
        // count again. With no denial row, forget any stale note and report the error so the job is read
        // again on a later pass.
        if (denialRow) {
          const otherErrors = (Number(detail.other_errors) || 0) + 1;
          const report = otherErrors >= MAX_DENIAL_OTHER_ERRORS;
          if (report) errors.push({ object: id, message: `its owner state could not be read: ${reason}` });
          write(() => record.note(`ineligible:${id}`, id, 'ineligible', JSON.stringify({ ...detail, other_errors: report ? 0 : otherErrors })));
          return;
        }
        write(() => record.forget(`ineligible:${id}`));
        deferUntilNextPass(id, 'owner_state_unreadable');
        errors.push({ object: id, message: `its owner state could not be read: ${reason}` });
      },
    };

    const jobs = [];
    const staged = Object.fromEntries(Object.entries(options).map(([name, observe]) =>
      [name, (...args) => observations.push(() => observe(...args))]));
    for (let i = 0; i < candidates.length; i += pageSize) {
      jobs.push(...await ops.statuses(candidates.slice(i, i + pageSize), staged));
    }
    for (const args of fileErrors) finishFileError(...args);
    for (const id of stewardJobs) ineligible(id, 'steward_job');
    for (const observe of observations) observe();
    for (const job of jobs) {
      if (legacyIds.has(job.id)) write(() => record.forget(`ineligible:${job.id}`));
      if (job.status === 'cancelled') { ineligible(job.id, 'cancelled'); continue; }
      // The owner's check takes a few minutes at most: look again on the next pass.
      if (job.status === 'checking') continue;
      if (job.status !== 'finished') { deferUntilNextPass(job.id, 'not_finished'); continue; }
      const finishedAt = job.finished_at == null ? NaN : Date.parse(job.finished_at);
      if (Number.isFinite(finishedAt) && finishedAt < publishSince) {
        ineligible(job.id, 'finished_before_publish_since', { policyBound: true, evidence: { finishedAt } });
        continue;
      }
      await guard(job.id, () => publishOne(job.id));
    }
    // A filtered or capped scan is not evidence that a legacy receipt vanished.
    if (recheck.length) write(() => record.note(LEGACY_OWNER_DENIAL_CURSOR, 'owner-state', 'migration', recheck.at(-1)));
    if (nextCursor !== undefined) write(() => record.note('steward:receipt-scan-cursor', 'state', 'publish_scan_cursor', JSON.stringify({ name: nextCursor })));
  });
  if (errors.some(error => error.code === OWNER_STATE_INVALID_RESPONSE)) return { actions, errors, counts, refused };

  function ineligible(id, reason, { policyBound = false, classification, evidence = {} } = {}) {
    write(() => record.note(`ineligible:${id}`, id, 'ineligible', JSON.stringify({ reason, ...evidence, ...(policyBound ? { policy: policy.policy_sha256 } : {}), ...(classification ? { classification } : {}) })));
  }

  // How many drafts opened by the owner's setting may be open in this repository now, and the most the owner allows. null: GitHub did not
  // say, so none is opened. Every such publication left a prepared record before its first write; one still under way counts as open.
  // `except` is the job that asks: it does not stand in its own way.
  async function ownerDraftsOpen(repo, except) {
    let open = 0;
    for (const row of record.byAction('publication_prepared')) {
      const { authority, repo: at, branch } = parse(row.detail);
      if (row.object === except || !authority?.owner_setting || String(at).toLowerCase() !== repo.toLowerCase() || record.get(`owner_draft_closed:${row.object}`)) continue;
      const publish = record.get(`publish:${row.object}`);
      // Under way it holds its place. One that never settled is past the publication bound, so GitHub alone can say whether it is there.
      const settled = ['done', 'terminal'].includes(publish?.state);
      const lastStart = Math.max(Date.parse(row.created_at), Date.parse(publish?.updated_at) || 0);
      if (!settled && now().getTime() - lastStart < 2 * PREPARED_READBACK_GRACE_MS) { open++; continue; }
      if (!pullOpen.has(row.object)) {
        const { pr } = parse(publish.detail);
        try {
          const pull = pr ? await ops.getRecordedPull(repo, pr) : null;
          const state = pr ? (pull?.number === pr && ['open', 'closed', 'merged'].includes(pull.state) ? pull.state === 'open' : null)
            : (await ops.openPullsOfBranch(repo, branch)).length > 0;
          pullOpen.set(row.object, state);
        } catch { pullOpen.set(row.object, null); }
      }
      const state = pullOpen.get(row.object);
      if (state === null) return null;
      if (state) open++; else if (settled) write(() => record.note(`owner_draft_closed:${row.object}`, row.object, 'owner_draft_closed', at));
    }
    return open;
  }
  // The one gate for a draft nobody asked for by name. Returns true when it may start now.
  async function ownerDraftMayStart(id, entry) {
    const key = `publish:${id}`, waitKey = `owner_draft_wait:${id}`;
    if (!record.get(waitKey)) record.note(waitKey, id, 'owner_draft_wait', JSON.stringify({ repo: entry.name }));
    const open = await ownerDraftsOpen(entry.name, id);
    const reason = open === null ? 'open_drafts_unknown' : open >= entry.auto_draft.max_open ? 'max_open_drafts_reached' : null;
    if (now().getTime() - Date.parse(record.get(waitKey).created_at) >= OWNER_DRAFT_WAIT_MS) {
      stayPatch(id, reason ?? parse(record.get(key)?.detail).reason ?? 'waited_too_long', 'waited 3 days; ');
      return false;
    }
    if (reason) act(id, 'publish', key, `waiting: ${reason}`, 'waiting');
    return !reason;
  }
  function stayPatch(id, reason, why = '') {
    const key = `publish:${id}`;
    if (!record.get(key)) record.begin({ key, object: id, action: 'publish', input: id });
    record.settle(key, 'terminal', JSON.stringify({ reason }));
    act(id, 'publish', key, `stays a patch: ${why}${reason}`);
  }

  // A pass stopped between two steps of one publication. The same materialize run is entered again with the same candidate: the publication
  // record decides what was already sent, adopts it, and allows only a step that was never sent. Another candidate never takes its place.
  async function resumePrepared(id, prepared) {
    const key = `publish:${id}`, entry = repoPolicy(policy, prepared.repo);
    if (!entry?.publish || excludeMatcher(entry.exclude)(id)) return { said: 'this repository or job is not published now' };
    record.begin({ key, object: id, action: 'publish', input: prepared.authority?.patch ?? prepared.operation });
    pullOpen.delete(id);
    const recordPrepared = next => {
      for (const field of Object.keys(next)) if (next[field] !== prepared[field]) throw new Error('steward publication candidate already frozen; review the original prepared record');
    };
    let said;
    try {
      const result = await ops.materialize({ id, clone: entry.clone, prBase: entry.pr_base ?? null, recordPrepared, byName: !prepared.authority?.owner_setting });
      said = result?.published ? null : result?.reason ?? result?.decision?.reason ?? 'not_published';
    } catch (error) { said = TERMINAL_REASONS.has(error?.local_code) ? error.local_code : first(error?.message ?? error); }
    settleRetry(key, 'resumed', { ...(said ? { message: said } : {}) });
    return { said };
  }

  async function recoverPrepared(id, resumed = null) {
    const key='publish:'+id,row=record.get(key);
    if (row?.state==='done'||row?.state==='terminal') return;
    const checkpoint=record.get('publication_prepared:'+id), prepared=parse(checkpoint?.detail);
    const owner = (reason, permanent=false) => {
      if (permanent) { if (!row) record.begin({key,object:id,action:'publish',input:prepared.authority?.patch??prepared.patch_sha256??prepared.operation});
        record.settle(key,'terminal',JSON.stringify({reason,operation:prepared.operation})); }
      act(id,'publish',key,reason+': review the original prepared publication','needs_owner');
    };
    if (!prepared.operation) return dryRun
      ? act(id,'publish',key,'would_leave_prepared_publication_unverified') : owner('publication_checkpoint_unverified');
    if (dryRun) { act(id,'publish',key,'would_recover_exact_prepared_receipt'); return; }
    let receipt;
    try { receipt=await ops.readPublicationReceipt?.(id,prepared.operation); }
    catch { return owner('publication_readback_unavailable'); }
    // No receipt at all: the pass stopped before it reserved anything, so nothing was ever sent.
    if (receipt === null && row) {
      if (resumed && (TERMINAL_REASONS.has(resumed.said) || resumed.said === 'automatic_draft_off')) return stayPatch(id, resumed.said);
      if (row.attempts >= MAX_PUBLISH_ERROR_ATTEMPTS && retryDue(row)) return owner('publication_readback_unavailable', true);
      if (!resumed && retryDue(row)) {
        // It may have lost its place while it was stopped, so it asks for one again like a job that starts.
        const entry = repoPolicy(policy, prepared.repo ?? '');
        if (prepared.authority?.owner_setting && entry?.auto_draft && !(await ownerDraftMayStart(id, entry))) return;
        return recoverPrepared(id, await resumePrepared(id, prepared));
      }
      act(id, 'publish', key, `publication_readback_pending: nothing was sent yet; tried again within an hour${resumed?.said ? ` (${resumed.said})` : ''}`, 'waiting');
      return;
    }
    if (!receipt) {
      const recorded=Date.parse(checkpoint?.created_at);
      if (!Number.isFinite(recorded)||now().getTime()-recorded>=PREPARED_READBACK_GRACE_MS) return owner('publication_readback_unavailable');
      act(id,'publish',key,'publication_readback_pending: no receipt yet; no new publication attempted','waiting');
      return;
    }
    let got;
    try { got=await ops.getJob(id); } catch { return owner('publication_patch_unverified'); }
    const art=got?.report?.workspace_evidence?.patch_artifact, input=got?.assignment?.inputs?.[0];
    const fields=receipt.intent_fields, binding=receipt.binding;
    // A legacy receipt with no recorded selection is read from its stage alone, and only when the pull request
    // URL agrees with that stage: an observed branch carrying a URL (or an observed draft without its exact
    // URL) is inconsistent evidence, never a draft to terminal.
    const inferred=(receipt.stage==='observed_draft'||receipt.stage==='reserved_draft')
      ? (!receipt.pr_url||exactPr(receipt.pr_url,prepared.repo)?'draft':null)
      : (receipt.stage==='observed_branch'||receipt.stage==='reserved_branch')
        ? (!receipt.pr_url?'branch':null)
        : (exactPr(receipt.pr_url,prepared.repo)?'draft':!receipt.pr_url?'branch':null);
    const selected=binding?.effect?.selected??prepared.selected_effect??inferred;
    let named;
    try { named=encodePublicationRef(fields); } catch {}
    const exact=got?.request_id===id && typeof art?.sha256==='string' && /^[a-f0-9]{64}$/.test(art.sha256) &&
      prepared.authority?.patch===art.sha256 && (prepared.patch_sha256==null||prepared.patch_sha256===art.sha256) &&
      typeof prepared.repo==='string' && typeof input?.github_repo==='string' &&
      input.github_repo.toLowerCase()===prepared.repo.toLowerCase() &&
      receipt.op_id===prepared.operation && receipt.op_id===id+'~'+receipt.generation && receipt.request_id===id &&
      String(receipt.repo).toLowerCase()===prepared.repo.toLowerCase() &&
      named?.ref===receipt.branch_ref && receipt.branch_ref==='refs/heads/'+prepared.branch &&
      named?.sha256===receipt.intent_sha256 && receipt.commit_oid===prepared.head &&
      fields?.[6]==='refs/heads/'+prepared.base && fields[7]===input.base_sha && fields[8]===id &&
      fields[9]===receipt.generation && fields[10]===prepared.head &&
      (prepared.generation==null||prepared.generation===receipt.generation) &&
      (prepared.intent_sha256==null||prepared.intent_sha256===receipt.intent_sha256) &&
      (prepared.base_oid==null||prepared.base_oid===input.base_sha) &&
      (binding==null || (binding.base?.ref===fields[6] && binding.base?.oid===fields[7] &&
      typeof binding.repo_name_at_reserve==='string' && binding.repo_name_at_reserve.toLowerCase()===prepared.repo.toLowerCase())) &&
      ['branch','draft'].includes(selected) && (prepared.selected_effect==null||prepared.selected_effect===selected);
    if (!exact) return owner('publication_receipt_mismatch');
    const observedExact=!receipt.terminal&&((selected==='draft'&&receipt.stage==='observed_draft'&&exactPr(receipt.pr_url,prepared.repo))||
      (selected==='branch'&&receipt.stage==='observed_branch'&&!receipt.pr_url));
    if (receipt.terminal==='published'||observedExact) {
      if (selected==='draft' && receipt.stage==='observed_draft' && exactPr(receipt.pr_url,prepared.repo)) {
        const pr=pullNumber(receipt.pr_url);
        record.addPushed(prepared.repo,pr,prepared.head);
        // A prior indeterminate pass may have labelled this very head human
        // owned. Clear only that exact false observation, never a different head.
        const humanKey=`human_owned:${prepared.repo}#${pr}`;
        if(record.get(humanKey)?.detail===prepared.head) record.forget(humanKey);
        if (!row) record.begin({key,object:id,action:'publish',input:art.sha256});
        record.settle(key,'done',JSON.stringify({url:receipt.pr_url,pr,repo:prepared.repo,branch:prepared.branch,head:prepared.head,base:prepared.base}));
        act(id,'publish',key,'recovered exact published draft receipt','published');
      } else if (selected==='branch' && receipt.stage==='observed_branch' && !receipt.pr_url) {
        if (!row) record.begin({key,object:id,action:'publish',input:art.sha256});
        record.settle(key,'done',JSON.stringify({url:null,pr:null,repo:prepared.repo,branch:prepared.branch,head:prepared.head,base:prepared.base}));
        act(id,'publish',key,'recovered exact published branch receipt','published');
      } else if (receipt.terminal==='published') return owner(selected==='draft'?'original_draft_not_confirmed':'publication_receipt_mismatch',true);
      return;
    }
    // The requester dealt with the result after the branch was reserved and before the draft was: the draft is never opened. The steward
    // deletes nothing on GitHub, so the branch stays and the owner is told once.
    const branchSent=['dispatched_branch','observed_branch'].includes(receipt.stage);
    const branchUnknown=receipt.stage==='reserved_branch'||receipt.stage==='dispatch_uncertain'&&receipt.uncertain_stage==='branch';
    if (!receipt.terminal && selected==='draft' && (branchSent||branchUnknown) && dealtWith(got.decision?.decision)) {
      if (!row) record.begin({key,object:id,action:'publish',input:art.sha256});
      record.settle(key,'terminal',JSON.stringify({reason:'result_already_decided',branch:prepared.branch}));
      act(id,'publish',key,`no draft: the result was already decided. Its branch ${prepared.branch} ${branchSent?'stays on GitHub; delete it':'may be on GitHub; look, and delete it'} if you do not want it`,'needs_owner');
      return;
    }
    if (receipt.terminal || receipt.stage==='dispatch_uncertain' && Number.isFinite(receipt.reconcile_deadline_ms) &&
      now().getTime()>=receipt.reconcile_deadline_ms) return owner(receipt.terminal??'publication_indeterminate',true);
    // Not ended and inside its bound: finish the steps that were never sent.
    if (!resumed && Number.isFinite(receipt.reconcile_deadline_ms) && now().getTime()<receipt.reconcile_deadline_ms) return recoverPrepared(id, await resumePrepared(id, prepared));
    act(id,'publish',key,`publication_readback_pending: no new publication attempted${resumed?.said?` (${resumed.said})`:''}`,'waiting');
  }

  // A dry run asks the same gates as a pass, up to the first thing that would be written. What GitHub holds (free places, the target
  // branch, open pull requests) is looked at only by a pass.
  async function wouldPublish(id, entry, off, byName) {
    if (off) return 'would_stay_a_patch: automatic_draft_off';
    if (!ops.previewPublication) return 'would_publish';
    const seen = await ops.previewPublication({ id, clone: entry.clone, prBase: entry.pr_base ?? null, byName });
    const reason = seen?.refusal ?? (seen?.decision?.push === false ? seen.reason : null);
    return reason ? `would_not_publish: ${reason}` : 'would_publish';
  }

  async function publishOne(id) {
    const key = `publish:${id}`, row = record.get(key);
    if (row && (row.state === 'done' || row.state === 'terminal')) return;
    if (!retryDue(row)) { act(id, 'publish', key, 'waiting_to_retry', 'waiting'); return; }
    // One that waits for a free place is not read again until there is one.
    const waits = repoPolicy(policy, parse(record.get(`owner_draft_wait:${id}`)?.detail).repo ?? '');
    if (!dryRun && waits?.auto_draft && !(await ownerDraftMayStart(id, waits))) return;
    const excluded = record.get(`excluded:${id}`);
    if (excluded && stillExcluded(excluded, id)) return;
    const got = await ops.getJob(id);
    const input = got?.assignment?.inputs?.[0], art = got?.report?.workspace_evidence?.patch_artifact;
    const entry = input?.github_repo ? repoPolicy(policy, input.github_repo) : null;
    if (got?.status !== 'finished') return;
    if (art?.artifact_id && !record.get(`no_pull_request:${id}`)) write(() => record.note(`no_pull_request:${id}`, id, 'no_pull_request', JSON.stringify(pullRequestFacts(got))));
    if (!entry?.publish) { ineligible(id, 'repository_not_published', { policyBound: true, evidence: { repo: input?.github_repo } }); return; }
    if (got.revised_by) { ineligible(id, 'revised'); return; }
    if (got.cancellation_requested === true) { ineligible(id, 'cancelled'); return; }
    if (got.assignment?.execution_scope !== 'implementation') { ineligible(id, 'not_implementation'); return; }
    if (!art?.artifact_id) { ineligible(id, 'no_patch'); return; }
    const finishedAt = Date.parse(got.report?.created_at);
    if (!(finishedAt >= Date.parse(policy.publish_since))) { ineligible(id, 'finished_before_publish_since', { policyBound: true, evidence: Number.isFinite(finishedAt) ? { finishedAt } : {} }); return; }

    const asked = got.report?.delegated_result?.requirements, marked = asked?.publication_by === OWNER_SETTING;
    // When the setting no longer names its branch, a draft that the requester asked for too is an ordinary requested draft.
    const named = entry.auto_draft?.branches.includes(asked?.pr_base) === true, ownerSetting = marked && actsOnOwnerSetting(asked, true, named);
    // The requester said so when the job was sent, and that never changes. Ended here, before any gate that is worth trying again.
    if (asked && !['branch', 'draft'].includes(asked.publication)) { ineligible(id, asked.publication === 'patch_only' ? 'publication_not_requested' : 'publication_intent_not_declared'); return; }
    if (marked && openedByWorker(got)) { ineligible(id, 'worker_opened_pull_request'); return; }
    // The proof refuses this too, before every write; here it only saves the attempt.
    if (dealtWith(got.decision?.decision)) { ineligible(id, 'already_decided'); return; }
    // The owner's check still runs. Its result decides; writing the job off now would lose the draft for good.
    if (got.report?.delegated_result?.verification?.reason === 'verification_pending') { act(id, 'publish', key, 'waiting: the owner check is still running', 'waiting'); return; }

    const pattern = entry.exclude.find(item => excludeMatcher([item])(id));
    if (pattern) {
      write(() => record.note(`excluded:${id}`, id, 'excluded', JSON.stringify({ pattern, repo: entry.name })));
      act(id, 'publish', key, 'excluded');
      return;
    }
    if (dryRun) { act(id, 'publish', key, await wouldPublish(id, entry, ownerSetting && !named, !ownerSetting)); return; }
    if (ownerSetting) {
      if (!named) { stayPatch(id, 'automatic_draft_off'); return; }
      if (!(await ownerDraftMayStart(id, entry))) return;
    }
    const preparedKey=`publication_prepared:${id}`;
    const authority={patch:art.sha256,policy:policy.policy_sha256,entry:entry.name,clone:entry.clone,prBase:entry.pr_base??null,grant:ops.grantFingerprint?.()??'',...(ownerSetting?{owner_setting:true}:{})};
    const recordPrepared=next=>{
      if(!next.operation||typeof next.repo!=='string'||next.repo.toLowerCase()!==entry.name.toLowerCase()||!fullHead(next.head))
        throw new Error('steward could not record exact publication candidate');
      if(record.get(preparedKey)) throw new Error('steward publication candidate already frozen; review the original prepared record');
      record.note(preparedKey,id,'publication_prepared',JSON.stringify({...next,authority}));
    };
    write(() => record.forget(`excluded:${id}`));
    const intent = record.begin({ key, object: id, action: 'publish', input: art.sha256 ?? art.artifact_id });
    // A row still in `intent` was begun by a pass that died. A loop of such deaths ends at the same cap as a loop of errors.
    if (intent.attempts > MAX_PUBLISH_ERROR_ATTEMPTS) {
      record.settle(key, 'terminal', JSON.stringify({ reason: 'gave_up', message: 'the pass was interrupted every time' }));
      throw new Error(`publish gave up after ${intent.attempts - 1} interrupted attempts`);
    }
    let result;
    try { result = await ops.materialize({ id, clone: entry.clone, prBase: entry.pr_base ?? null, recordPrepared, byName: !ownerSetting }); }
    catch (error) {
      // Decided while this pass was publishing: that is no error, and what was already sent decides how it ends.
      if (dealtWith((await ops.getJob(id).catch(() => null))?.decision?.decision)) {
        if (record.get(preparedKey)) return recoverPrepared(id);
        if (!branchExists(error)) return stayPatch(id, 'result_already_decided');
      }
      // Nothing was sent, and nothing will change that: the change is there already.
      if (['already_on_target', 'already_in_pull_request'].includes(error?.local_code)) return stayPatch(id, error.local_code);
      // The base commit is not on the pull request base yet, or could not be fetched: the branch or the network can change that.
      if (WAITING_CODES.has(error?.local_code)) { waitRetry(key, error.local_code, { message: first(error.message) }); act(id, 'publish', key, `waiting: ${first(error.message)}`, 'waiting'); return; }
      if (branchExists(error) && !record.get(preparedKey)) { record.settle(key, 'terminal', JSON.stringify({ reason: 'branch_pushed_draft_unconfirmed', message: first(error.message) })); act(id, 'publish', key, 'branch_pushed_draft_unconfirmed', 'needs_owner'); return; }
      if (terminalError(error)) { record.settle(key, 'terminal', JSON.stringify({ reason: error.local_code ?? error.publicationCode ?? 'refused', message: first(error.message) })); act(id, 'publish', key, `refused: ${first(error.message)}`); return; }
      if (intent.attempts >= MAX_PUBLISH_ERROR_ATTEMPTS && !record.get(preparedKey)) { record.settle(key, 'terminal', JSON.stringify({ reason: 'gave_up', message: first(error.message) })); throw new Error(`publish gave up after ${intent.attempts} attempts: ${first(error.message)}`); }
      settleRetry(key, 'error', { message: first(error.message) });
      throw error;
    }
    const frozen=record.get(preparedKey);
    if (frozen) {
      const prepared=parse(frozen.detail);
      // The result may settle this publication only when it is exactly the frozen one: same head, branch and
      // repository, the frozen selected effect (a draft result carries its exact pull request URL, a branch
      // result carries none), and the frozen base. Anything else is reconciled from the receipt, never done.
      const verified=result?.verified_head_sha===prepared.head && result?.branch===prepared.branch &&
        typeof prepared.repo==='string' && prepared.repo.toLowerCase()===entry.name.toLowerCase() &&
        result?.target_base===prepared.base &&
        (prepared.base_oid==null||prepared.base_oid===input.base_sha) &&
        ((prepared.selected_effect==='draft'&&result.pr_url&&exactPr(result.pr_url,prepared.repo))||
         (prepared.selected_effect==='branch'&&result.published&&!result.pr_url));
      if (!verified) return recoverPrepared(id);
      // Even an exact result does not bypass a ledger receipt: settle from the result only when the receipt
      // readback is null (the pre-existing publication with no ledger operation, whose receipt will never be
      // reserved). A present receipt, or a readback that cannot be read, goes through reconciliation.
      let receipt;
      try { receipt=await ops.readPublicationReceipt?.(id,prepared.operation); }
      catch { return recoverPrepared(id); }
      if (receipt!==null) return recoverPrepared(id);
    }
    if (result?.pr_url) {
      const pr = pullNumber(result.pr_url);
      if (pr && result.verified_head_sha) record.addPushed(entry.name, pr, result.verified_head_sha);
      record.settle(key, 'done', JSON.stringify({ url: result.pr_url, pr, branch: result.branch, head: result.verified_head_sha, base: result.target_base ?? entry.pr_base ?? null }));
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
      // A job that asked for no publication and failed its check is an ordinary patch result, not something to page the owner about.
      const silent = asked && (ownerSetting || !['branch', 'draft'].includes(asked.publication));
      if (OWNER_ALERT_REASONS.has(reason) && !silent) { refused.push({ object: id, reason }); counts.needs_owner++; }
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

  // The authority comes from a local completed publication, never from a PR
  // list or an adoption alone. A pass first reads the recorded pull request and
  // compares it with that publication: one call. Only when a job, a fix or a
  // decision is due does it ask GitHub for the full proof, right before the effect.
  const verifiedReceipts = new Map();
  function proofReason(object, reason) {
    const wait='proof_wait:'+object;
    write(() => {
      record.note('pr:'+object,object,'pr_state',reason);
      // `created_at` of this note is when the late answers began.
      if(LATE_ANSWERS.has(reason)) record.note(wait,object,'proof_wait',reason);
      else if(PROOF_FAILURES.has(reason)) record.forget(wait);
    });
    act(object,'publisher_proof','proof:'+object,reason);
  }
  async function prove(receipt, expected = null, full = true) {
    const {id,entry,url,pr,head,branch} = receipt, repo=entry.name, object=repo+'#'+pr;
    const refuse=reason=>{proofReason(object,reason); return null;};
    try {
      const row=record.get('publish:'+id), saved=parse(row?.detail);
      if(row?.state!=='done'||row.object!==id||saved.url!==url||saved.pr!==pr||saved.head!==head||saved.branch!==branch||
         !record.isPushed(repo,pr,head)||!(await ops.owns(id))) return refuse('publication_receipt_unverified');
      const pull=await ops.getRecordedPull(repo,pr);
      if(!pull || pull.number!==pr || pull.url?.toLowerCase()!==url.toLowerCase() || pull.head!==branch ||
         pull.isCrossRepository!==false || pull.headRepositoryOwner?.toLowerCase()!==repo.split('/')[0].toLowerCase())
        return refuse('recorded_pull_changed');
      // State is an observation, not proof of a publication, repair or merge.
      // Preserve the reason when proof fails; the status can separately hide
      // a definitively ended pull without treating it as an authorized effect.
      if ((pull.state === 'merged' && pull.merged === true) ||
          (['open','closed'].includes(pull.state) && pull.merged === false))
        write(() => record.note('pr_observed:'+object, object, 'pr_observed', pull.state));
      else write(() => record.forget('pr_observed:'+object));
      // A person can point the pull request at another base branch. A merge there is not a use on the branch it was made for.
      if(!saved.base) return refuse('recorded_base_unknown');
      if(pull.base!==saved.base) return refuse('recorded_pull_changed');
      if(!fullHead(pull.headSha)||!record.isPushed(repo,pr,pull.headSha)) return refuse('recorded_head_changed');
      if(pull.headSha!==head) {
        // An adoption is a local assertion only, not proof of a repair.
        const repaired=record.byAction('apply_fix',object).some(r=>{
          const d=parse(r.detail); return d.sha===pull.headSha && (d.reason==='fix_ready'||r.state==='done');
        });
        if(!repaired) return refuse('recorded_repair_unverified');
      }
      if(expected && pull.headSha!==expected.headSha) return refuse('recorded_pull_changed');
      // Somebody merged, closed or opened it again since the first read of this pass. The next pass starts from there.
      if(expected && (pull.state!==expected.state||pull.merged!==expected.merged||pull.mergeCommit!==expected.mergeCommit)) return null;
      if(!((pull.merged===true&&pull.state==='merged')||(pull.merged===false&&['open','closed'].includes(pull.state))))
        return refuse('recorded_pull_state_unverified');
      if(!full) return pull;
      const identity=ops.recordedPullIdentity ? await ops.recordedPullIdentity(repo,pr) : pull;
      if(identity?.number!==pr||identity.url?.toLowerCase()!==url.toLowerCase()||identity.head!==branch||
         identity.headSha!==pull.headSha||identity.isCrossRepository!==false||
         identity.headRepo?.toLowerCase()!==repo.toLowerCase()||identity.baseRepo?.toLowerCase()!==repo.toLowerCase())
        return refuse('recorded_pull_identity_unverified');
      const publisher=await ops.recordedPublisherId(repo);
      if(!Number.isSafeInteger(publisher)||publisher<=0||identity.authorId!==publisher)
        return refuse('publisher_identity_unverified');
      const activity=await ops.branchActivity(repo,branch,head);
      if(!Array.isArray(activity)||!activity.length) return refuse('branch_activity_unverified');
      const moving=new Set(['push','force_push','branch_creation','pr_merge']);
      // The newest branch move is authoritative. A deletion has no head,
      // so it does not replace the last known head of a merged/deleted PR.
      if(activity.some(a=>!a||a.ref!=='refs/heads/'+branch||
           (!moving.has(a.activity_type)&&a.activity_type!=='branch_deletion')||
           !Number.isFinite(Date.parse(a.timestamp)))) return refuse('branch_activity_unverified');
      if(activity.some((a,i)=>i>0&&Date.parse(a.timestamp)>Date.parse(activity[i-1].timestamp)))
        return refuse('branch_activity_unordered');
      if(activity[0].activity_type==='branch_deletion'&&(pull.state==='open'||activity[0].before!==pull.headSha))
        return refuse('branch_head_activity_changed');
      const moves=activity.filter(a=>moving.has(a?.activity_type));
      if(!moves.length||moves.some(a=>a.ref!=='refs/heads/'+branch||!fullHead(a.after)||
          !Number.isFinite(Date.parse(a.timestamp))||!Number.isSafeInteger(a.actor?.id)||a.actor.id<=0))
        return refuse('branch_activity_unverified');
      // Every push counts, not only the first and the newest: a foreign push that was undone is still a person's hand on it.
      if(moves.some(a=>a.actor.id!==publisher)||!moves.some(a=>a.after===head))
        return refuse('publisher_push_identity_unverified');
      if(moves[0].after!==pull.headSha)
        return refuse('branch_head_activity_changed');
      write(()=>record.forget('proof_wait:'+object));
      return pull;
    } catch(error) {
      errors.push({object,message:'its publisher could not be verified: '+first(error?.message??error)});
      return refuse('publisher_proof_unreadable');
    }
  }
  async function reprove(repo,pull) {
    if(!ops.recordedPublisherId) return true;
    const receipt=verifiedReceipts.get(repo+'#'+pull.number);
    return !!receipt && !!(await prove(receipt,pull));
  }
  if(ops.getRecordedPull&&ops.recordedPublisherId) {
    for(const row of record.byAction('publish')) {
      if(row.state!=='done'||row.key!=='publish:'+row.object) continue;
      const {url,pr,head,branch}=parse(row.detail);
      const match=/^https:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/pull\/([1-9]\d{0,8})$/.exec(url??'');
      const complete=match&&pr===Number(match[2])&&fullHead(head)&&typeof branch==='string'&&branch;
      const entry=complete?repoPolicy(policy,match[1]):null;
      // A branch that was published without a pull request has no address on purpose.
      if(url===null&&branch) continue;
      if(!entry) {
        const object=match?match[1]+'#'+match[2]:row.object, reason=complete?'repository_not_in_settings':'publication_receipt_incomplete';
        const known=record.get('pr:'+object)?.detail;
        if(![reason,'merged','closed'].includes(known)&&!ended('decide:'+row.object)) proofReason(object,reason);
        continue;
      }
      if(!(entry.repair||entry.publish&&entry.decide_merged)) continue;
      const object=entry.name+'#'+pr;
      verifiedReceipts.set(object,verifiedReceipts.has(object)?null:{id:row.object,entry,url,pr,head,branch});
    }
    for(const [object,receipt] of verifiedReceipts) {
      if(!receipt){proofReason(object,'publication_receipt_ambiguous');continue;}
      const {id,entry}=receipt;
      if(ended('decide:'+id)) continue;
      // The bridge refused this decision less than an hour ago.
      if(!retryDue(record.get('integrate:'+id))||!retryDue(record.get('decide:'+id))) continue;
      const settled=record.get('pr:'+object), seen=settled?.detail;
      const observed=record.get('pr_observed:'+object)?.detail;
      // A definitively merged but refused pull cannot reopen. The observation
      // does not grant integrate/decide authority or overwrite the refusal.
      if (observed === 'merged' && seen === 'recorded_base_unknown') continue;
      if (seen === 'merged' && !parse(record.get('publish:'+id)?.detail).base) continue;
      // Nothing is left to do for a merge that is not to be decided. A closed pull request can be opened again, and a proof that failed
      // rarely holds later: both are looked at once a day. A proof that GitHub did not answer is asked for at each pass, and one that
      // it may have answered too early is asked for at each pass for an hour.
      const waited=!LATE_ANSWERS.has(seen)&&record.get('proof_wait:'+object);
      // An hour without a late answer: that wait is over. Another state in between, such as an answer that failed, does not end it.
      if(waited&&now().getTime()-Date.parse(waited.updated_at)>=HOUR_MS) write(()=>record.forget('proof_wait:'+object));
      const late=LATE_ANSWERS.has(seen)&&now().getTime()-Date.parse(record.get('proof_wait:'+object)?.created_at)<HOUR_MS;
      const daily=!late&&(seen==='closed'||PROOF_FAILURES.has(seen));
      if(seen==='merged'&&!(entry.decide_merged&&(entry.publish||entry.repair))) continue;
      if(daily&&now().getTime()-Date.parse(settled.updated_at)<CLOSED_PULL_REREAD_MS) continue;
      await guard(object,async()=>{
        const pull=await prove(receipt,null,false);
        if(!pull)return;
        if(pull.state==='open'&&(seen==='closed'||PROOF_FAILURES.has(seen)||UNUSABLE_RECEIPTS.has(seen)||seen==='publisher_proof_unreadable')) write(()=>record.forget('pr:'+object));
        if(pull.state==='merged'&&!entry.decide_merged) write(()=>record.note('pr:'+object,object,'pr_state','merged'));
        if(pull.state==='open'&&entry.repair) await repairOne(entry.name,entry,pull,id);
        if(pull.state==='closed') write(()=>record.note('pr:'+object,object,'pr_state','closed'));
        if(pull.state==='merged'&&entry.decide_merged&&(entry.publish||entry.repair)) {
          if(!fullHead(pull.mergeCommit)){proofReason(object,'merge_commit_unverified');return;}
          if(!ended('integrate:'+id)&&await reprove(entry.name,pull)) await integrate(id,pull.mergeCommit,pull.url);
          if((dryRun||ended('integrate:'+id))&&await reprove(entry.name,pull)){
            await decide(id,'merged in '+pull.url);
            if(ended('decide:'+id)) write(()=>record.note('pr:'+object,object,'pr_state','merged'));
          }
        }
      });
    }
  }

  // When autonomous discovery cannot prove publisher identity, reconcile
  // only durable exact receipts through the ordinary number-scoped reader.
  // Historical publication evidence does not authorize new repair, use or
  // publish effects under this read path.
  if (ops.getRecordedPull && !ops.recordedPublisherId) {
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
      // A merge is final. A closed pull request can be opened again, so it is looked at once a day.
      const settledKey = 'pr:' + object, settled = record.get(settledKey);
      if (settled?.detail === 'merged' ||
          settled?.detail === 'closed' && now().getTime() - Date.parse(settled.updated_at) < CLOSED_PULL_REREAD_MS) continue;
      await guard(object, async () => {
        const {id,entry,url,pr,head,branch} = receipt;
        if (!(await ops.owns(id))) return;
        const pull = await ops.getRecordedPull(entry.name,pr);
        if (pull?.number !== pr || pull.url?.toLowerCase() !== url.toLowerCase() ||
            pull.headSha !== head || pull.head !== branch || pull.isCrossRepository !== false ||
            pull.headRepositoryOwner?.toLowerCase() !== entry.name.split('/')[0].toLowerCase()) return;
        const state = pull.state === 'merged' && pull.merged === true ? 'merged'
          : pull.merged === false && ['open','closed'].includes(pull.state) ? pull.state : null;
        if (!state) return;
        if (state !== 'open') write(() => record.note(settledKey,object,'pr_state',state));
        else if (settled?.detail === 'closed') write(() => record.forget(settledKey));
        act(object,'reconcile_pull','reconcile:'+object,'observed_'+state);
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

  async function repairOne(repo, entry, pull, provenId = null) {
    const id = provenId ?? idForBranch(pull.head, repo), obj = `${repo}#${pull.number}`;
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
      if (!(await reprove(repo,pull))) return;
      if (dryRun) { act(obj, 'apply_fix', applyKey, 'would_apply'); running = true; continue; }
      const intent = record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: art.sha256 ?? fixId });
      if (intent.attempts > MAX_APPLY_ERROR_ATTEMPTS) {
        stop(applyKey, fixId, 'gave_up', `fix job ${fixId} could not be applied: the pass was interrupted ${intent.attempts - 1} times`);
        continue;
      }
      // begin() preserves the settled budgets and captures a legacy retry's timing before replacing updated_at.
      const prior = parse(intent.detail);
      const scopeRetries = Number.isSafeInteger(prior.scope_retries) ? prior.scope_retries : 0;
      const previousScopeAt = Number.isFinite(prior.scope_retry_at) ? prior.scope_retry_at :
        // Old intents whose settlement time was already lost cannot safely charge again yet.
        prior.reason === 'steward_fix_scope_retry' && scopeRetries > 0 ? now().getTime() : null;
      const applyErrors = Number.isSafeInteger(prior.apply_errors) ? prior.apply_errors :
        prior.reason === 'error' ? Math.max(0, intent.attempts - 1) : 0;
      const retryCounts = { scope_retries: scopeRetries, scope_retry_at: previousScopeAt, apply_errors: applyErrors };
      let outcome;
      try {
        outcome = await ops.buildFix({ clone: entry.clone, repo, branch: pull.head, expectedSha: pull.headSha, originalRequestId: id, got, art, message: `Fix CI on ${pull.head} (${fixId})` });
      } catch (error) {
        // One bad fix never stops the rest of this pull request. A refusal that cannot change ends here; anything else is tried
        // again, up to a cap.
        const message = first(error?.message ?? error);
        if (['steward_fix_outside_scope','steward_fix_scope_unverified'].includes(error?.local_code))
          stop(applyKey, fixId, error.local_code, message);
        else if (APPLY_REFUSALS.has(error?.local_code)) stop(applyKey, fixId, 'apply_refused', error.local_code === 'merge_drops_changes' ? message : `fix job ${fixId} cannot be applied: ${message}`);
        else if (error?.local_code === 'steward_fix_scope_retry') {
          // Policy changes may justify a fresh read, but cannot charge a second failure inside the same hour.
          const at = now().getTime();
          const charge = !Number.isFinite(previousScopeAt) || at - previousScopeAt >= HOUR_MS;
          const counted = scopeRetries + Number(charge);
          if (counted >= MAX_SCOPE_RETRIES) {
            const note = `fix job ${fixId} cannot be applied: its original scope stayed unreadable after ${counted} hourly retries: ${message}. Fix: check the original job and its tree, then submit the fix again`;
            stop(applyKey, fixId, error.local_code, note);
            errors.push({ object: obj, message: note });
          } else {
            write(() => waitRetry(applyKey, error.local_code, { ...retryCounts, message, scope_retries: counted, scope_retry_at: charge ? at : previousScopeAt }));
            act(obj, 'apply_fix', applyKey, `waiting: the original scope could not be read (retry ${counted} of ${MAX_SCOPE_RETRIES}): ${message}`, 'waiting');
            running = held = true;
          }
        } else if (OWNER_SETTING_REFUSALS.has(error?.local_code)) {
          const note = `fix job ${fixId} cannot be applied: ${message}`;
          write(() => waitRetry(applyKey, error.local_code, { ...retryCounts, message }));
          act(obj, 'needs_owner', applyKey, note, 'needs_owner');
          stopped = stopped ?? note;
        } else if (applyErrors + 1 >= MAX_APPLY_ERROR_ATTEMPTS || intent.attempts >= MAX_APPLY_ERROR_ATTEMPTS) {
          const spent = Math.max(applyErrors + 1, intent.attempts);
          stop(applyKey, fixId, 'gave_up', `fix job ${fixId} could not be applied after ${spent} attempts: ${message}`);
          errors.push({ object: obj, message: `applying ${fixId} gave up after ${spent} attempts: ${message}` });
        } else {
          settleRetry(applyKey, 'error', { ...retryCounts, message, apply_errors: applyErrors + 1 });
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
    const key = `${kind}:${obj}:${head12(pull.headSha)}`;
    let row = record.get(key);
    const requestId = parse(row?.payload).request_id ?? requestIdFor(kind, repo, pull.number, pull.headSha);
    if (row?.state === 'done') { state('fix_running'); return; }
    if (row?.state === 'terminal') { state([NO_EVIDENCE,'fix_not_sent','repair_readback_unverified'].includes(parse(row.detail).reason) ? 'needs_owner' : 'waiting'); return; }
    // Jobs that were never sent (no failure evidence yet) do not use up the budget.
    const originalId=verifiedReceipts.get(repo+'#'+pull.number)?.id??idForBranch(pull.head,repo);
    const original=originalId&&await ops.getJob(originalId);
    const assignment=original?.assignment, paths=assignment?.scope_paths;
    const scopeSafe=Array.isArray(paths)&&paths.length>0&&!paths.includes('.')&&
      !assignment.deny_path_terms?.length&&!assignment.output_paths?.length&&!assignment.scope_excluded?.length&&
      !assignment.read_paths?.length&&assignment.paged_read_scope!==true;
    const sameAuthority=original?.request_id===originalId&&original.status==='finished'&&original.report?.outcome==='completed'&&!original.revised_by&&
      !original.cancellation_requested&&!original.authority_revoked&&original.publication_authority?.ended!==true&&
      (original.required_capabilities==null||Array.isArray(original.required_capabilities)&&original.required_capabilities.length===0)&&
      assignment?.execution_scope==='implementation'&&assignment.inputs?.length===1&&sameRepo(assignment.inputs[0].github_repo,repo)&&
      original.target_worker===entry.repair.worker&&original.execution===entry.repair.execution&&scopeSafe;
    const projection = value => ({originalId:value.originalId,repo:String(value.repo).toLowerCase(),head:value.head,paths:value.paths,
      worker:value.worker,execution:value.execution});
    const snapshot=sameAuthority?JSON.stringify(projection({originalId,repo,head:pull.headSha,paths,worker:original.target_worker,
      execution:original.execution})):null;
    const scopeKey='repair_scope:'+key, priorScope=record.get(scopeKey)?.detail;
    if(!snapshot||(priorScope&&JSON.stringify(projection(parse(priorScope)))!==snapshot)) {
      state('needs_owner');
      act(obj,'needs_owner',key,'repair_authority_changed: verify the original worker, execution and repository write scope','needs_owner');
      return;
    }
    // What Dalan holds under this ID: 'same' (the job that was sent), 'absent' (it never arrived), 'different', 'refused' (the look-up
    // itself was refused, which proves nothing about the job), or 'unknown' (no answer).
    async function repairReadback() {
      const old=parse(row.payload);
      let existing;
      try { existing=await ops.getJob(requestId); } catch (error) { return [error?.local_code,error?.code].includes('unknown_request')?'absent':definiteAnswer(error)?'refused':'unknown'; }
      if (!existing) return 'absent';
      const known=existing.assignment;
      return existing.request_id===requestId && ['queued','claimed','finished'].includes(existing.status) &&
        !existing.authority_revoked && !existing.cancellation_requested && !existing.revised_by && existing.publication_authority?.ended!==true &&
        existing.target_worker===original.target_worker && existing.execution===original.execution &&
        (existing.required_capabilities==null||Array.isArray(existing.required_capabilities)&&existing.required_capabilities.length===0) &&
        known?.request_id===requestId && old.request_id===requestId && old.execution_scope==='implementation' && known.execution_scope==='implementation' &&
        old.brief===known.brief && old.expected_output===known.expected_output &&
        JSON.stringify(old.scope_paths)===JSON.stringify(paths)&&JSON.stringify(known.scope_paths)===JSON.stringify(paths)&&
        JSON.stringify(normalizedInputs(old.inputs))===JSON.stringify([{github_repo:repo.toLowerCase(),base_sha:pull.headSha}])&&JSON.stringify(normalizedInputs(known.inputs))===JSON.stringify(normalizedInputs(old.inputs))&&
        !known.deny_path_terms?.length&&!known.output_paths?.length&&!known.scope_excluded?.length&&!known.read_paths?.length&&known.paged_read_scope!==true?'same':'different';
    }
    if(row?.payload&&!priorScope) {
      // An earlier version may have died after sending. Only recover an
      // already admitted, exact narrowly scoped job; don't re-send an old
      // proposal lacking a frozen authority snapshot.
      const admitted=await repairReadback()==='same';
      if(admitted) {
        if(!(await reprove(repo,pull))) return;
        write(() => { record.note(scopeKey,obj,'repair_scope',snapshot);record.settle(key,'done',JSON.stringify({request_id:requestId,expected_head:pull.headSha})); });
        state('fix_running');
        act(obj,'repair_readback',key,dryRun?'would_recover_exact_existing_repair':'recovered exact existing repair; nothing sent');
      } else {
        state('needs_owner');
        act(obj,'needs_owner',key,'repair_scope_unverified: an older repair has no exact admission proof; review it before authorizing a new repair','needs_owner');
      }
      return;
    }
    const preparedHere=record.get('fix_prepared:'+key);
    const sendStarted=record.get('fix_send_started:'+key);
    if (row?.payload && priorScope && (row.state === 'intent' && (!preparedHere || sendStarted) || ['error','repair_readback_unverified'].includes(parse(row.detail).reason))) {
      const found=await repairReadback();
      if (found==='same') {
        if (!(await reprove(repo,pull))) return;
        write(()=>record.settle(key,'done',JSON.stringify({request_id:requestId,expected_head:pull.headSha})));
        state('fix_running'); act(obj,'repair_readback',key,'recovered exact existing repair; nothing sent');
        return;
      }
      if (found==='different') { state('needs_owner'); act(obj,'needs_owner',key,'repair_readback_unverified: another job has this ID; nothing sent','needs_owner'); return; }
      if (found==='unknown') { state('fix_waiting'); act(obj,'wait',key,'repair_readback_unverified: no answer about the job yet; nothing sent','waiting'); return; }
      // It never arrived, for example because Dalan was restarting: the same bytes go out again below, an hour after the first try.
    }
    const used = record.byAction('fix_job', obj).filter(item => item.payload).length;
    if (!row?.payload && used >= entry.repair.max_fix_attempts) {
      const stopKey = `needs_owner:${obj}`;
      if (!record.get(stopKey)) { write(() => { record.begin({ key: stopKey, object: obj, action: 'needs_owner', input: String(used) }); record.settle(stopKey, 'terminal', `${used} fix jobs used`); }); }
      state('needs_owner');
      act(obj, 'needs_owner', stopKey, `${used} of ${entry.repair.max_fix_attempts} fix jobs used`, 'needs_owner');
      return;
    }
    // A job that could not be sent waits an hour, so that one the bridge always refuses does not keep the next pull request from its turn.
    if (row?.payload && !retryDue(row)) { state(parse(row.detail).reason==='fix_not_sent'?'fix_not_sent':'fix_waiting'); act(obj, 'wait', key, 'waiting_to_retry', 'waiting'); return; }
    if (fixSentIn.has(repo.toLowerCase())) { state('fix_waiting'); act(obj, 'wait', key, 'another pull request of this repository got a fix job in this pass; this one is next on a later pass', 'waiting'); return; }
    if (!(await reprove(repo,pull))) return;
    if (dryRun) { fixSentIn.add(repo.toLowerCase()); act(obj, 'submit_fix', key, 'would_submit'); return; }
    if (!row?.payload) {
      // A fix brief with no failure in it only gets a blocked job back. Wait for the logs; they often appear a minute later.
      const failures = await ops.failureBrief(repo, failed);
      if (!failures.evidence) { noEvidence(key, obj, state); return; }
      const brief = fixBrief({ repo, pull, failures: failures.text });
      const payload = JSON.stringify({ schema_version: 1, request_id: requestId, brief, inputs: [{ github_repo: repo, base_sha: pull.headSha }],
        expected_output: 'A patch against the pinned base commit that fixes the problem described in the brief.',
        execution_scope: 'implementation', scope_paths: paths });
      if(!priorScope) record.note(scopeKey,obj,'repair_scope',snapshot);
      // A prepared intent is distinct from a submit whose response may be lost.
      record.note('fix_prepared:'+key,obj,'fix_prepared','not_sent');
      row = record.begin({ key, object: obj, action: 'fix_job', input: payload, payload });
    } else row = record.begin({ key, object: obj, action: 'fix_job', input: row.payload, payload: row.payload });
    // The stored bytes are the job: a retry never rebuilds a brief for an ID already used.
    if (!(await reprove(repo,pull))) return;
    fixSentIn.add(repo.toLowerCase()); // also when the answer is lost: the bridge may have the job
    record.note('fix_send_started:'+key,obj,'fix_send_started',requestId);
    try { await ops.submit({ payload: row.payload, worker: original.target_worker, execution: original.execution }); }
    catch (error) {
      const message=first(error.message);
      // A clear refusal counts. One that says it is not sure counts once Dalan has no such job; a lost answer never does.
      // The ordinary and the full-queue counts are kept apart and survive an unsure answer in between.
      const previous=parse(row.detail);
      const legacyCapacity=previous.reason==='fix_not_sent'&&
        typeof previous.refusal==='string'&&previous.refusal.startsWith('settlement_capacity_full:')&&
        previous.refusal!=='settlement_capacity_full:repair_held_capacity';
      let refusals=previous.ordinary_refusals??(legacyCapacity?0:previous.refusals??0);
      let capacityRefusals=previous.capacity_refusals??(legacyCapacity?previous.refusals??0:0);
      const countRefusal=()=>{
        const capacity=waitsForRoom(error);
        const count=capacity?++capacityRefusals:++refusals;
        const refusal=error.code?`${error.code}:${error.subreason??''}`:message;
        const detail={message,refusal,refusals:count,ordinary_refusals:refusals,capacity_refusals:capacityRefusals};
        if (count>=(capacity?FIX_CAPACITY_MAX:3)) {
          record.settle(key,'terminal',JSON.stringify({reason:'fix_not_sent',...detail}));
          state('needs_owner'); act(obj,'needs_owner',key,message,'needs_owner');
        } else {
          settleRetry(key,'fix_not_sent',detail); state('fix_not_sent');
          act(obj,'fix_not_sent',key,message);
        }
        throw error;
      };
      if (definiteAnswer(error) && error.request_certainty!=='unconfirmed') countRefusal();
      settleRetry(key,'repair_readback_unverified',{message,ordinary_refusals:refusals,capacity_refusals:capacityRefusals});
      const found=await repairReadback();
      if (found==='same') {
        if (!(await reprove(repo,pull))) return;
        record.settle(key,'done',JSON.stringify({request_id:requestId,expected_head:pull.headSha}));
        state('fix_running'); act(obj,'repair_readback',key,'recovered exact existing repair; nothing sent');
        return;
      }
      if (found==='absent' && definiteAnswer(error)) countRefusal();
      state(found==='different'?'needs_owner':'fix_waiting');
      throw error;
    }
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
          const publishedRow=record.get(`publish:${id}`), published=parse(publishedRow?.detail);
          const priorAdoption=parse(record.get(`adopt:${obj}`)?.detail);
          const samePull = item => item.head===pull.headSha && item.pr===pull.number && item.branch===pull.head &&
            exactPr(item.url,name) && exactPr(pull.url,name) && pullNumber(item.url)===pull.number &&
            pullNumber(pull.url)===pull.number && record.isPushed(name,pull.number,pull.headSha);
          if(publishedRow?.state!=='done'||!samePull(published)) {
            // An adoption authorizes watching/repair of this exact head. It
            // does not assert that the original Dalan job was published or
            // used; record the PR observation under that separate evidence.
            if (priorAdoption.job===id && samePull(priorAdoption)) {
              const disposition=pull.merged?'adopted_pr_merged':'adopted_pr_closed';
              if(record.get(`pr:${obj}`)?.detail!==disposition) {
                write(() => record.note(`pr:${obj}`,obj,'pr_state',disposition));
                act(obj,'adoption_readback',`pr:${obj}`,dryRun?'would_record_'+disposition:disposition);
              }
            }
            return;
          }
          write(() => record.note(`pr:${obj}`, obj, 'pr_state', pull.merged ? 'merged' : 'closed'));
          const jobs = [id];
          if (!jobs.length || jobs.every(jobId => ended(`decide:${jobId}`))) return;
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
    if (ended(`decide:${id}`) || !retryDue(record.get(`decide:${id}`))) continue;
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

  // A refusal that cannot change ends the step: whether the result was used is then the owner's to say. Any other one is reported and
  // tried again after an hour, or when the policy or a grant changes. A bridge that did not answer is asked again on the next pass.
  function decisionRefused(jobId, action, key, error) {
    const message = first(error?.message ?? error), final = FINAL_DECISION_REFUSAL.exec(message)?.[1];
    if (!final) {
      if (Number.isInteger(error?.http_status)) settleRetry(key, 'refused', { message }); else record.settle(key, 'retry', message);
      throw error;
    }
    record.settle(key, 'terminal', JSON.stringify({ reason: final, message }));
    act(jobId, action, key, `not recorded: ${message}`);
  }

  // `integrated`, once per job: the merge commit that holds the result and the pull request that shows it.
  async function integrate(jobId, revision, receipt) {
    const key = `integrate:${jobId}`;
    if (ended(key) || !retryDue(record.get(key))) return;
    if (dryRun) { act(jobId, 'integrate', key, `would_record_integrated ${revision}`); return; }
    record.begin({ key, object: jobId, action: 'integrate', input: `${revision} ${receipt}` });
    try { await ops.integrated(jobId, revision, receipt); }
    catch (error) { decisionRefused(jobId, 'integrate', key, error); return; }
    record.settle(key, 'done', `${revision} ${receipt}`);
    act(jobId, 'integrate', key, `integrated (${revision.slice(0, 12)} in ${receipt})`, 'integrated');
  }

  // `applied`, once per job: the pull request merged, or it closed and the base already holds its changes. Decisions are append-only.
  async function decide(jobId, note) {
    const key = `decide:${jobId}`;
    if (ended(key) || !retryDue(record.get(key))) return;
    if (dryRun) { act(jobId, 'decide', key, 'would_record_applied'); return; }
    record.begin({ key, object: jobId, action: 'decide', input: `applied ${note}` });
    try { await ops.decide(jobId, 'applied', note); }
    catch (error) { decisionRefused(jobId, 'decide', key, error); return; }
    record.settle(key, 'done', note);
    act(jobId, 'decide', key, `applied (${note})`, 'decided');
  }

  return { actions, errors, counts, refused };
}
