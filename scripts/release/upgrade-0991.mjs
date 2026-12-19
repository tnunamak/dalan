// Development-only upgrade gate planner. This exact checkout cannot qualify an installed upgrade.
// The planner neither opens an owner's paths nor invokes an installer, updater, or process manager.
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_RECOVERY_DEADLINE_MS = 15 * 60 * 1000;
const maximumDeadlineMs = 24 * 60 * 60 * 1000;
const sourceRelease = '0.9.90';
const requestedRelease = '0.9.91';
export const EXACT_CANDIDATE_IDENTITY =
   '17116dc9c18f0a9604281e0cb092d8186e69ccba';
const exactCandidate = EXACT_CANDIDATE_IDENTITY;
const actualCandidateVersion = '0.9.86'; // package.json:3 at the exact candidate pin above.

// Historical command spellings below are documentation, not argv templates or callable operations.
// v0.9.90 src/db-backup-cli.mjs:10–12,35–45,48–63: archive export checks readability,
// but is not a proof that a newer release can restore the archive in place.
// v0.9.90 src/service.mjs:999–1023,1056–1065: installer invocation is not recoverable
// from an arbitrary managed receipt by guessing flags.
// v0.9.90 src/service-update.mjs:85–91,720–740: forward-only exact package identity.
// v0.9.90 src/service-update.mjs:798–832: old health precedes final config and rollback cleanup.
const stages = [
  { id: 'disk', action: 'Measure free bytes on the database volume and database plus WAL bytes.' },
  { id: 'backup', action: 'Create a backup and verify the exact artifact is readable and intact before the switch.' },
  { id: 'ownerPin', action: 'Replay the recorded, approved install plan and verify the exact owner pin before restart.' },
  { id: 'update', action: 'Use the installed updater with an exact, newer candidate and a proven rollback custody boundary.' },
  { id: 'recovery', action: 'Wait for the candidate to prove retained in-place recovery before new admission.' },
  { id: 'plugins', action: 'Verify a terminal refresh receipt for every declared requester plugin.' },
];
const string = value => typeof value === 'string' && value.length > 0;
const nat = value => Number.isSafeInteger(value) && value >= 0;
const exact = (a, b) => string(a) && a === b;
// Equal timestamps are allowed: an event and its check can share a millisecond.
const ordered = (a, b) => nat(a) && nat(b) && a <= b;
function sameHomeAndDb(observed, anchor) {
  return exact(observed?.homeIdentity, anchor?.homeIdentity) && exact(observed?.dbIdentity, anchor?.dbIdentity);
}
// Every observation must match the caller's expected anchor (the operator's actual
// home/database/transaction), not merely other fields in the same evidence object,
// so a consistent set replayed from another home/database/run cannot pass.
function boundToExpected(observed, expected) {
  return sameHomeAndDb(observed, expected) && exact(observed?.transactionId, expected?.transactionId);
}
function diskOK(row, update, expected) {
  return row?.sameVolume === true && boundToExpected(row, expected) && boundToExpected(update, expected) &&
    nat(row.dbBytes) && nat(row.walBytes) && nat(row.freeBytes) &&
    BigInt(row.freeBytes) >= 2n * (BigInt(row.dbBytes) + BigInt(row.walBytes));
}
function backupOK(backup, update, expected) {
  return backup?.intact === true && backup?.readable === true && exact(backup.writtenId, backup.readbackId) &&
    exact(backup.fromVersion, expected?.fromVersion) && exact(backup.fromVersion, update?.fromVersion) && boundToExpected(backup, expected) && boundToExpected(update, expected) && ordered(backup.writtenAt, backup.verifiedAt) &&
    ordered(backup.verifiedAt, update?.switchAt);
}
function confirmedCandidateRestart(update, expected) {
  const restart = update?.restart;
  return restart?.confirmed === true && string(restart.receiptId) &&
    boundToExpected(restart, expected) && boundToExpected(update, expected) &&
    exact(restart.candidateIdentity, expected?.candidateIdentity) && exact(restart.candidateIdentity, exactCandidate) &&
    exact(restart.candidateIdentity, update.candidateIdentity) && exact(restart.runningVersion, expected?.toVersion) &&
    exact(restart.runningVersion, update.toVersion) &&
    ordered(update.switchAt, restart.at);
}
function pluginsOK(observation, update, anchor, deadlineMs) {
  const { expected, receipts, transactionId } = observation ?? {};
  if (!boundToExpected(observation, anchor) || !exact(transactionId, update?.transactionId) || !confirmedCandidateRestart(update, anchor)) return false;
  if (!Array.isArray(expected) || !Array.isArray(receipts) || expected.length !== receipts.length) return false;
  const outstanding = new Set(expected);
  if (outstanding.size !== expected.length || !expected.every(string)) return false;
  const receiptIds = new Set();
  return receipts.every(row => {
    if (row?.outcome !== 'refreshed' || !outstanding.delete(row.id) || !string(row.receiptId) ||
        receiptIds.has(row.receiptId) || !boundToExpected(row, anchor) || !exact(row.transactionId, transactionId) ||
        !exact(row.restartReceiptId, update.restart.receiptId) || !ordered(update.restart.at, row.at) ||
        row.at - update.switchAt > deadlineMs ||
        (update.rollbackRemovedAt !== undefined && !ordered(row.at, update.rollbackRemovedAt))) return false;
    receiptIds.add(row.receiptId);
    return true;
  });
}
function validDeadline(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximumDeadlineMs)
    throw new RangeError('Recovery deadline must be an integer from 1 through 86400000 milliseconds.');
  return value;
}

