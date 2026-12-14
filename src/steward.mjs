// One steward pass: publish finished patches, repair failing pull requests Dalan opened, record merged work.
// It is level-triggered and pure over `ops`: it reads the observed state, compares it with the record, and takes the next
// step. Every external effect has a key and an intent row written first, so a repeat pass cannot repeat it.
import { excludeMatcher, repoPolicy } from './steward-policy.mjs';
import { sha256 } from './steward-record.mjs';

const HOUR_MS = 3600 * 1000;
const STEWARD_JOB = /^steward-(?:fix|merge)-/;
// A refusal that cannot change; the others can change when the owner edits a grant or the policy.
const TERMINAL_REASONS = new Set(['relationship_ended', 'patch_outside_scope', 'report_not_completed']);
const MAX_PUBLISH_ERROR_ATTEMPTS = 5;
const NO_EVIDENCE = 'no_failure_evidence';
const MAX_NO_EVIDENCE_PASSES = 3;
const SUBMIT_LEAD_MS = 48 * HOUR_MS;

const parse = text => { try { return JSON.parse(text) ?? {}; } catch { return {}; } };
const first = text => String(text ?? '').split('\n')[0].slice(0, 300);
const pullNumber = url => Number(/\/pull\/(\d+)$/.exec(String(url))?.[1]) || null;
const head7 = sha => String(sha).slice(0, 7);

// Publication cannot be proved to have failed for good when the branch already exists: materialize never replaces it.
const branchExists = error => !!error?.remote_effect?.branch_state || error?.publicationCode === 'draft_unconfirmed';
const terminalError = error => error?.local_code === 'base_not_on_pr_base' || error?.publicationCode === 'content_unqualified' ||
  /sealed patch could not be prepared/.test(error?.message ?? '');

export function fixBrief({ repo, pull, failures }) {
  return [`Pull request ${pull.url} on ${repo} fails CI at commit ${head7(pull.headSha)}.`, '',
    'Make the smallest change that makes the failing checks pass. Work from the pinned base commit, which is the head of that pull request branch. Change only what the failures require and leave unrelated files alone. Run the failing checks if you can.', '',
    'Failing checks and the lines of their logs that name the error:', '', failures].join('\n');
}
export function mergeBrief({ repo, pull, paths }) {
  return [`Apply the changes of pull request ${pull.url} (branch ${pull.head}, head ${pull.headSha}) on top of this commit, keeping the branch's intent where both sides changed the same lines.`, '',
    `The pull request on ${repo} conflicts with its base branch ${pull.base}, and this commit is the current tip of ${pull.base}. Produce a patch against this commit that holds all the changes of the pull request, so that a merge of your result with the branch is clean.`, '',
    paths?.length ? `Files that conflict:\n${paths.map(path => `- ${path}`).join('\n')}` : 'The conflicting files are not known; compare the pull request branch with this commit to find them.'].join('\n');
}

