// A bridge database the size of the live one, for timing and planning the owner status read. The shape (row counts per table,
// outcome mix, text sizes) was read from the live bridge database on 2026-12-15 (read-only); the content is synthetic. Rows
// are written with plain INSERTs in one transaction after a Store has created the schema, so generation takes seconds.
import { Store } from '../../src/store.mjs';

// Live shape, 2026-12-15: 67,412 finished and 9,057 cancelled jobs; 11,514 blocked reports; ~1 progress note, ~2.5
// notifications, ~1 decision and ~6 lifecycle events per job; job payloads average 8.5 KB, results 2.1 KB.
export const LIVE_SHAPE = Object.freeze({
  finished: 65000, cancelled: 9000, queued: 60, claimed: 8, blockedShare: 0.17, blockedNoteShare: 0.015,
  notificationsPerJob: 2.5, lifecyclePerJob: 6, payloadBytes: 8500, resultBytes: 2100, summaryBytes: 270, noteBytes: 180,
});

const filler = n => 'x'.repeat(Math.max(0, n));

/** Create the schema with a Store at `file`, then fill it to the live shape. Returns row counts. */
export function buildStatusCostFixture(file, { shape = LIVE_SHAPE, now = Date.now() } = {}) {
  const db = new Store(file).db;
  // Generation only: nothing here needs to survive a crash, and durable writes would dominate the run time.
  db.exec('PRAGMA synchronous=OFF; PRAGMA cache_size=-262144');
  const day = 24 * 3600 * 1000, span = 30 * day;
  const iso = ms => new Date(ms).toISOString();
  const ins = {
    assignment: db.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,cancelled_at,
      target_worker,execution,consumer) VALUES(?,?,?,?,?,?,?,?,?,?,?)`),
    claim: db.prepare(`INSERT INTO claims(request_id,claimant,claim_id,claimed_at,subject,worker,lane_key,lane_scope,state)
      VALUES(?,?,?,?,?,?,?,?,?)`),
    report: db.prepare(`INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,worker) VALUES(?,?,?,?,?,?,?,?)`),
    progress: db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)'),
    notification: db.prepare('INSERT INTO notifications(id,kind,request_id,body,state,created_at) VALUES(?,?,?,?,?,?)'),
    decision: db.prepare("INSERT INTO decisions(request_id,decision,actor,via,at) VALUES(?,?,'owner','cli',?)"),
    lifecycle: db.prepare("INSERT INTO lifecycle_events(request_id,claim_id,epoch,type,at,actor,source,worker) VALUES(?,?,1,?,?,'worker:owner','live',?)"),
  };
  const payload = id => JSON.stringify({ schema_version: 1, request_id: id, brief: filler(shape.payloadBytes - 120), inputs: [],
    expected_output: 'one', execution_scope: 'read-only' });
  const counts = { assignments: 0, reports: 0, progress: 0, notifications: 0, decisions: 0, lifecycle_events: 0, claims: 0 };
  const total = shape.finished + shape.cancelled + shape.queued + shape.claimed;
  db.exec('BEGIN');
  try {
    for (let i = 0; i < total; i++) {
      const id = `req_fixture_${String(i).padStart(6, '0')}`, at = now - span + Math.floor((i / total) * span);
      const worker = i % 3 ? 'dot' : 'muse';
      const status = i < shape.finished ? 'finished' : i < shape.finished + shape.cancelled ? 'cancelled'
        : i < shape.finished + shape.cancelled + shape.queued ? 'queued' : 'claimed';
      ins.assignment.run(id, payload(id), `sha256:${i}`, 'thread', 'env', status, iso(at), status === 'cancelled' ? iso(at + 60000) : null,
        worker, 'none', 'unnamed-legacy');
      counts.assignments++;
      if (status === 'queued') continue;
      const claimId = `claim_fixture_${i}`;
      ins.claim.run(id, worker, claimId, iso(at + 1000), 'owner', worker, worker, 'worker', status === 'claimed' ? 'active' : 'abandoned');
      counts.claims++;
      const blockedNote = (i % 1000) < shape.blockedNoteShare * 1000;
      ins.progress.run(id, (blockedNote ? 'BLOCKED: ' : '') + filler(shape.noteBytes), iso(at + 2000), worker); counts.progress++;
      for (const type of ['queued', 'claimed', 'working', 'completed', 'consumed', 'accepted'].slice(0, shape.lifecyclePerJob)) {
        ins.lifecycle.run(id, claimId, type, iso(at + 3000), worker); counts.lifecycle_events++;
      }
      if (status !== 'finished') continue;
      const blocked = (i % 100) < shape.blockedShare * 100;
      ins.report.run(id, claimId, blocked ? 'blocked' : 'completed', filler(shape.summaryBytes), filler(shape.resultBytes), `report_${i}`, iso(at + 4000), worker);
      counts.reports++;
      const notes = Math.floor(shape.notificationsPerJob) + ((i % 2) < (shape.notificationsPerJob % 1) * 2 ? 1 : 0);
      for (let n = 0; n < notes; n++) {
        ins.notification.run(`evt_fixture_${i}_${n}`, n % 2 ? 'wait' : 'event', id, filler(300), 'delivered', iso(at + 5000)); counts.notifications++;
      }
      ins.decision.run(id, 'accepted', iso(at + 6000)); counts.decisions++;
    }
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  db.close();
  return counts;
}
