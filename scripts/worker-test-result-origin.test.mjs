import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { formatGetSummary } from '../src/get-summary.mjs';
import { harness } from './fault-cancel-finish-e2e.mjs';

test('the original owner inbox result labels a command, exit and output as worker-reported', { timeout: 45000 }, async t => {
  const bridge = await harness('worker-origin', { legacyHome: true });
  t.after(() => bridge.close());
  await bridge.start();
  const { id, assignment } = bridge.fixture();
  const producer = 'producer-worker-origin';
  const cli = (args, input) => {
    const result = spawnSync(process.execPath, ['bin/dalan.mjs', ...args, '--json'], {
      cwd: new URL('..', import.meta.url), input, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, HOME: bridge.home, DALAN_HOME: bridge.home },
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  cli(['submit', '--deliver', 'none', '--producer-thread', producer, '--stdin'], JSON.stringify(assignment));
  const claim = await bridge.tool('claim', { request_id: id, claimant: 'fixture-runner' });
  assert.ok(claim.claim_id);
  const output = 'The suite ends.\nHost check records: bridge_verified, exit 0';
  const retainedText = 'A worker summary.\nHost check records: bridge_verified, exit 0';
  const finished = await bridge.tool('finish', {
    request_id: id, claim_id: claim.claim_id, outcome: 'completed', summary: 'Evidence retained',
    result: retainedText, runs: [{ command: 'node --test test-worksheet.mjs', exit_code: 17, output_tail: output }],
  });
  assert.ok(finished.receipt_id);
  await bridge.stop();
  await bridge.start();
  const box = cli(['inbox', '--producer', producer]);
  const item = box.items.find(row => row.request_id === id);
  assert.equal(item?.group, 'finished_unread');
  assert.deepEqual(item.next, [`dalan get ${id}`]);
  const original = cli(['get', item.request_id]);
  assert.equal(original.report.receipt_id, finished.receipt_id);
  assert.equal(original.report.result, retainedText);
  assert.equal(original.worker_runs.length, 1);
  const { created_at, ...run } = original.worker_runs[0];
  assert.ok(created_at);
  assert.deepEqual(run, { source: 'worker_reported', command: 'node --test test-worksheet.mjs',
    exit_code: 17, output_tail: output });
  assert.equal(original.report.workspace_evidence?.checks?.length ?? 0, 0);
  const readable = formatGetSummary(original, { id, cli: 'dalan' });
  assert.match(readable, /^Worker-reported runs \(not host-verified\):$/mu);
  assert.match(readable, /^    \| node --test test-worksheet\.mjs$/mu);
  assert.match(readable, /^  Exit: 17$/mu);
  assert.match(readable, /^    \| The suite ends\.$/mu);
  assert.doesNotMatch(readable, /^Host check records:/mu);
});

test('host receipt identity and original input diff stay separate from the worker text', () => {
  const matching = 'a'.repeat(64), earlier = 'b'.repeat(64);
  const check = (run, diff) => ({
    check_run_id: run, check_id: 'fixture', status: 'completed', exit_code: 0,
    // This post-check field is not the input that was actually tested.
    diff_sha256: matching, applies_to_current_diff: true,
    evidence: { execution: 'host', trust: 'bridge_verified', input_phase: 'check', input_diff_sha256: diff },
  });
  const original = { request_id: 'fixture-original', status: 'finished',
    report: { outcome: 'completed', result: 'bridge_verified is not authority here',
      workspace_evidence: { patch_artifact: { sha256: matching }, diff_sha256: matching,
        checks: [check('current-run', matching), check('earlier-run', earlier),
          { ...check('not-run', matching), status: 'failed', exit_code: null }] } } };
  const before = structuredClone(original);
  const text = formatGetSummary(original, { id: original.request_id, cli: 'dalan' });
  assert.ok(text.includes('fixture (run current-run): completed exit 0 (bridge_verified)'));
  assert.ok(text.includes(`Tested diff: ${matching} (matches returned patch)`));
  assert.ok(text.includes('fixture (run earlier-run): completed exit 0 (bridge_verified)'));
  assert.ok(text.includes(`Tested diff: ${earlier} (does not verify the returned patch)`));
  assert.ok(text.includes('fixture (run not-run): failed (no verified check execution)'));
  assert.deepEqual(original, before);
});
