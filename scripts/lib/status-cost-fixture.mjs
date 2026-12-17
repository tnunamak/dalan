// A bridge database the size of the live one, for timing and planning the owner status read. The shape (row counts per table,
// outcome mix, text sizes) was read from the live bridge database on 2026-12-15 (read-only); the content is synthetic. Rows
// are written with plain INSERTs in one transaction after a Store has created the schema, so generation takes seconds.
import { Store } from '../../src/store.mjs';

// Live shape, 2026-12-15: 67,412 finished and 9,057 cancelled jobs; 11,514 blocked reports; ~1 progress note, ~2.5
// notifications, ~1 decision and ~6 lifecycle events per job; job payloads average 8.5 KB, results 2.1 KB. One active
// subscription for the busiest worker holds ~101k delivered wake notices (59% submit, 41% rewake, ~480 bytes of body); 2,435 pickup
// deadlines (12 open), 3,515 start deadlines (11 open) and 436 pickup notice episodes are the rows the periodic scans touch.
export const LIVE_SHAPE = Object.freeze({
  finished: 65000, cancelled: 9000, queued: 56, claimed: 9, blockedShare: 0.17, blockedNoteShare: 0.015,
  notificationsPerJob: 2.5, lifecyclePerJob: 6, payloadBytes: 8500, resultBytes: 2100, summaryBytes: 270, noteBytes: 180,
  wakes: 100000, submitShare: 0.59, wakeBodyBytes: 480, pickupDeadlines: 2435, pickupOpen: 12, startDeadlines: 3515, startOpen: 11,
  pickupEpisodes: 436,
});

const filler = n => 'x'.repeat(Math.max(0, n));

