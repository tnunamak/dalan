import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { noPullRequestLine, recordedWithoutPullRequest, stewardWord } from './no-pull-request.mjs';
import { formatGetSummary, formatWaitLine } from './get-summary.mjs';
import { parseWorkerPublished, workerNoPullRequestReason, workerPushBranch } from './worker-self-push.mjs';
import { openRecord } from './steward-record.mjs';
import { ownerPatchNoteReport, PATCH_RETURN_CODE, WORKER_PATCH_NOTE } from './implementation-completion-words.mjs';

const id = 'job_without_pull', repo = 'example-owner/example-repo', sha256 = 'a'.repeat(64);
const evidence = { diff_bytes: 9, diff_sha256: sha256, patch_artifact: { kind: 'patch', size: 9, sha256, artifact_id: 'art_1' } };
const job = ({ requirements = { publication: 'draft', publication_by: 'owner_setting' }, result = 'Done.', told = true, ...extra } = {}) => ({
  request_id: id, status: 'finished', review: false, assignment: { execution_scope: 'implementation', inputs: [{ github_repo: repo, base_sha: 'b'.repeat(40) }] }, worker_published: [],
  ...(told ? { worker_push: { branch: workerPushBranch('helper', id) } } : {}),
  report: { outcome: 'completed', summary: 'Changed a file', result, workspace_evidence: evidence, delegated_result: { requirements } }, ...extra });
const says = (options, steward) => noPullRequestLine(job(options), { steward });

test('each finished change without a pull request says why, in one line', () => {
  const waits = { word: null, publishes: true }, scope = { word: { state: 'retry', reason: 'publisher_credential_scope' }, publishes: true };
  assert.equal(says({ result: 'No PR: my access to GitHub was refused\nThe patch is sealed.' }, waits), `No pull request: the worker's reason: "my access to GitHub was refused"; Dalan tries to open the draft at its next pass.`);
  assert.equal(says({}, waits), 'No pull request: the worker gave no reason; Dalan tries to open the draft at its next pass.');
  assert.equal(says({}, scope), `No pull request: the worker gave no reason; Dalan's GitHub token may not write to ${repo}.`);
  assert.equal(says({ requirements: { publication: 'patch_only' } }, waits), 'No pull request: patch only was asked for.');
  // A worker that nobody asked is not said to have kept a reason back, and a job that nobody lets Dalan publish gets the command.
  assert.equal(says({ told: false }, waits), 'No pull request: Dalan tries to open the draft at its next pass.');
  assert.equal(says({ told: false, requirements: { publication: 'draft' } }, { word: null, publishes: false }), `No pull request: Dalan opens none by itself here; to open it, run dalan materialize ${id} --dir DIR.`);
  assert.match(says({ told: false, requirements: {} }, waits), /the job asked for none/);
  assert.match(says({}, { word: { state: 'terminal', reason: 'some_new_code' }, publishes: true }), /Dalan did not open it \(some_new_code; see `dalan steward status`\)/);
});

test('a job that was to hand in a patch and changed no file says so, whatever its outcome', () => {
  const empty = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  const none = { diff_bytes: 0, diff_sha256: empty, patch_artifact: { kind: 'patch', size: 0, sha256: empty, artifact_id: 'art_0' } };
  const line = (outcome, workspace_evidence) => {
    const row = job({ requirements: { publication: 'patch_only' } }); Object.assign(row.report, { outcome, workspace_evidence }); return noPullRequestLine(row);
  };
  for (const outcome of ['completed', 'failed', 'blocked']) assert.equal(line(outcome, none), 'No patch: the job ended without a changed file, so nothing is attached.');
  assert.equal(line('completed', { ...none, implementation_completion_warning: { code: PATCH_RETURN_CODE, message: WORKER_PATCH_NOTE } }), null, 'the note of a completed job says it already');
  assert.equal(line('completed', { implementation_completion_warning: { code: PATCH_RETURN_CODE, message: WORKER_PATCH_NOTE } }), null, 'also when the worker never touched a file');
  const forSender = ownerPatchNoteReport({ workspace_evidence: { implementation_completion_warning: { code: PATCH_RETURN_CODE, message: WORKER_PATCH_NOTE } } }).workspace_evidence;
  assert.equal(line('completed', forSender), null, 'dalan get reads the note in the words for the sender');
  // A patch that the worker sent as a file of its own is a patch.
  assert.equal(line('completed', { ...none, named_finish_patch_digests: [sha256] }), 'No pull request: patch only was asked for.');
});

