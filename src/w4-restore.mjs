// W4 restore admission in v1 terms (docs/design/target-architecture-v3.md W4.2 "Restore must prove the latest accepted history",
// Amendment 2). The witness checkpoint and the refusal live in restore-witness.mjs: an in-place restore goes ahead only when the copy
// equals the newest checkpoint and the live history, otherwise it is `restore_unverified`. This module holds the two steps around a
// permitted restore:
//   - carryLiveHighWater: before the swap, the copy takes the live Store's sequence high-water and a new Store incarnation, so no
//     sequence below the protected high-water is handed out again and rows written after the restore are told apart from earlier ones.
//   - createRecoveryCatchup: when a bridge opens with deadlines that came due while it was stopped (after a restore, or any restart),
//     the drain settles that backlog, oldest first, before the bridge admits new work (v3 W4.1 "Restore and drain oldest charged
//     entries first", W4.2 "drain overdue originals before reopening").
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { W4_CLOCK_REQUALIFY_MS } from './w4-clock.mjs';

export const RECOVERY_REASON = 'recovery-backlog';

const hasTable = (db, name) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

// `staged` is the plain copy that passed the witness check; `live` is the database it will replace (read only, under the restore fence).
// Returns what was carried, for the restore plan. Throws if the copy cannot be written back as one file.
export function carryLiveHighWater(staged, live) {
  const source = new DatabaseSync(live, { readOnly: true });
  let sequences;
  try { sequences = hasTable(source, 'sqlite_sequence') ? source.prepare('SELECT name, seq FROM sqlite_sequence').all() : []; }
  finally { source.close(); }
  const db = new DatabaseSync(staged);
  const carried = {};
  let incarnation = null;
  try {
    db.exec('BEGIN IMMEDIATE');
    if (!hasTable(db, 'sqlite_sequence')) sequences = [];
    for (const { name, seq } of sequences) {
      if (!hasTable(db, name)) continue;
      const mine = db.prepare('SELECT seq FROM sqlite_sequence WHERE name=?').get(name)?.seq ?? null;
      if (mine !== null && mine >= seq) continue;
      if (mine === null) db.prepare('INSERT INTO sqlite_sequence(name, seq) VALUES(?, ?)').run(name, seq);
      else db.prepare('UPDATE sqlite_sequence SET seq=? WHERE name=?').run(seq, name);
      carried[name] = seq;
    }
    if (hasTable(db, 'settlement_service')) {
      incarnation = `inc_${randomUUID()}`;
      db.prepare('UPDATE settlement_service SET incarnation=? WHERE id=1').run(incarnation);
    }
    db.exec('COMMIT');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* not in a transaction */ }
    throw error;
  } finally { db.close(); }
  // Only the main file is renamed into place, so the copy must not leave its last write in a sidecar.
  for (const tail of ['-wal', '-journal']) {
    if ((fs.statSync(staged + tail, { throwIfNoEntry: false })?.size ?? 0) > 0) throw new Error(`the staged copy left a non-empty ${tail} file`);
  }
  return { sequences: carried, incarnation };
}

// Intake gate for the backlog that was already due when this Store opened. `openedMs` is the Store's wall time at open. It arms at
// construction and records the backlog, so held() names the remaining backlog from open -- before the first drain -- until the drain
// has settled every envelope that was due at open. The drain already serves the oldest (due_ms, seq) first, so these are the reserved
// turns; no new work is admitted ahead of them. The expected bound is the clock-uncertainty cutoff lag S (`uncertaintyMs`, as in the
// drain meter), plus the configured clock requalification allowance and one round per `budget` envelopes.
// This is a measurement, not a deadline for operator attestation after an unknown boot or clock.
// The opening cutoff and elapsed observation have different clocks: never subtract a UTC cutoff from a monotonic tick.
export function createRecoveryCatchup({ db, tenant, openedMs, openedTickMs = openedMs, budget, intervalMs, uncertaintyMs = 2_000, requalifyMs = W4_CLOCK_REQUALIFY_MS }) {
  const remaining = () => hasTable(db, 'settlement_envelopes')
    ? db.prepare("SELECT count(*) n, min(due_ms) oldest FROM settlement_envelopes WHERE tenant=? AND state='open' AND due_ms<=?").get(tenant, openedMs)
    : { n: 0, oldest: null };
  let armedAt = openedTickMs, backlog = remaining().n, caughtUpAt = backlog === 0 ? openedTickMs : null;
  const boundMs = () => uncertaintyMs + requalifyMs + Math.ceil(backlog / budget) * intervalMs;
  return {
    arm(nowMs) {
      if (armedAt !== null) return;
      armedAt = nowMs;
      backlog = remaining().n;
      if (backlog === 0) caughtUpAt = nowMs;
    },
    // null when intake may open; otherwise { remaining, oldest_due_ms, bound_ms }.
    held(nowMs) {
      if (armedAt === null || caughtUpAt !== null) return null;
      const r = remaining();
      if (r.n === 0) { caughtUpAt = nowMs; return null; }
      return { remaining: r.n, oldest_due_ms: r.oldest, bound_ms: boundMs() };
    },
    status(nowMs) {
      if (armedAt === null || backlog === 0) return null;
      const took = (caughtUpAt ?? nowMs) - armedAt;
      return { backlog_at_open: backlog, bound_ms: boundMs(), ...(caughtUpAt === null ? { remaining: remaining().n, elapsed_ms: took } : { caught_up_ms: took }),
        ...(took > boundMs() ? { missed_by_ms: took - boundMs() } : {}) };
    },
  };
}
