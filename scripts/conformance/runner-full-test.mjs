import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The conformance gate must pass. Each required variant has a pinned status so that a downgrade (for example PASS to
// SAFETY_HOLDS_NOT_EXACT) is noticed. SAFETY_HOLDS_NOT_EXACT means the safety property held but the variant does not claim an
// exact match with the golden envelope (it drives raw tool arguments or has no golden counterpart).
const EXPECTED_VARIANTS = [
  ['V01-T05-concurrent-claims', 'PASS'],
  ['V02-T09-T28-lost-reply-replay', 'SAFETY_HOLDS_NOT_EXACT'],
  ['V03-T21-T22-cancel-finish-race', 'PASS'],
  ['V04-T23-T24-crash-barriers', 'SAFETY_HOLDS_NOT_EXACT'],
  ['V05-T30-T31-waiter-vs-finish', 'SAFETY_HOLDS_NOT_EXACT'],
  ['V06-T34-T35-delivery-uncertainty', 'PASS'],
  ['V07-inbox-ack-crash', 'PASS'],
  ['V08-deadline-boundaries-and-sweep-races', 'SAFETY_HOLDS_NOT_EXACT'],
];
function assertExpectedEvidence(report) {
  assert.deepEqual(report.variants?.map(({ id, status }) => [id, status]), EXPECTED_VARIANTS, 'full run variant evidence changed');
  assert.deepEqual(report.gateErrors, [], 'the conformance gate must report no errors');
  assert.equal(report.exitStatus, 0, 'the conformance gate must pass');
  assert.equal(report.counts.PASS, 42, 'all fixture traces must have passed');
  assert.equal(report.counts.FAIL, 0, 'fixture traces must not fail');
}

const failingGate = { variants: EXPECTED_VARIANTS.map(([id, status]) => ({ id, status })), gateErrors: ['variant failure or non-run evidence'], exitStatus: 1, counts: { PASS: 42, FAIL: 0 } };
assert.throws(() => assertExpectedEvidence(failingGate), /conformance gate must report no errors/, 'a failing gate must fail this test');
const mutated = { variants: EXPECTED_VARIANTS.map(([id, status], i) => ({ id, status: i === 0 ? 'SAFETY_VIOLATED' : status })), gateErrors: [], exitStatus: 0, counts: { PASS: 42, FAIL: 0 } };
assert.throws(() => assertExpectedEvidence(mutated), /full run variant evidence changed/, 'a V01 status mutation must fail for variant evidence');

function assertPhaseEvidence(rows, minResets) {
  const fixtures = new Set();
  const resets = new Map();
  const started = new Set();
  for (const { phase, fixture, home } of rows) {
    if (phase === 'fixture') {
      assert.ok(fixture && !fixtures.has(fixture) && home === null, 'fresh fixture identity');
      fixtures.add(fixture);
    } else {
      assert.ok(fixtures.has(fixture) && home, 'phase belongs to a constructed fixture');
      if (phase === 'reset') {
        assert.ok(!resets.has(home), 'reset must create a fresh Store home');
        resets.set(home, fixture);
      } else {
        assert.equal(phase, 'process_start');
        assert.equal(resets.get(home), fixture, 'process must use its own reset Store home');
        started.add(home);
      }
    }
  }
  assert.ok(resets.size >= minResets, 'expected enough real fixture resets');
  assert.equal(started.size, resets.size, 'each reset must start its own process');
}

const splitState = [
  { phase: 'fixture', fixture: 'one', home: null },
  { phase: 'fixture', fixture: 'two', home: null },
  { phase: 'reset', fixture: 'one', home: 'store-a' },
  { phase: 'reset', fixture: 'two', home: 'store-b' },
  { phase: 'process_start', fixture: 'two', home: 'store-a' },
];
assert.throws(() => assertPhaseEvidence(splitState, 2), /process must use its own reset Store home/);

const dir = mkdtempSync(join(tmpdir(), 'dalan-conformance-phases-'));
try {
  const phaseFile = join(dir, 'phases.jsonl');
  const result = spawnSync(process.execPath, ['scripts/conformance/runner.mjs', '--no-diagnostic', '--json'], {
    encoding: 'utf8', timeout: 900_000, env: { ...process.env, DALAN_CONFORMANCE_PHASE_FILE: phaseFile },
  });
  assert.equal(result.error, undefined, result.error?.message);
  const report = JSON.parse(result.stdout);
  assertExpectedEvidence(report);
  assert.equal(result.status, report.exitStatus, 'CLI exit status must match the complete report');
  const phases = readFileSync(phaseFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assertPhaseEvidence(phases, 42);
  const counts = Object.fromEntries(['fixture', 'reset', 'process_start'].map(phase => [phase, phases.filter(row => row.phase === phase).length]));
  console.log('Conformance fixture phase counts:', JSON.stringify(counts));
} finally {
  rmSync(dir, { recursive: true, force: true });
}