export async function runStewardPass({ policy, record, ops, now = () => new Date(), dryRun = false }) {
  const actions = [], errors = [];
  const counts = { published: 0, fix_submitted: 0, fix_applied: 0, decided: 0, needs_owner: 0, waiting: 0 };
  const act = (object, action, key, result, count) => { actions.push({ object, action, key, result }); if (count) counts[count]++; };
  const guard = async (object, work) => { try { await work(); } catch (error) { errors.push({ object, message: first(error?.message ?? error) }); } };
  const write = fn => { if (!dryRun) fn(); };
  const fingerprint = sha256(policy.policy_sha256 + (ops.grantFingerprint?.() ?? ''));
  const retryDue = row => {
    if (row?.state !== 'retry') return true;
    return parse(row.detail).fingerprint !== fingerprint || now().getTime() - Date.parse(row.updated_at) >= HOUR_MS;
  };
  const settleRetry = (key, reason, extra = {}) => record.settle(key, 'retry', JSON.stringify({ reason, fingerprint, ...extra }));
  const pullsByRepo = new Map(), baseFailuresByRepo = new Map();
  const pullsOf = async repo => { if (!pullsByRepo.has(repo)) pullsByRepo.set(repo, await ops.listPulls(repo)); return pullsByRepo.get(repo); };
  const baseFailures = async (repo, branch) => {
    const key = `${repo}@${branch ?? ''}`;
    if (!baseFailuresByRepo.has(key)) baseFailuresByRepo.set(key, await ops.baseFailures(repo, branch));
    return baseFailuresByRepo.get(key);
  };
  // An `excluded` note stays good while a repository still lists that pattern, so an excluded job is not fetched every pass.
  const entryExcludes = (pattern, id) => Object.values(policy.repos).some(entry => entry.exclude.includes(pattern) && excludeMatcher([pattern])(id));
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
    for (const job of await ops.statuses(candidates, { onUnreadable: (id, error) => errors.push({ object: id, message: `its state could not be read: ${first(error?.message)}` }) })) {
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
    if (excluded && entryExcludes(excluded.detail, id)) return;
    const got = await ops.getJob(id);
    const input = got?.assignment?.inputs?.[0], art = got?.report?.workspace_evidence?.patch_artifact;
    const entry = input?.github_repo ? repoPolicy(policy, input.github_repo) : null;
    if (got?.status !== 'finished') return;
    if (!entry?.publish) { ineligible(id, 'repository_not_published', { policyBound: true }); return; }
    if (got.revised_by) { ineligible(id, 'revised'); return; }
    if (got.cancellation_requested === true) { ineligible(id, 'cancelled'); return; }
    if (got.assignment?.execution_scope !== 'implementation') { ineligible(id, 'not_implementation'); return; }
    if (!art?.artifact_id) { ineligible(id, 'no_patch'); return; }
    if (!(Date.parse(got.report?.created_at) >= Date.parse(policy.publish_since))) { ineligible(id, 'finished_before_publish_since'); return; }
    const pattern = entry.exclude.find(item => excludeMatcher([item])(id));
    if (pattern) {
      write(() => record.note(`excluded:${id}`, id, 'excluded', pattern));
      act(id, 'publish', key, 'excluded');
      return;
    }
    if (dryRun) { act(id, 'publish', key, 'would_publish'); return; }
    write(() => record.forget(`excluded:${id}`));
    const intent = record.begin({ key, object: id, action: 'publish', input: art.sha256 ?? art.artifact_id });
    let result;
    try { result = await ops.materialize({ id, clone: entry.clone, prBase: entry.pr_base ?? null }); }
    catch (error) {
      if (branchExists(error)) { record.settle(key, 'terminal', JSON.stringify({ reason: 'branch_pushed_draft_unconfirmed', message: first(error.message) })); act(id, 'publish', key, 'branch_pushed_draft_unconfirmed', 'needs_owner'); return; }
      if (terminalError(error)) { record.settle(key, 'terminal', JSON.stringify({ reason: error.local_code ?? error.publicationCode ?? 'refused', message: first(error.message) })); act(id, 'publish', key, `refused: ${first(error.message)}`); return; }
      if (intent.attempts >= MAX_PUBLISH_ERROR_ATTEMPTS) { record.settle(key, 'terminal', JSON.stringify({ reason: 'gave_up', message: first(error.message) })); throw new Error(`publish gave up after ${intent.attempts} attempts: ${first(error.message)}`); }
      settleRetry(key, 'error', { message: first(error.message) });
      throw error;
    }
    if (result?.pr_url) {
      const pr = pullNumber(result.pr_url);
      if (pr && result.verified_head_sha) record.addPushed(entry.name, pr, result.verified_head_sha);
      record.settle(key, 'done', JSON.stringify({ url: result.pr_url, pr, branch: result.branch, head: result.verified_head_sha }));
      act(id, 'publish', key, `published ${result.pr_url}`, 'published');
      return;
    }
    const reason = result?.decision?.reason ?? result?.reason ?? 'not_published';
    if (TERMINAL_REASONS.has(reason)) { record.settle(key, 'terminal', JSON.stringify({ reason })); act(id, 'publish', key, `refused: ${reason}`); return; }
    settleRetry(key, reason);
    act(id, 'publish', key, `waiting: ${reason}`, 'waiting');
  }

  // ---- 2. Repair failing pull requests ----
  for (const [name, entry] of Object.entries(policy.repos)) {
    if (!entry.repair) continue;
    await guard(name, async () => {
      for (const pull of await pullsOf(name)) await guard(`${name}#${pull.number}`, () => repairOne(name, entry, pull));
    });
  }

  async function repairOne(repo, entry, pull) {
    const id = pull.head.slice('dalan/'.length), obj = `${repo}#${pull.number}`;
    if (pull.state !== 'open' || pull.merged) return;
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
    const currentHead = head7(pull.headSha);
    for (const row of record.byAction('fix_job', obj)) {
      if ((row.state === 'intent' || row.state === 'retry') && !row.key.endsWith(`:${currentHead}`)) write(() => record.settle(row.key, 'terminal', 'superseded: the branch moved'));
    }
    // 2. Apply a finished fix, or note that one is still running.
    let running = false;
    for (const job of record.byAction('fix_job', obj).filter(row => row.state === 'done')) {
      const fixId = parse(job.detail).request_id ?? fixIdOf(job.key, obj);
      const applyKey = `apply:${fixId}`, applied = record.get(applyKey);
      if (applied && (applied.state === 'done' || applied.state === 'terminal')) continue;
      const got = await ops.getJob(fixId);
      if (got.status !== 'finished') {
        if (got.status === 'cancelled' || got.status === 'failed') { write(() => { record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: fixId }); record.settle(applyKey, 'terminal', `fix job ${got.status}`); }); act(obj, 'fix_failed', applyKey, `fix job ${got.status}`); continue; }
        running = true; continue;
      }
      const art = got.report?.workspace_evidence?.patch_artifact, baseSha = got.assignment?.inputs?.[0]?.base_sha;
      // A fix is made against the branch head. A merge job is made against the tip of the base branch and is committed as a
      // merge of the branch head with that tip, so it is stale only when the branch head moved; the base moving again is fine.
      const isMerge = job.key.startsWith('merge:'), madeAgainst = isMerge ? parse(job.detail).expected_head : baseSha;
      if (got.report?.outcome !== 'completed' || !art?.artifact_id) { write(() => { record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: fixId }); record.settle(applyKey, 'terminal', 'fix job finished without a patch'); }); act(obj, 'fix_failed', applyKey, 'fix job finished without a patch'); continue; }
      if (madeAgainst !== pull.headSha) { write(() => { record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: fixId }); record.settle(applyKey, 'terminal', 'fix_stale'); }); act(obj, 'fix_stale', applyKey, `${isMerge ? 'merge' : 'fix'} was made for ${head7(madeAgainst)}, the branch is at ${currentHead}`); continue; }
      if (dryRun) { act(obj, 'apply_fix', applyKey, 'would_apply'); running = true; continue; }
      const authority = ops.authorizeFix(got, repo);
      if (!authority.push) { settleRetry(applyKey, authority.reason); act(obj, 'apply_fix', applyKey, `waiting: ${authority.reason}`, 'waiting'); running = true; continue; }
      record.begin({ key: applyKey, object: obj, action: 'apply_fix', input: art.sha256 ?? fixId });
      let outcome;
      try {
        outcome = await ops.applyFix({ clone: entry.clone, repo, branch: pull.head, expectedSha: pull.headSha, got, art,
          message: isMerge ? `Merge ${pull.base} into ${pull.head} (${fixId})` : `Fix CI on ${pull.head} (${fixId})`,
          ...(isMerge ? { treeBase: baseSha, parents: [pull.headSha, baseSha] } : {}),
          beforePush: sha => record.addPushed(repo, pull.number, sha) });
      } catch (error) { settleRetry(applyKey, 'error', { message: first(error.message) }); throw error; }
      if (outcome.stale) { record.settle(applyKey, 'terminal', 'fix_stale'); act(obj, 'fix_stale', applyKey, 'the branch moved before the push'); state('waiting'); return; }
      record.addPushed(repo, pull.number, outcome.sha);
      record.settle(applyKey, 'done', JSON.stringify({ sha: outcome.sha }));
      act(obj, 'fix_applied', applyKey, `pushed ${head7(outcome.sha)}`, 'fix_applied');
      state('waiting_checks');
      return;
    }
    if (running) { state('fix_running'); act(obj, 'wait', `pr:${obj}`, 'a fix job is running', 'waiting'); return; }
    // 3. Checks still running.
    if (pull.checks.some(check => check.state === 'pending')) { state('waiting_checks'); act(obj, 'wait', `pr:${obj}`, 'checks are running', 'waiting'); return; }
    // 4. Failed checks.
    const failed = pull.checks.filter(check => check.state === 'failed');
    if (failed.length) {
      const onBase = await baseFailures(repo, entry.pr_base ?? null);
      const own = failed.filter(check => !onBase.has(check.name));
      if (own.length) { await submit('fix', { repo, entry, pull, obj, state, failed: own }); return; }
      state('blocked_by_default_branch');
      act(obj, 'blocked_by_default_branch', `pr:${obj}`, `${failed.map(check => check.name).join(', ')} also fail on the base branch`, 'waiting');
    }
    // 5. Conflicts with the base branch.
    if (pull.mergeable === 'conflicting') { await submit('merge', { repo, entry, pull, obj, state }); return; }
    if (!failed.length) state('passing');
  }

  // A fix job's request ID is recoverable from its key: fix:<repo>#<pr>:<head7> -> steward-fix-<pr>-<head7>.
  function fixIdOf(key, obj) {
    const [kind, , sha] = key.split(':');
    return `steward-${kind}-${obj.split('#')[1]}-${sha}`;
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
    const sha = head7(pull.headSha), key = `${kind}:${obj}:${sha}`, requestId = `steward-${kind}-${pull.number}-${sha}`;
    let row = record.get(key);
    if (row?.state === 'done') { state('fix_running'); return; }
    if (row?.state === 'terminal') { state(parse(row.detail).reason === NO_EVIDENCE ? 'needs_owner' : 'waiting'); return; }
    // Jobs that were never sent (no failure evidence yet) do not use up the budget.
    const used = record.byAction('fix_job', obj).filter(item => item.payload).length;
    if (!row?.payload && used >= entry.repair.max_fix_attempts) {
      const stopKey = `needs_owner:${obj}`;
      if (!record.get(stopKey)) { write(() => { record.begin({ key: stopKey, object: obj, action: 'needs_owner', input: String(used) }); record.settle(stopKey, 'terminal', `${used} fix jobs used`); }); }
      state('needs_owner');
      act(obj, 'needs_owner', stopKey, `${used} of ${entry.repair.max_fix_attempts} fix jobs used`, 'needs_owner');
      return;
    }
    if (dryRun) { act(obj, kind === 'fix' ? 'submit_fix' : 'submit_merge', key, 'would_submit'); return; }
    if (!row?.payload) {
      // A merge job is pinned to the tip of the base branch (what the branch must absorb), not to the branch head.
      const merge = kind === 'merge' ? await ops.mergeInputs(repo, entry, pull) : null;
      let brief;
      if (merge) brief = mergeBrief({ repo, pull, paths: merge.paths });
      else {
        // A fix brief with no failure in it only gets a blocked job back. Wait for the logs; they often appear a minute later.
        const failures = await ops.failureBrief(repo, failed);
        if (!failures.evidence) { noEvidence(key, obj, state); return; }
        brief = fixBrief({ repo, pull, failures: failures.text });
      }
      const payload = JSON.stringify({ schema_version: 1, request_id: requestId, brief, inputs: [{ github_repo: repo, base_sha: merge ? merge.baseTip : pull.headSha }],
        expected_output: kind === 'fix' ? 'A patch against the pinned base commit that fixes the problem described in the brief.' : 'A patch against the pinned base commit that holds all the changes of the pull request.',
        execution_scope: 'implementation', scope_paths: ['.'] });
      row = record.begin({ key, object: obj, action: 'fix_job', input: payload, payload });
    } else row = record.begin({ key, object: obj, action: 'fix_job', input: row.payload, payload: row.payload });
    // The stored bytes are the job: a retry never rebuilds a brief for an ID already used.
    try { await ops.submit({ payload: row.payload, worker: entry.repair.worker, execution: entry.repair.execution }); }
    catch (error) { record.settle(key, 'retry', first(error.message)); throw error; }
    record.settle(key, 'done', JSON.stringify({ request_id: requestId, expected_head: pull.headSha }));
    state('fix_running');
    act(obj, kind === 'fix' ? 'submit_fix' : 'submit_merge', key, `submitted ${requestId}`, 'fix_submitted');
  }

  // ---- 3. Record decisions for merged work ----
  for (const [name, entry] of Object.entries(policy.repos)) {
    if (!entry.decide_merged || !(entry.publish || entry.repair)) continue;
    await guard(name, async () => {
      for (const pull of await pullsOf(name)) {
        if (!pull.merged && pull.state !== 'closed') continue;
        await guard(`${name}#${pull.number}`, async () => {
          const id = pull.head.slice('dalan/'.length), obj = `${name}#${pull.number}`;
          if (!(record.get(`publish:${id}`)?.state === 'done' || record.byAction('fix_job', obj).length)) return;
          write(() => record.note(`pr:${obj}`, obj, 'pr_state', pull.merged ? 'merged' : 'closed'));
          const jobs = [record.get(`publish:${id}`)?.state === 'done' ? id : null,
            ...record.byAction('apply_fix', obj).filter(row => row.state === 'done').map(row => row.key.slice('apply:'.length))].filter(Boolean);
          for (const jobId of jobs) await decide(jobId, obj, pull);
        });
      }
    });
  }

  // Merged: `applied`. Closed without a merge: `not_useful`. Each word has its own key, so each fires once, and a pull request that is
  // reopened and merged later still gets `applied` (decisions are append-only).
  async function decide(jobId, obj, pull) {
    const word = pull.merged ? 'applied' : 'not_useful';
    const key = word === 'applied' ? `decide:${jobId}` : `decide-not_useful:${jobId}`;
    const note = pull.merged ? `merged in ${pull.url}` : `pull request #${pull.number} closed without merge`;
    if (record.get(key)?.state === 'done') return;
    if (dryRun) { act(jobId, 'decide', key, `would_record_${word}`); return; }
    record.begin({ key, object: jobId, action: 'decide', input: `${word} ${pull.url}` });
    try { await ops.decide(jobId, word, note); }
    catch (error) { record.settle(key, 'retry', first(error.message)); throw error; }
    record.settle(key, 'done', pull.url);
    act(jobId, 'decide', key, `${word} (${note})`, 'decided');
  }

  return { actions, errors, counts };
}