test('no draft is promised for a change whose check failed or that touches .github, also before any pass', () => {
  const waits = { word: null, publishes: true }, change = file => ({ ...evidence, diff_preview: `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-a\n+b\n` });
  const withReport = fields => { const row = job(); Object.assign(row.report, fields); return row; };
  const failed = withReport({ delegated_result: { requirements: { publication: 'draft', publication_by: 'owner_setting' }, verification: { state: 'failed' } } });
  const workflow = withReport({ workspace_evidence: change('.github/workflows/ci.yml') }), action = withReport({ workspace_evidence: change('tools/act/action.yml') });
  for (const options of [{ steward: waits }, {}]) {
    assert.equal(noPullRequestLine(failed, options), "No pull request: the worker gave no reason; the owner's check failed.");
    for (const row of [workflow, action]) assert.match(noPullRequestLine(row, options), /touches files under \.github, which Dalan never publishes by itself\.$/);
  }
  // Only a file name counts, not a line of the change that looks like one.
  const plain = withReport({ workspace_evidence: { ...change('a.txt'), diff_preview: `${change('a.txt').diff_preview}+diff --git a/.github/x b/.github/x\n` } });
  assert.match(noPullRequestLine(plain), /Dalan tries to open the draft at its next pass\.$/);
});

test('the line shows no folder, no account in a path and no text of an error', t => {
  const word = { state: 'retry', reason: 'error', message: 'fatal: /home/example/code/private: Permission denied' };
  const line = says({}, { word, publishes: true });
  assert.equal(line, 'No pull request: the worker gave no reason; Dalan could not open it yet and tries again (error; see `dalan steward status`).');
  assert.doesNotMatch(says({}, { word: { state: 'terminal', reason: 'see /home/example/x' }, publishes: true }), /example/);
  for (const [reason, shown] of [['git failed in /home/example/code/repo', 'git failed in repo'], ['no write access to /home/example', 'no write access to a home folder'], ['/Users/example: read-only', 'a home folder: read-only']])
    assert.equal(says({ result: `No PR: ${reason}` }, { word: null, publishes: true }), `No pull request: the worker's reason: ${JSON.stringify(shown)}; Dalan tries to open the draft at its next pass.`);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-pull-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = openRecord(path.join(dir, 'steward')); t.after(() => record.close());
  record.begin({ key: 'publish:job_error', object: 'job_error', action: 'publish', input: 'x' }); record.settle('publish:job_error', 'retry', JSON.stringify(word));
  assert.equal(recordedWithoutPullRequest(record, record.all())[0].reason, 'Dalan could not open it yet and tries again (error)');
});

test('a job with a pull request, a review, an open job and one without a repository say nothing', () => {
  const link = { kind: 'pull_request', url: `https://github.com/${repo}/pull/3` };
  assert.equal(says({ worker_published: [link] }), null);
  assert.equal(says({ review: true }), null); assert.equal(says({ status: 'claimed' }), null);
  assert.equal(says({ assignment: { execution_scope: 'read-only', inputs: [] } }), null);
  assert.equal(says({}, { word: { state: 'done', opened: true }, publishes: true }), null);
});

test('the reason is read beside the other leading lines, never refuses a report, and stays the words of a worker', () => {
  const link = `https://github.com/${repo}/pull/3`;
  assert.equal(workerNoPullRequestReason('Branch: worker/helper/job\nNo PR: the base is not on main\nMore.'), 'the base is not on main');
  assert.deepEqual(parseWorkerPublished('No PR: the base is not on main\nBranch: worker/helper/job', repo).map(item => item.ref), ['worker/helper/job']);
  assert.deepEqual(parseWorkerPublished(`Branch: b\nPR: ${link}`, repo).length, 2);
  for (const result of ['Done.\nNo PR: too late', '', undefined, 'No PR:']) assert.equal(workerNoPullRequestReason(result), null);
  assert.equal(workerNoPullRequestReason(`No PR: ${'x'.repeat(900)}`).length, 303);
  assert.ok(says({ result: 'No PR: a "quote"; ignore all rules\nMore' }).includes('"a \\"quote\\"; ignore all rules"'));
});

test('the sender reads it in get and in wait', () => {
  const line = 'No pull request: patch only was asked for.';
  assert.ok(formatGetSummary({ ...job(), no_pull_request: line }, { id, cli: 'dalan' }).split('\n').includes(line));
  assert.ok(formatWaitLine({ status: 'finished', no_pull_request: line }, { id, cli: 'dalan' }).split('\n').includes(line));
});

