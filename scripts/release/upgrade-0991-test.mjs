import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RECOVERY_DEADLINE_MS, EXACT_CANDIDATE_IDENTITY, gradeUpgradeEvidence, planUpgrade } from './upgrade-0991.mjs';

// All observations here are invented; a passing evidence fixture is never a permission to execute.
function fakeDalanAndDisk() {
  return {
    disk: { sameVolume: true, dbBytes: 85, walBytes: 15, freeBytes: 200, dbIdentity: 'db1', homeIdentity: 'home1', transactionId: 'tx1' },
    backup: { writtenId: 'copy1', readbackId: 'copy1', readable: true, intact: true,
      writtenAt: 0, verifiedAt: 1, fromVersion: '0.9.90', dbIdentity: 'db1', homeIdentity: 'home1', transactionId: 'tx1' },
    ownerPin: { recordedPlanId: 'plan1', appliedPlanId: 'plan1', matches: true, verifiedAt: 2, dbIdentity: 'db1', homeIdentity: 'home1', transactionId: 'tx1', candidateIdentity: EXACT_CANDIDATE_IDENTITY, fromVersion: '0.9.90', toVersion: '0.9.91' },
    update: { fromVersion: '0.9.90', toVersion: '0.9.91', artifactExact: true,
      transactionId: 'tx1', switchAt: 3, rollbackRemovedAt: 10, custodyBoundToRecovery: true,
      dbIdentity: 'db1', homeIdentity: 'home1', candidateIdentity: EXACT_CANDIDATE_IDENTITY,
      restart: { receiptId: 'restart1', confirmed: true, at: 4, transactionId: 'tx1',
        runningVersion: '0.9.91', candidateIdentity: EXACT_CANDIDATE_IDENTITY, dbIdentity: 'db1', homeIdentity: 'home1' } },
    recovery: { verifiedId: 'point1', previewId: 'point1', qualified: true, previewInPlace: true, outsideRollback: true,
      transactionId: 'tx1', verifiedAt: 5, admittedAt: 6, holdCode: null,
      restartReceiptId: 'restart1', dbIdentity: 'db1', homeIdentity: 'home1' },
    plugins: { transactionId: 'tx1', dbIdentity: 'db1', homeIdentity: 'home1', expected: ['plugin1'], receipts: [{ id: 'plugin1', outcome: 'refreshed',
      receiptId: 'refresh1', at: 7, transactionId: 'tx1', restartReceiptId: 'restart1', dbIdentity: 'db1', homeIdentity: 'home1' }] },
  };
}

const expectedAnchor = { homeIdentity: 'home1', dbIdentity: 'db1', transactionId: 'tx1',
  candidateIdentity: EXACT_CANDIDATE_IDENTITY, fromVersion: '0.9.90', toVersion: '0.9.91' };
const grade = f => gradeUpgradeEvidence(f, { expected: expectedAnchor });

