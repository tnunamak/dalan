// Each code change that comes back says in one line: passed, failed, or the one reason why Dalan did not test it.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-verdict-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const { buildTestSummary, completionFacts } = await import('./build-test-summary.mjs');
const { UNTESTED_CAUSES, VERIFICATION_NOT_RUN_REASONS } = await import('./delegated-result-fields.mjs');
const { NOT_RUN_REASONS_WITH_FIXES } = await import('./forge-verification.mjs');
const { formatGetSummary, formatWaitLine } = await import('./get-summary.mjs');
const { buildInbox, formatInbox } = await import('./inbox.mjs');
const { Store } = await import('./store.mjs');

const digest = 'a'.repeat(64), plan = { id: 'fixture-plan', version: 1 };
const job = (verification, report = {}) => ({ status: 'finished', request_id: 'fixture-job', assignment: { execution_scope: 'implementation' },
  report: { outcome: 'completed', summary: 'Done.', result: 'All tests pass.', receipt_id: 'report_exact', delegated_result: verification && { verification }, ...report } });
const checked = state => job({ state, reason: state === 'passed' ? null : 'required_check_failed', plan,
  checks: [{ check_id: 'unit', state, check_run_id: 'run', selector: { check_id: 'unit', plan }, result: { exit_code: state === 'passed' ? 0 : 1 } }] });
const withReceipt = state => { const j = checked(state); j.report.delegated_result.receipts = { e5_check_runs: [{ request_id: 'fixture-job', report_id: 'report_exact',
  plan_id: plan.id, plan_version: 1, check_id: 'unit', run_id: 'run', state, exit_code: state === 'passed' ? 0 : 1 }] }; return j; };
const line = (reason, cause) => buildTestSummary(job({ state: 'not_run', reason, ...(cause ? { cause } : {}) }));

test('a tested change says passed or failed first', () => {
  assert.match(buildTestSummary(withReceipt('passed')), /^Tests: passed\. Dalan checked the finished change: unit /);
  assert.match(buildTestSummary(withReceipt('failed')), /^Tests: failed\. Dalan checked the finished change: unit /);
});

test('every known reason gives one line with one reason in words', () => {
  const reasons = new Set([...VERIFICATION_NOT_RUN_REASONS, ...NOT_RUN_REASONS_WITH_FIXES].filter(r => !/^(?:forge_ci|not_published)/.test(r)));
  for (const reason of reasons) {
    const said = line(reason);
    assert.match(said, /^Tests: (?:not run by Dalan|no result from Dalan)\. [A-Z][^\n]+ \([a-z0-9_]+\)\.$/, reason);
    assert.equal(said.match(/\([a-z0-9_]+\)/g).length, 1, reason);
    assert.ok(said.includes(`(${reason})`), reason);
  }
  assert.match(line('a_reason_from_a_later_version'), /could not run its check on this change \(a_reason_from_a_later_version\)\.$/);
  assert.match(buildTestSummary(job(null)), /^Tests: not run by Dalan\. No check was planned/, 'a result without a record of checks still has a line');
});

test('each cause recorded when the job was sent has its own words, and only a known cause is shown', () => {
  const general = line('host_execution_not_used'), said = UNTESTED_CAUSES.map(cause => line('host_execution_not_used', cause));
  assert.equal(new Set([general, ...said]).size, UNTESTED_CAUSES.length + 1);
  UNTESTED_CAUSES.forEach((cause, i) => { assert.ok(said[i].endsWith(`(${cause}).`)); assert.doesNotMatch(said[i], /could not run its check on this change/); });
  assert.equal(line('host_execution_not_used', 'made_up'), general);
  assert.equal(line('host_busy', 'no_check'), line('host_busy'), 'a cause explains only a job that was sent without a test');
});

test('a worker that says that its tests pass is never shown as tested', () => {
  const claim = job({ state: 'not_run', reason: 'host_execution_not_used', cause: 'no_check' }, { summary: 'Tests: passed. Dalan checked the finished change.' });
  claim.worker_runs = [{ command: 'npm test', exit_code: 0 }];
  assert.match(buildTestSummary(claim), /^Tests: not run by Dalan\./);
  assert.doesNotMatch(buildTestSummary(claim), /passed/);
  assert.equal(completionFacts(claim).tests, 'none');
  assert.match(buildTestSummary(checked('passed')), /^Tests: no result from Dalan\. .*\(check_receipt_absent\)\.$/, 'a pass without its receipt is no pass');
});

test('get, wait and the inbox show the same reason', () => {
  const untested = job({ state: 'not_run', reason: 'host_execution_not_used', cause: 'part_of_repository', evidence: 'none' }), summary = buildTestSummary(untested);
  const get = formatGetSummary({ ...untested, test_summary: summary }, { id: 'fixture-job', cli: 'dalan' }).split('\n');
  assert.deepEqual(get.filter(l => l.startsWith('Tests:')), [summary]);
  assert.ok(get.indexOf(summary) < get.indexOf('Summary:'), 'above the words of the worker');
  assert.equal(formatWaitLine({ status: 'finished', test_summary: summary, delegated_result: untested.report.delegated_result }, { id: 'fixture-job', cli: 'dalan', seconds: 1 }),
    `Job fixture-job: finished. Read it with: dalan get fixture-job\n${summary}`);
  const row = completion => formatInbox(buildInbox([{ request_id: 'fixture-job', status: 'finished', inbox: { target_worker: 'w', brief: 'do it', outcome: 'completed',
    finished_at: '2026-12-14T12:00:00.000Z', consumed: false, decision: null, completion } }], {}));
  assert.ok(row(completionFacts(untested)).includes(`[${summary}]`));
  assert.ok(row(completionFacts(withReceipt('failed'))).includes('[Tests: failed]'));
  assert.ok(row(completionFacts(withReceipt('passed'))).includes('[Tests: passed]'));
});

test('the cause known when the job is sent reaches its result, also after the settings changed', () => {
  const store = new Store(path.join(dir, 'isolated.sqlite'));
  try {
    const send = (id, execution, untestedCause) => {
      const payload = { schema_version: 1, request_id: id, brief: 'Change it', inputs: [], execution_scope: 'implementation', expected_output: 'a patch' };
      store.submit(payload, { mode: 'none' }, null, 'fixture-owner', false, null, 'normal', null, payload, null, 'dot', execution, 'none',
        ...Array(10).fill(null), undefined, undefined, false, undefined, ...Array(6).fill(null), { untestedCause });
      const claim = store.claim(id, 'fixture-worker', 'worker', 9);
      store.finish(id, claim.claim_id, 'completed', 'All tests pass', 'Done', 'worker', { diff_sha256: digest, diff_bytes: 9, patch_artifact: { kind: 'patch', artifact_id: 'art_fixture1', sha256: digest, size: 9 } });
      return store.get(id);
    };
    for (const cause of UNTESTED_CAUSES) assert.ok(buildTestSummary(send(`job-${cause.replaceAll('_', '-')}`, 'none', cause)).endsWith(`(${cause}).`), cause);
    assert.match(buildTestSummary(send('job-older', 'worker', null)), /\(host_execution_not_used\)\.$/);
    assert.equal(store.ownerInbox('job-no-check').completion.untested_reason, 'no_check');
  } finally { store.db.close(); }
});
