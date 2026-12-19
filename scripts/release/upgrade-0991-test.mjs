import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RECOVERY_DEADLINE_MS, gradeUpgradeEvidence, planUpgrade } from './upgrade-0991.mjs';

// All observations here are invented; a passing evidence fixture is never a permission to execute.
function fakeDalanAndDisk() {
  return {
    disk: { sameVolume: true, dbBytes: 85, walBytes: 15, freeBytes: 200 },
    backup: { writtenId: 'copy1', readbackId: 'copy1', readable: true, intact: true,
      writtenAt: 0, verifiedAt: 1, fromVersion: '0.9.90', dbIdentity: 'db1', homeIdentity: 'home1', transactionId: 'tx1' },
    ownerPin: { recordedPlanId: 'plan1', appliedPlanId: 'plan1', matches: true, verifiedAt: 2 },
    update: { fromVersion: '0.9.90', toVersion: '0.9.91', artifactExact: true,
      transactionId: 'tx1', switchAt: 3, rollbackRemovedAt: 10, custodyBoundToRecovery: true,
      dbIdentity: 'db1', homeIdentity: 'home1', candidateIdentity: 'candidate1',
      restart: { receiptId: 'restart1', confirmed: true, at: 4, transactionId: 'tx1',
        runningVersion: '0.9.91', candidateIdentity: 'candidate1', dbIdentity: 'db1', homeIdentity: 'home1' } },
    recovery: { verifiedId: 'point1', previewId: 'point1', qualified: true, previewInPlace: true, outsideRollback: true,
      transactionId: 'tx1', verifiedAt: 5, admittedAt: 6, holdCode: null,
      restartReceiptId: 'restart1', dbIdentity: 'db1', homeIdentity: 'home1' },
    plugins: { transactionId: 'tx1', expected: ['plugin1'], receipts: [{ id: 'plugin1', outcome: 'refreshed',
      receiptId: 'refresh1', at: 7, transactionId: 'tx1', restartReceiptId: 'restart1' }] },
  };
}

test('all gates can accept exact fixture evidence, including disk space at the boundary', () => {
  assert.deepEqual(gradeUpgradeEvidence(fakeDalanAndDisk()).map(row => row.status), Array(6).fill('PASS'));
});

for (const [i, title, plant] of [
  [0, 'one byte under twice database and WAL', f => { f.disk.freeBytes--; }],
  [0, 'wrong disk volume', f => { f.disk.sameVolume = false; }],
  [1, 'different backup opened', f => { f.backup.readbackId = 'wrong'; }],
  [1, 'backup written after its own proof', f => { f.backup.writtenAt = 2; }],
  [1, 'backup came from the candidate release', f => { f.backup.fromVersion = '0.9.91'; }],
  [1, 'backup came from another database', f => { f.backup.dbIdentity = 'other'; }],
  [1, 'backup came from another home', f => { f.backup.homeIdentity = 'other'; }],
  [1, 'backup came from an older rehearsal', f => { f.backup.transactionId = 'earlier'; }],
  [1, 'backup verified after switch', f => { f.backup.verifiedAt = 4; }],
  [2, 'previous install options changed', f => { f.ownerPin.appliedPlanId = 'wrong'; }],
  [3, 'unqualified rollback custody', f => { f.update.custodyBoundToRecovery = false; }],
  [3, 'candidate version is not the real release', f => { f.update.toVersion = '0.9.86'; }],
  [4, 'recovery proof predates the candidate restart', f => { f.recovery.verifiedAt = 4; }],
  [4, 'restart was not confirmed', f => { f.update.restart.confirmed = false; }],
  [4, 'restart returned the wrong candidate', f => { f.update.restart.candidateIdentity = 'old'; }],
  [4, 'restart predates the switch', f => { f.update.restart.at = 2; }],
  [4, 'recovery named a previous restart', f => { f.recovery.restartReceiptId = 'earlier'; }],
  [4, 'recovery point remained held', f => { f.recovery.holdCode = 'recovery_point_unverified'; }],
  [4, 'hold code unavailable', f => { delete f.recovery.holdCode; }],
  [4, 'admission preceded recovery verification', f => { f.recovery.admittedAt = 4; }],
  [4, 'rollback removed before recovery proof', f => { f.update.rollbackRemovedAt = 3; }],
  [4, 'recovery copy is inside rollback cleanup', f => { f.recovery.outsideRollback = false; }],
  [4, 'wrong transaction', f => { f.recovery.transactionId = 'wrong'; }],
  [4, 'hold or expiry after the deadline', f => {
    f.recovery.verifiedAt += DEFAULT_RECOVERY_DEADLINE_MS; f.recovery.admittedAt = f.recovery.verifiedAt + 1;
    f.recovery.holdCode = 'recovery_point_unverified';
  }],
  [5, 'refresh observation absent', f => { f.plugins = null; }],
  [5, 'refresh receipt is from an earlier run', f => { f.plugins.receipts[0].transactionId = 'earlier'; }],
  [5, 'refresh receipt predates the switch', f => { f.plugins.receipts[0].at = 2; }],
  [5, 'refresh receipt is not bound to the restart', f => { f.plugins.receipts[0].restartReceiptId = 'earlier'; }],
  [5, 'refresh missing', f => { f.plugins.receipts = []; }],
  [5, 'refresh skipped', f => { f.plugins.receipts[0].outcome = 'skipped'; }],
]) {
  test(`${title} fails its hard gate and stops subsequent checks`, () => {
    const f = fakeDalanAndDisk();
    plant(f);
    const result = gradeUpgradeEvidence(f);
    assert.deepEqual(result.map(row => row.status), [...Array(i).fill('PASS'), 'FAIL', ...Array(5 - i).fill('NOT RUN')]);
    if (f.recovery.holdCode === 'recovery_point_unverified') assert.match(result[i].reason, /Remedy: run the backup command/);
  });
}

test('custom deadline is bounded and the dry plan performs no acquisition or execution', () => {
  assert.throws(() => planUpgrade({ deadlineMs: -1 }), /deadline/i);
  assert.throws(() => gradeUpgradeEvidence({}, { deadlineMs: 86400001 }), /deadline/i);
  assert.equal(planUpgrade().recoveryDeadlineMs, DEFAULT_RECOVERY_DEADLINE_MS);
  assert.deepEqual(planUpgrade({ deadlineMs: 1234 }).stages.map(st => st.status), Array(6).fill('NOT RUN'));
  assert.equal(planUpgrade().executionAuthorized, false);
});

test('CLI dry run is only a plan; --execute stops before the first live step', () => {
  const cli = fileURLToPath(new URL('./upgrade-0991.mjs', import.meta.url));
  const dry = spawnSync(process.execPath, [cli], { encoding: 'utf8' });
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).mode, 'dry-run');
  const action = spawnSync(process.execPath, [cli, '--execute', '--deadline-ms', '1000'], { encoding: 'utf8' });
  assert.equal(action.status, 1, action.stderr);
  const plan = JSON.parse(action.stdout);
  assert.equal(plan.mode, 'execute-refused');
  assert.equal(plan.executionAuthorized, false);
  assert.equal(plan.recoveryDeadlineMs, 1000);
  assert.match(plan.preflight.blockers[0], /0\.9\.86/);
  assert.ok(plan.stages.every(step => step.status === 'NOT RUN'));
});