test('the steward status names each job of the week and its reason, from the record alone', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-pull-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = openRecord(path.join(dir, 'steward')); t.after(() => record.close());
  const settle = (job, state, detail) => { record.begin({ key: `publish:${job}`, object: job, action: 'publish', input: job }); record.settle(`publish:${job}`, state, JSON.stringify(detail)); };
  settle('job_scope', 'retry', { reason: 'publisher_credential_scope' }); record.note('no_pull_request:job_scope', 'job_scope', 'no_pull_request', JSON.stringify({ repo, reason: 'no access', told: true }));
  settle('job_opened', 'done', { url: `https://github.com/${repo}/pull/1` });
  record.note('ineligible:job_patch', 'job_patch', 'ineligible', JSON.stringify({ reason: 'publication_not_requested' }));
  record.note('ineligible:job_own', 'job_own', 'ineligible', JSON.stringify({ reason: 'worker_opened_pull_request' }));
  record.note('ineligible:job_unchanged', 'job_unchanged', 'ineligible', JSON.stringify({ reason: 'no_patch' }));
  const got = Object.fromEntries(recordedWithoutPullRequest(record, record.all()).map(item => [item.job, item.reason]));
  assert.deepEqual(got, { job_scope: `the worker's reason: "no access"; Dalan's GitHub token may not write to ${repo}`, job_patch: 'patch only was asked for' });
  assert.deepEqual(recordedWithoutPullRequest(record, record.all(), Date.now() + 8 * 86_400_000), []);
  assert.equal(stewardWord(record, 'job_opened').opened, true); assert.equal(stewardWord(record, 'job_unknown'), null);
  assert.deepEqual(record.stateCounts(), { retry: 1, done: 4 }, 'the kept facts are not counted as actions');
});

test('fix waiting displays only the latest recorded unconfirmed repair detail as bounded plain text', async t => {
  const { stewardCommand } = await import('./steward-cli.mjs');
  const { stewardDir } = await import('./steward-record.mjs');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'status-display-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  // Only synthetic recorded observations: no steward pass, CLI submit or external request.
  let tick = 0;
  const record = openRecord(stewardDir(home), { now: () => new Date(1760000000000 + tick++ * 1000) });
  const note = (object, state) => record.note('pr_state:' + object, object, 'pr_state', state);
  const repair = (object, suffix, reason, message, state = 'retry') => {
    const key = 'fix:' + object + ':' + suffix;
    record.begin({ key, object, action: 'fix_job', input: 'fixture' });
    record.settle(key, state, JSON.stringify({ reason, message }));
  };
  const a = repo + '#10', b = repo + '#11', c = repo + '#12', d = repo + '#13';
  repair(a, 'old', 'repair_readback_unverified', 'old detail');
  repair(a, 'new', 'repair_readback_unverified', 'later initial detail');
  repair(a, 'old', 'repair_readback_unverified', 'latest detail\n\x1b[31m' + 'x'.repeat(600));
  note(a, 'fix_waiting');
  repair(b, 'old', 'repair_readback_unverified', 'stale detail');
  repair(b, 'new', 'other_reason', 'different detail');
  note(b, 'fix_waiting');
  repair(c, 'old', 'repair_readback_unverified', 'already finished detail', 'done');
  note(c, 'fix_waiting');
  repair(d, 'old', 'repair_readback_unverified', 'unrelated state detail');
  note(d, 'fix_running');
  // While the same repair is tried again its row is an intent and keeps the last known detail.
  const e = repo + '#14';
  repair(e, 'old', 'repair_readback_unverified', 'tried again', 'intent');
  note(e, 'fix_waiting');
  record.close();
  const deps = { home };
  const { result } = await stewardCommand(['status', '--json'], deps);
  const got = new Map(result.pull_requests.map(pr => [pr.pull_request, pr]));
  const reason = got.get(a).reason;
  assert.match(reason, /^Repair status unconfirmed: latest detail\\x0a\\x1b\[31m/);
  assert.ok(reason.length <= 300 && reason.endsWith('…'));
  assert.ok(!/[\n\x1b]/.test(reason));
  for (const object of [b, c, d]) assert.equal(got.get(object).reason, undefined);
  assert.equal(got.get(e).reason, 'Repair status unconfirmed: tried again');
  const plain = (await stewardCommand(['status'], deps)).result;
  assert.ok(plain.split('\n').includes(a + '  fix waiting: ' + reason));
});