// This export grades already-recorded evidence for a rehearsal caller; it does not acquire
// evidence or confer execution authority. Missing evidence is not a passing gate.
// The property names here are an internal evidence contract, NOT shipped status fields.
export function gradeUpgradeEvidence(evidence = {}, { deadlineMs = DEFAULT_RECOVERY_DEADLINE_MS, expected } = {}) {
  validDeadline(deadlineMs);
  const { disk, backup, ownerPin, update, recovery, plugins } = evidence ?? {};
  const gate = [
    [diskOK(disk, update, expected), 'Need at least twice the database plus WAL bytes free on the actual database volume.'],
    [backupOK(backup, update, expected), 'Need a readable, intact backup taken and verified in order on the old release, on this database and home, before this switch. An archive read is not a newer in-place restore proof.'],
    [ownerPin?.matches === true && exact(ownerPin.recordedPlanId, ownerPin.appliedPlanId) &&
      boundToExpected(ownerPin, expected) && boundToExpected(update, expected) &&
      exact(ownerPin.candidateIdentity, expected?.candidateIdentity) && exact(ownerPin.candidateIdentity, exactCandidate) &&
      exact(ownerPin.fromVersion, expected?.fromVersion) && exact(ownerPin.toVersion, expected?.toVersion) &&
      ordered(ownerPin.verifiedAt, update?.switchAt), 'Need the same recorded install plan and positively verified owner pin before the switch.'],
    [expected?.fromVersion === sourceRelease && expected?.toVersion === requestedRelease &&
      exact(update?.fromVersion, expected.fromVersion) && exact(update?.toVersion, expected.toVersion) &&
      boundToExpected(update, expected) && exact(update?.candidateIdentity, expected.candidateIdentity) &&
      exact(update?.candidateIdentity, exactCandidate) && update?.artifactExact === true &&
      update?.custodyBoundToRecovery === true && nat(update.switchAt), 'Need the exact versioned release and a rollback transaction that retains custody until recovery is verified.'],
    [recovery?.qualified === true && exact(recovery.verifiedId, recovery.previewId) && recovery.previewInPlace === true && recovery.outsideRollback === true &&
      recovery.holdCode === null && boundToExpected(recovery, expected) && exact(update?.transactionId, recovery.transactionId) &&
      confirmedCandidateRestart(update, expected) && exact(recovery.restartReceiptId, update.restart.receiptId) &&
      ordered(update.restart.at, recovery.verifiedAt) && recovery.verifiedAt - update.switchAt <= deadlineMs &&
      ordered(recovery.verifiedAt, recovery.admittedAt) &&
      (update.rollbackRemovedAt === undefined || ordered(recovery.verifiedAt, update.rollbackRemovedAt)), recovery?.holdCode === 'recovery_point_unverified'
      ? 'Recovery point is unverified. Remedy: run the backup command only through the supported managed recovery procedure; do not treat health as proof.'
      : 'Need an explicitly unheld, retained, restore-qualified recovery point after the confirmed candidate restart, before admission and inside the deadline.'],
    [pluginsOK(plugins, update, expected, deadlineMs), 'Need a distinct terminal refresh receipt for every declared requester plugin after this candidate restart, bound to this home, database and transaction before rollback removal; skipped or missing is not a refresh.'],
  ];
  let stopped = false;
  return stages.map((stage, i) => {
    if (stopped) return { ...stage, status: 'NOT RUN', reason: 'An earlier hard gate refused.' };
    const [proved, reason] = gate[i];
    stopped = !proved;
    return proved ? { ...stage, status: 'PASS' } : { ...stage, status: 'FAIL', reason };
  });
}

export function planUpgrade({ execute = false, deadlineMs = DEFAULT_RECOVERY_DEADLINE_MS } = {}) {
  validDeadline(deadlineMs);
  const blockers = [
    `Exact candidate ${exactCandidate} declares ${actualCandidateVersion}; the ${sourceRelease} updater cannot switch to it as ${requestedRelease}.`,
    'The exact candidate has no proven recovery-point status or complete requester-plugin refresh receipts.',
    'The old updater can remove rollback data after health, before recovery-point verification; an external post-restart poll is not a rollback gate.',
    'No supported adapter is bound to a confined installer replay, authenticated release artifact, and owner-approved transaction.',
  ];
  return { mode: execute ? 'execute-refused' : 'dry-run', executionAuthorized: false, recoveryDeadlineMs: deadlineMs,
    preflight: { status: 'FAIL', blockers },
    stages: stages.map(stage => ({ ...stage, status: 'NOT RUN', reason: 'Live preflight is unavailable for the exact candidate.' })) };
}

function options(argv) {
  let execute = false;
  let deadline;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--execute' && !execute) execute = true;
    else if (argv[i] === '--deadline-ms' && deadline === undefined && /^\d+$/.test(argv[i + 1] ?? ''))
      deadline = Number(argv[++i]);
    else throw new Error('Usage: node scripts/release/upgrade-0991.mjs [--execute] [--deadline-ms MILLISECONDS]');
  }
  return { execute, deadlineMs: deadline };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const plan = planUpgrade(options(process.argv.slice(2)));
    process.stdout.write(JSON.stringify(plan, null, 2) + '\n');
    if (plan.mode === 'execute-refused') process.exitCode = 1;
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 64;
  }
}