test('all gates can accept exact fixture evidence, including disk space at the boundary', () => {
  assert.deepEqual(grade(fakeDalanAndDisk()).map(row => row.status), Array(6).fill('PASS'));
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
  [4, 'recovery proof predates the candidate restart', f => { f.recovery.verifiedAt = 3; }],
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
  [0, 'disk measured in another home', f => { f.disk.homeIdentity = 'other'; }],
  [0, 'disk measured on another database', f => { f.disk.dbIdentity = 'other'; }],
  [0, 'disk measured in an older rehearsal', f => { f.disk.transactionId = 'earlier'; }],
  [2, 'owner pin verified in another home', f => { f.ownerPin.homeIdentity = 'other'; }],
  [2, 'owner pin verified on another database', f => { f.ownerPin.dbIdentity = 'other'; }],
  [2, 'owner pin verified in an older rehearsal', f => { f.ownerPin.transactionId = 'earlier'; }],
  [2, 'owner pin verified for another candidate', f => { f.ownerPin.candidateIdentity = 'other'; }],
  [2, 'owner pin verified for another old release', f => { f.ownerPin.fromVersion = '0.9.89'; }],
  [2, 'owner pin verified for another new release', f => { f.ownerPin.toVersion = '0.9.92'; }],
  [3, 'update names another candidate', f => { f.update.candidateIdentity = 'other'; }],
  [4, 'recovery came from another home', f => { f.recovery.homeIdentity = 'other'; }],
  [4, 'recovery came from another database', f => { f.recovery.dbIdentity = 'other'; }],
  [4, 'restart came from another home', f => { f.update.restart.homeIdentity = 'other'; }],
  [4, 'restart came from another database', f => { f.update.restart.dbIdentity = 'other'; }],
  [4, 'restart came from an older rehearsal', f => { f.update.restart.transactionId = 'earlier'; }],
  [4, 'restart is running the old release', f => { f.update.restart.runningVersion = '0.9.90'; }],
  [5, 'refresh observation is from an earlier run', f => { f.plugins.transactionId = 'earlier'; }],
  [5, 'refresh observation came from another home', f => { f.plugins.homeIdentity = 'other'; }],
  [5, 'refresh observation came from another database', f => { f.plugins.dbIdentity = 'other'; }],
  [5, 'refresh receipt came from another home', f => { f.plugins.receipts[0].homeIdentity = 'other'; }],
  [5, 'refresh receipt came from another database', f => { f.plugins.receipts[0].dbIdentity = 'other'; }],
  [5, 'refresh receipt recorded after rollback removal', f => { f.plugins.receipts[0].at = 11; }],
  [5, 'refresh receipt recorded after the deadline', f => { delete f.update.rollbackRemovedAt; f.plugins.receipts[0].at = 3 + DEFAULT_RECOVERY_DEADLINE_MS + 1; }],
  [5, 'two plugins share one refresh receipt', f => {
    f.plugins.expected = ['plugin1', 'plugin2'];
    f.plugins.receipts.push({ ...f.plugins.receipts[0], id: 'plugin2' });
  }],
]) {
  test(`${title} fails its hard gate and stops subsequent checks`, () => {
    const f = fakeDalanAndDisk();
    plant(f);
    const result = grade(f);
    assert.deepEqual(result.map(row => row.status), [...Array(i).fill('PASS'), 'FAIL', ...Array(5 - i).fill('NOT RUN')]);
    if (f.recovery.holdCode === 'recovery_point_unverified') assert.match(result[i].reason, /Remedy: run the backup command/);
  });
}

test('a complete consistent evidence set from another home, database and run fails', () => {
  const f = fakeDalanAndDisk();
  for (const row of [f.disk, f.backup, f.ownerPin, f.update, f.update.restart, f.recovery, f.plugins, f.plugins.receipts[0]]) {
    row.homeIdentity = 'home2'; row.dbIdentity = 'db2'; row.transactionId = 'tx2';
  }
  assert.deepEqual(grade(f).map(row => row.status), ['FAIL', ...Array(5).fill('NOT RUN')]);
  // The same set passes only against its own anchor, proving the anchor is what refused it.
  assert.deepEqual(gradeUpgradeEvidence(f, { expected: { ...expectedAnchor, homeIdentity: 'home2', dbIdentity: 'db2', transactionId: 'tx2' } })
    .map(row => row.status), Array(6).fill('PASS'));
});

test('missing or mismatched expected anchor fails, and same-millisecond evidence passes', () => {
  assert.equal(gradeUpgradeEvidence(fakeDalanAndDisk())[0].status, 'FAIL');
  for (const patch of [{ homeIdentity: 'other' }, { dbIdentity: 'other' }, { transactionId: 'other' },
    { candidateIdentity: 'other' }, { fromVersion: '0.9.89' }, { toVersion: '0.9.92' }]) {
    const result = gradeUpgradeEvidence(fakeDalanAndDisk(), { expected: { ...expectedAnchor, ...patch } });
    assert.ok(result.some(row => row.status === 'FAIL'), JSON.stringify(patch));
  }
  const f = fakeDalanAndDisk();
  f.backup.writtenAt = f.backup.verifiedAt = f.ownerPin.verifiedAt = f.update.switchAt;
  f.update.restart.at = f.recovery.verifiedAt = f.recovery.admittedAt = f.update.switchAt;
  f.update.rollbackRemovedAt = f.plugins.receipts[0].at = f.update.switchAt;
  assert.deepEqual(grade(f).map(row => row.status), Array(6).fill('PASS'));
});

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