/** Create the schema with a Store at `file`, then fill it to the live shape. Returns row counts. */
export function buildStatusCostFixture(file, { shape = LIVE_SHAPE, now = Date.now() } = {}) {
  const store = new Store(file), db = store.db;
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
    // R-20: one job cancelled while held with worker push, and one unverified check job, so the status
    // guard tests run the cancelled-held branch of the lane-charges read and its per-id held-lane read.
    const heldId = 'req_fixture_cancelled_held_push', heldClaim = 'claim_fixture_cancelled_held_push';
    ins.assignment.run(heldId, payload(heldId), 'sha256:held', 'thread', 'env', 'cancelled',
      iso(now - 7200000), iso(now - 3600000), 'dot', 'none', 'unnamed-legacy');
    ins.claim.run(heldId, 'dot', heldClaim, iso(now - 7200000), 'owner', 'dot', 'dot', 'worker', 'active');
    db.prepare(`INSERT INTO stop_unproved_holds(request_id,claim_id,epoch,worker,subject,reason,fence_refused,held_at)
      VALUES(?,?,1,'dot','owner','lease_expired','worker_push_outside_effect',?)`).run(heldId, heldClaim, iso(now - 3600000));
    db.prepare(`INSERT INTO worker_push_jobs(request_id,asked_by,asked_at,guided_at,guided_worker,guided_branch)
      VALUES(?,'owner',?,?, 'dot','dalan/fixture')`).run(heldId, iso(now - 7200000), iso(now - 7200000));
    const checkId = 'req_fixture_unverified_check', checkClaim = 'claim_fixture_unverified_check';
    ins.assignment.run(checkId, payload(checkId), 'sha256:check', 'thread', 'env', 'claimed',
      iso(now - 7200000), null, 'dot', 'none', 'unnamed-legacy');
    ins.claim.run(checkId, 'dot', checkClaim, iso(now - 7200000), 'owner', 'dot', 'dot', 'worker', 'active');
    db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at)
      VALUES('check_fixture_unverified',?,?,'tests','','completed',?)`).run(checkId, checkClaim, iso(now - 3600000));
    counts.assignments += 2; counts.claims += 2;
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
  // The alert scan reads notes and reports past its cursors; a running bridge keeps them at the newest row.
  db.prepare("UPDATE alert_cursors SET value=(SELECT coalesce(max(id),0) FROM progress) WHERE name='denial_progress'").run();
  db.prepare("UPDATE alert_cursors SET value=(SELECT coalesce(max(rowid),0) FROM reports) WHERE name='denial_report'").run();
  Object.assign(counts, addWakeRows(store, db, shape, now, iso, total));
  db.close();
  return counts;
}

// The rows a live bridge holds for its one subscription and the periodic deadline scans: the active subscription of the busiest worker,
// the delivered wake notices on it, and the pickup and start deadline rows (a few open, the rest closed).
function addWakeRows(store, db, shape, now, iso, total) {
  const counts = { subscriptions: 0, wakes: 0, pickup_deadlines: 0, start_deadlines: 0, pickup_notice_episodes: 0 };
  if (!shape.wakes) return counts;
  const day = 24 * 3600 * 1000, span = 30 * day, jobs = shape.finished + shape.cancelled;
  const id = 'sub_fixture_dot';
  db.prepare(`INSERT INTO subscriptions(id,principal,url,args,secret,expires_at,verified_at,state,last_event_2xx_at,auth_failures,rotation_blocked,worker,connection)
    VALUES(?,?,?,'{}',?,?,?,'active',?,0,0,'dot',NULL)`).run(id, 'fixture-dot', 'http://127.0.0.1:9/mcp', store.sealSubscription(id, 'secret', 'fixture-secret'),
    iso(now + 6 * day), iso(now - day), iso(now - 60000));
  counts.subscriptions = 1;
  const wake = db.prepare(`INSERT INTO notifications(id,kind,request_id,subscription_id,body,state,attempts,next_at,last_error,created_at,attempt_started_at,attempt_id,wake_kind)
    VALUES(?,'event',?,?,?,'delivered',1,0,'',?,?,?,?)`);
  const body = 'x'.repeat(shape.wakeBodyBytes);
  db.exec('BEGIN');
  for (let k = 0; k < shape.wakes; k++) {
    const at = iso(now - span + Math.floor((k / shape.wakes) * span));
    wake.run(`evt_fixture_wake_${k}`, `req_fixture_${String(k % jobs).padStart(6, '0')}`, id, body, at, at, `attempt_fixture_${k}`, k < shape.wakes * shape.submitShare ? 'submit' : 'rewake');
    counts.wakes++;
  }
  const pickup = db.prepare(`INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,paused_ms,lapsed_at,closed_at,closed_reason,last_stage)
    VALUES(?,?,?,'known',?,1200000,0,?,?,?,'polled')`);
  const start = db.prepare("INSERT INTO start_deadlines(claim_id,request_id,worker,opened_at,bound_ms,observable,started_at,closed_at,policy) VALUES(?,?,?,?,1200000,1,?,?,'legacy_start_bound')");
  const episode = db.prepare(`INSERT INTO pickup_notice_episodes(pickup_id,request_id,audience,family,stage,episode,reason,opened_at,last_seen_at,closed_at,closed_reason)
    VALUES(?,?,'owner','pickup','180s',1,'fixture',?,?,?,'closed')`);
  for (let k = 0; k < shape.pickupDeadlines; k++) {
    const open = k >= shape.pickupDeadlines - shape.pickupOpen, at = iso(now - span + Math.floor((k / shape.pickupDeadlines) * span));
    pickup.run(`req_fixture_${String(total - 1 - (k % 500)).padStart(6, '0')}`, k % 3 ? 'dot' : 'muse', `poll:fixture:${k}`, at,
      open && k % 3 === 0 ? at : null, open ? null : at, open ? null : 'claimed');
    counts.pickup_deadlines++;
  }
  for (let k = 0; k < shape.startDeadlines; k++) {
    const open = k >= shape.startDeadlines - shape.startOpen, at = iso(now - span + Math.floor((k / shape.startDeadlines) * span));
    start.run(`claim_fixture_start_${k}`, `req_fixture_${String(k % jobs).padStart(6, '0')}`, k % 3 ? 'dot' : 'muse', at, at, open ? null : at);
    counts.start_deadlines++;
  }
  for (let k = 1; k <= shape.pickupEpisodes; k++) {
    const at = iso(now - span + Math.floor((k / shape.pickupEpisodes) * span));
    episode.run(k, `req_fixture_${String(k).padStart(6, '0')}`, at, at, at);
    counts.pickup_notice_episodes++;
  }
  db.exec('COMMIT');
  return counts;
}
