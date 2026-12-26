import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { noPullRequestLine, recordedWithoutPullRequest, stewardWord } from './no-pull-request.mjs';
import { formatGetSummary, formatWaitLine } from './get-summary.mjs';
import { messageFor } from './destinations/t3.mjs';
import { parseWorkerPublished, workerNoPullRequestReason, workerPushBranch } from './worker-self-push.mjs';
import { openRecord } from './steward-record.mjs';

const id = 'job_without_pull', repo = 'example-owner/example-repo', sha256 = 'a'.repeat(64);
const evidence = { diff_bytes: 9, diff_sha256: sha256, patch_artifact: { kind: 'patch', size: 9, sha256, artifact_id: 'art_1' } };
const job = ({ requirements = { publication: 'draft', publication_by: 'owner_setting' }, result = 'Done.', told = true, ...extra } = {}) => ({
  request_id: id, status: 'finished', review: false, assignment: { execution_scope: 'implementation', inputs: [{ github_repo: repo, base_sha: 'b'.repeat(40) }] }, worker_published: [],
  ...(told ? { worker_push: { branch: workerPushBranch('helper', id) } } : {}),
  report: { outcome: 'completed', summary: 'Changed a file', result, workspace_evidence: evidence, delegated_result: { requirements } }, ...extra });
const says = (options, steward) => noPullRequestLine(job(options), { steward });

test('each finished change without a pull request says why, in one line', () => {
  const waits = { word: null, publishes: true }, scope = { word: { state: 'retry', reason: 'publisher_credential_scope' }, publishes: true };
  assert.equal(says({ result: 'No PR: my access to GitHub was refused\nThe patch is sealed.' }, waits), `No pull request: the worker's reason: "my access to GitHub was refused"; Dalan opens the draft at its next pass.`);
  assert.equal(says({}, waits), 'No pull request: the worker gave no reason; Dalan opens the draft at its next pass.');
  assert.equal(says({}, scope), `No pull request: the worker gave no reason; Dalan's GitHub token may not write to ${repo}.`);
  assert.equal(says({ requirements: { publication: 'patch_only' } }, waits), 'No pull request: patch only was asked for.');
  // A worker that nobody asked is not said to have kept a reason back, and a job that nobody lets Dalan publish gets the command.
  assert.equal(says({ told: false }, waits), 'No pull request: Dalan opens the draft at its next pass.');
  assert.equal(says({ told: false, requirements: { publication: 'draft' } }, { word: null, publishes: false }), `No pull request: Dalan opens none by itself here; to open it, run dalan materialize ${id} --dir DIR.`);
  assert.match(says({ told: false, requirements: {} }, waits), /the job asked for none/);
  assert.match(says({}, { word: { state: 'terminal', reason: 'some_new_code' }, publishes: true }), /Dalan did not open it \(some_new_code\)/);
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

test('the sender reads it in get, in wait and in the notice, and the notice does not change afterwards', () => {
  const line = 'No pull request: patch only was asked for.';
  assert.ok(formatGetSummary({ ...job(), no_pull_request: line }, { id, cli: 'dalan' }).split('\n').includes(line));
  assert.ok(formatWaitLine({ status: 'finished', no_pull_request: line }, { id, cli: 'dalan' }).split('\n').includes(line));
  const row = job(), item = { kind: 't3', id: 'evt_fixture', request_id: id }, sent = messageFor(item, row, null);
  assert.ok(sent.split('\n').includes('No pull request: the worker gave no reason; Dalan opens the draft at its next pass.'), sent);
  assert.equal(messageFor(item, { ...row, published_draft: { url: 'x' }, no_pull_request: line }, null), sent);
});

test('the steward status names each job of the week and its reason, from the record alone', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'no-pull-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const record = openRecord(path.join(dir, 'steward')); t.after(() => record.close());
  const settle = (job, state, detail) => { record.begin({ key: `publish:${job}`, object: job, action: 'publish', input: job }); record.settle(`publish:${job}`, state, JSON.stringify(detail)); };
  settle('job_scope', 'retry', { reason: 'publisher_credential_scope' }); record.note('no_pull_request:job_scope', 'job_scope', 'no_pull_request', JSON.stringify({ repo, reason: 'no access', told: true }));
  settle('job_opened', 'done', { url: `https://github.com/${repo}/pull/1` });
  record.note('ineligible:job_patch', 'job_patch', 'ineligible', JSON.stringify({ reason: 'publication_not_requested' }));
  record.note('ineligible:job_own', 'job_own', 'ineligible', JSON.stringify({ reason: 'worker_opened_pull_request' }));
  const got = Object.fromEntries(recordedWithoutPullRequest(record, record.all()).map(item => [item.job, item.reason]));
  assert.deepEqual(got, { job_scope: `the worker's reason: "no access"; Dalan's GitHub token may not write to ${repo}`, job_patch: 'patch only was asked for' });
  assert.deepEqual(recordedWithoutPullRequest(record, record.all(), Date.now() + 8 * 86_400_000), []);
  assert.equal(stewardWord(record, 'job_opened').opened, true); assert.equal(stewardWord(record, 'job_unknown'), null);
  assert.deepEqual(record.stateCounts(), { retry: 1, done: 3 }, 'the kept facts are not counted as actions');
});
