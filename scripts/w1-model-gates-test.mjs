// W1 model gates: the five named properties hold on spec/tla/W1.tla, and each mutant
// (a one-line fault in the model) is caught by the property it targets and by no
// other name.  Checker: everystate 0.4.2 (EVERYSTATE_BIN, or `npx everystate@0.4.2`).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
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

let checkerVerified = false;
function verifyChecker() {
  if (checkerVerified) return;
  const [cmd, pre] = checker();
  const res = spawnSync(cmd, [...pre, '--version'], { encoding: 'utf8', timeout: 60000 });
  assert.equal(res.status, 0, `checker unavailable: ${res.error ?? ''} ${res.stdout ?? ''} ${res.stderr ?? ''}`);
  assert.match(res.stdout, /\b0\.4\.2\b/, `unexpected checker: ${res.stdout}${res.stderr}`);
  checkerVerified = true;
}
test('checker is everystate 0.4.2', verifyChecker);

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

// The checked-in configs are what a person runs. W1.cfg checks the four safety gates over every scenario with two tenants;
// the scan gate is a temporal property that is vacuous outside the scan scenario, so W1Scan.cfg carries it. Together they
// name all five gates, and both pass as written (audit row W1-43).
test('W1.cfg and W1Scan.cfg together name all five gates, and both pass as checked in', () => {
  const specDir = dirname(spec);
  const names = file => readFileSync(join(specDir, file), 'utf8').split('\n')
    .filter(line => /^(INVARIANTS|PROPERTY)\s/.test(line)).flatMap(line => line.split(/\s+/).slice(1)).filter(name => name !== 'TypeOK');
  assert.deepEqual([...names('W1.cfg'), ...names('W1Scan.cfg')].sort(), [...safety, ScanProgress].sort());
  for (const file of ['W1.cfg', 'W1Scan.cfg']) {
    const [cmd, pre] = checker();
    const res = spawnSync(cmd, [...pre, '-json', '-workers', '2', '-config', join(specDir, file), spec], { cwd: dir, encoding: 'utf8', timeout: 120000 });
    const result = JSON.parse((res.stdout ?? '').trim().split('\n').at(-1));
    assert.equal(res.status, 0, `${file}: ${JSON.stringify(result)}`);
    assert.equal(result.status, 'ok');
  }
});

// W2 migration uses the same pinned checker as W1. Missing or invalid checker
// evidence fails the test, including when the migration cases are run alone.
const migrationSpec = join(dirname(spec), 'W2Migration.tla');
const migrationConfig = join(dirname(spec), 'W2Migration.cfg');
for (const [fault, expected] of [
  ['none', null],
  ['GiveLegacyEffectNewKey', 'LegacyKeyStable'],
  ['DropUnresolvedLegacyAttention', 'PendingAttentionRetained'],
  ['AckBlocksReleasedWorker', 'ReleasedCreditIndependent'],
]) {
  test(`W2 migration ${fault}: ${expected ?? 'all gates hold'}`, () => {
    verifyChecker();
    const cfg = join(dir, `W2Migration.${fault}.cfg`);
    writeFileSync(cfg, readFileSync(migrationConfig, 'utf8').replace('Fault = "none"', `Fault = "${fault}"`));
    const [cmd, pre] = checker();
    const {status, stdout, stderr, error} = spawnSync(cmd, [...pre, '-json', '-workers', '2', '-config', cfg, migrationSpec],
      { cwd: dir, encoding: 'utf8', timeout: 45000 });
    assert.ifError(error);
    let result;
    try { result = JSON.parse((stdout ?? '').trim().split('\n').at(-1)); }
    catch { assert.fail(`no JSON from checker (exit ${status}): ${stdout}${stderr}`); }
    assert.equal(status, expected ? 12 : 0, `${stdout}\n${stderr}`);
    assert.equal(result.status, expected ? 'invariant' : 'ok');
    if (expected) {
      assert.equal(result.name, expected);
      assert.ok(result.trace?.length, 'named invariant requires a counterexample');
    } else {
      assert.ok(result.distinct > 0);
    }
  });
}
