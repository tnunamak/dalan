// W1 model gates: the five named properties hold on spec/tla/W1.tla, and each mutant
// (a one-line fault in the model) is caught by the property it targets and by no
// other name.  Checker: everystate 0.4.2 (EVERYSTATE_BIN, or `npx everystate@0.4.2`).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const spec = resolve(dirname(fileURLToPath(import.meta.url)), '../spec/tla/W1.tla');
const [NoUncharged, EarlierEpoch, OneRetirement, HeldOrder, ScanProgress] = [
  'W1NoUnchargedOrCrossTenantGrant', 'W1ExposedEarlierEpochNeverReissuesEffect',
  'W1OneRetirementAndImmutableDecision', 'W1ScopedHeldResumePreservesOrder',
  'W1BoundedScanProgressGivenFairMaintenance'];
const safety = [NoUncharged, EarlierEpoch, OneRetirement, HeldOrder];

// [scenario, tenancy, fault, property that must fail (null: all hold)]
const cases = [
  ['all', 'two', 'none', null],
  ['all', 'one', 'none', null],
  ['scan', 'one', 'none', null],
  ['alloc', 'two', 'borrow', NoUncharged],
  ['alloc', 'two', 'uncharged', NoUncharged],
  ['alloc', 'two', 'cross-tenant', NoUncharged],
  ['exposure', 'one', 'reissue-unknown', EarlierEpoch],
  ['exposure', 'one', 'reissue-retired', EarlierEpoch],
  ['retire', 'one', 'late-consent-rewrites', OneRetirement],
  ['retire', 'one', 'double-release', OneRetirement],
  ['retire', 'one', 'over-budget', OneRetirement],
  ['retire', 'one', 'auto-expire', OneRetirement],
  ['retire', 'one', 'rotate-clears-debt', OneRetirement],
  ['held', 'one', 'resume-consumes-pointer', HeldOrder],
  ['held', 'one', 'resume-moves-tail', HeldOrder],
  ['held', 'one', 'retry-restores-head', HeldOrder],
  ['held', 'one', 'jump-queue', HeldOrder],
  ['held', 'one', 'pointer-plus-one', HeldOrder],
  ['held', 'one', 'empty-advances', HeldOrder],
  ['scan', 'one', 'restart-first-window', ScanProgress],
  ['scan', 'one', 'no-progress', ScanProgress],
];

function checker() {
  const bin = process.env.EVERYSTATE_BIN;
  return bin ? [bin, []] : ['npx', ['-y', 'everystate@0.4.2']];
}

function run(dir, scenario, tenancy, fault, only) {
  const cfg = join(dir, `${scenario}.${tenancy}.${fault}.cfg`);
  const scan = scenario === 'scan';
  writeFileSync(cfg, `SPECIFICATION Spec\nCONSTANTS\n  Scenario = "${scenario}"\n  Fault = "${fault}"\n  Tenancy = "${tenancy}"\n` +
    (scan ? `PROPERTY ${ScanProgress}\nINVARIANTS TypeOK\n` : `INVARIANTS TypeOK ${(only ? [only] : safety).join(' ')}\n`) + 'CHECK_DEADLOCK FALSE\n');
  const [cmd, pre] = checker();
  const res = spawnSync(cmd, [...pre, '-json', '-workers', '2', '-config', cfg, spec],
    { cwd: dir, encoding: 'utf8', timeout: 120000 });
  const lines = (res.stdout ?? '').trim().split('\n');
  let result;
  try { result = JSON.parse(lines.at(-1)); } catch { assert.fail(`no JSON from checker (exit ${res.status}): ${res.stdout}${res.stderr}`); }
  return { code: res.status, result };
}

test('checker is everystate 0.4.2', () => {
  const [cmd, pre] = checker();
  const res = spawnSync(cmd, [...pre, '--version'], { encoding: 'utf8', timeout: 60000 });
  assert.match(res.stdout, /\b0\.4\.2\b/, `unexpected checker: ${res.stdout}${res.stderr}`);
});

const dir = mkdtempSync(join(tmpdir(), 'dalan-w1-model-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

for (const [scenario, tenancy, fault, expected] of cases) {
  const title = expected === null
    ? `${scenario}/${tenancy}: the five gates hold`
    : `mutant ${fault} (${scenario}/${tenancy}) breaks ${expected}`;
  test(title, () => {
    const { code, result } = run(dir, scenario, tenancy, fault, expected);
    if (expected === null) {
      assert.equal(code, 0, JSON.stringify(result));
      assert.equal(result.status, 'ok');
    } else {
      assert.equal(code, expected === ScanProgress ? 13 : 12, JSON.stringify(result).slice(0, 600));
      assert.equal(result.name, expected);
      assert.ok(result.trace?.length > 0, 'a counterexample trace is required');
    }
  });
}
