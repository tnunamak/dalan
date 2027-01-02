// What a newcomer reads on the first day, where the words once said the opposite of what had happened.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildDoctorLayers, formatDoctorSummary } from './doctor-layers.mjs';
import { jobTitle } from './job-title.mjs';
import { testLine, testWords } from './worker-run.mjs';

test('a job is named by what it asks for, not by the heading above it', () => {
  assert.equal(jobTitle('Objective:\nAdd a colour module.\n\nExact inputs:\n'), 'Add a colour module.');
  assert.equal(jobTitle('## Task:\n\n**Exact inputs:**\nFix the parser'), 'Fix the parser');
  assert.equal(jobTitle('Objective: add a colour module'), 'Objective: add a colour module');
  assert.equal(jobTitle('\n  Fix the parser: it drops a comma\nmore'), 'Fix the parser: it drops a comma');
  assert.equal(jobTitle('Objective:\n'), 'Objective:');
  assert.equal(jobTitle(undefined), '');
});

test('the last count of a test program is found, and a sentence that only mentions tests is not one', () => {
  const pytest = '======================= 803 passed, 5 warnings in 2.81s ========================';
  assert.equal(testLine(`==== 2 failed, 801 passed in 3.00s ====\nfixing\n${pytest}\ndone`), '803 passed, 5 warnings in 2.81s');
  assert.equal(testLine('\u001b[32m=== 12 passed in 0.10s ===\u001b[0m'), '12 passed in 0.10s');
  assert.equal(testLine('Tests:       1 failed, 11 passed, 12 total'), 'Tests:       1 failed, 11 passed, 12 total');
  assert.equal(testLine('1,024 passed in 63.00s (0:01:03)'), '1,024 passed in 63.00s (0:01:03)');
  assert.equal(testLine('      Tests  34 passed (34)'), 'Tests  34 passed (34)');
  assert.equal(testLine('test result: ok. 7 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s'),
    'test result: ok. 7 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.01s');
  for (const text of ['', 'All tests passed.', '5 warnings', '5 errors', '12 passed', '3 failed', '12 passed, 1 failed in 2.00s and then prose', 'The 3 failed requests were retried', 'DEPRECATED-FLAG', `${'9 passed '.repeat(60)}`, `${'1 passed, '.repeat(28)}x`])
    assert.equal(testLine(text), null, text);
});

test('a failure is shown, whichever output it stands in', () => {
  const good = '12 passed in 1.00s', node = '# tests 3\n# pass 3\n# fail 0\n# skipped 0\n';
  for (const bad of ['5 errors in 2.00s', '1 failed, 11 passed in 2.00s', 'Tests: 1 failed, 11 passed, 12 total']) {
    assert.equal(testWords(good, bad), `the worker's test run says: ${bad}`);
    assert.equal(testWords(bad, good), `the worker's test run says: ${bad}`);
    assert.equal(testWords(node, bad), `the worker's test run says: ${bad}`);
  }
  // A file that fails before its tests run, and an error outside every test, stand in lines of their own.
  for (const [rows, bad] of [['Test Suites: 1 failed, 1 passed, 2 total\nTests:       4 passed, 4 total\nSnapshots:   0 total', 'Test Suites: 1 failed, 1 passed, 2 total'],
    [' Test Files  1 failed | 1 passed (2)\n      Tests  4 passed (4)', 'Test Files  1 failed | 1 passed (2)'], [' Test Files  1 passed (1)\n      Tests  4 passed (4)\n     Errors  1 error', 'Errors  1 error']]) {
    assert.equal(testWords(rows, ''), `the worker's test run says: ${bad}`);
    assert.equal(testWords(`${rows}\n\nfixing it\n\n\n Test Files  2 passed (2)\n      Tests  8 passed (8)`, ''), "the worker's test run says: Tests  8 passed (8)", 'a later run counts');
  }
  const broken = 'ℹ tests 2\nℹ pass 1\nℹ fail 1\nℹ skipped 0\n';
  for (const other of ['', good, node]) assert.equal(testWords(other, broken), 'the worker says: tests failed');
  assert.equal(testWords('done', good), `the worker's test run says: ${good}`);
  assert.equal(testWords(node, ''), 'the worker says: tests passed');
  assert.equal(testWords('I changed it.', '5 errors'), 'tests not reported by the agent');
});

const healthy = { homeSelected: true, running: true, snapshotReason: null, diskFree: 1e12, resourceOrigin: 'http://127.0.0.1:8789', hostReady: false, hostReason: 'resource_limits_unavailable',
  workers: [{ name: 'helper', last_activity_age_ms: 0, unmediated_effects: true }], homeStorage: { fstype: 'ext4', sync_markers: [], supported: true }, serviceSchema: 92, supportedSchema: 92, homeArg: '/h',
  snapshot: { clock: { status: 'verified' }, expired_grants: [], port_bound: true, setup_readiness: { artifact: 'unverified', origin: 'unverified' } } };
const summary = (facts = {}) => formatDoctorSummary(buildDoctorLayers({ ...healthy, ...facts })).join('\n');
test('the self-check of a healthy new installation finds no problem, and a real one is named with its step', () => {
  assert.equal(summary(), 'No problem found on this computer. What waits for you, and your jobs: dalan status');
  const silent = minutes => summary({ workers: [{ name: 'helper', last_activity_age_ms: minutes * 60_000 }] });
  assert.match(silent(30), / {2}worker helper silent for 30 minutes: start or reconnect /);
  assert.match(silent(300), /silent for 5 hours: /); assert.match(silent(26474), /silent for 18 days: /);
  assert.match(summary({ diskFree: 5 }), /^To do:\n {2}disk free below floor: free disk space /);
  assert.match(summary({ snapshot: { ...healthy.snapshot, expired_grants: ['helper'] } }), /^To do:\n {2}worker helper grant expired: .*pair it again: dalan connect --worker helper/);
  assert.match(summary({ snapshot: { ...healthy.snapshot, clock: undefined } }), /clock not observed \(could not be read\): /, 'what could not be read is not passed over');
  // A service that does not answer is one problem, not one for each thing that it would have said.
  assert.match(summary({ running: false, snapshot: null, serviceSchema: null, workers: null }), /^To do:\n {2}service not running: [^\n]*\n {2}Then run dalan doctor again\.$/);
  assert.match(summary({ snapshot: null, snapshotReason: 'snapshot_timed_out', serviceSchema: null, workers: null }), /^To do:\n {2}snapshot timed out \(could not be read\): [^\n]*\n {2}Then run dalan doctor again\.$/);
  assert.match(summary({ workers: [{ name: 'helper', last_activity_age_ms: null }] }), /^To do:\n {2}worker helper has not come for a job yet: start it on this computer with dalan worker run helper -- COMMAND, or /);
  assert.match(summary({ workers: [] }), /^To do:\n {2}no worker yet: /);
});
