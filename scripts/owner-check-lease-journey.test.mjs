import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { migrateClaimCommands, createClaimCommands } from '../src/claim-command-ledger.mjs';
import { describePullOffer } from '../src/pull-pacing.mjs';

// A live check stays bound to its original claim across the lease boundary
// when the worker sends real progress through the strict claim commands.
// No detached timer renews anything: an abandoned control with the same
// lease still expires, and its replacement rejects stale progress.
// Deterministic clock only; leases are 100 ms of fake time.
const LEASE = 100;
const base = Date.UTC(2026, 0, 1);

test('live check renews its exact claim through strict progress; abandoned control expires', () => {
  process.env.DALAN_RESUME_IDLE_MS = '0';
  let now = base;
  const store = new Store(':memory:', { now: () => now, capacity: 6 });
  const payload = id => ({
    schema_version: 1, request_id: id, brief: `check lease journey ${id}`,
    inputs: [], expected_output: 'one result', execution_scope: 'implementation',
  });
  const claimRow = id => store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
  const status = id => store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status;
  const checkRow = id => store.db.prepare('SELECT * FROM check_jobs WHERE id=?').get(`check_${id}`);
  const startCheck = (id, claim) => store.db.prepare(
    'INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at) VALUES(?,?,?,?,?,?,?)')
    .run(`check_${id}`, id, claim.claim_id, 'default', 'd'.repeat(64), 'running', new Date(now).toISOString());
  const stopCheck = id => store.db.prepare(
    "UPDATE check_jobs SET status='completed',stop_verified=1,finished_at=? WHERE id=?")
    .run(new Date(now).toISOString(), `check_${id}`);

  store.transaction(() => migrateClaimCommands(store.db));
  const api = createClaimCommands({
    db: store.db, clock: () => now, maxLeaseMs: LEASE,
    authorize: c => {
      const row = claimRow(c.job);
      if (!row) return null;
      return {
        job: row.request_id, subject: row.subject, worker: row.worker,
        claim: row.claim_id, epoch: row.epoch,
        active: row.state === 'active' && status(c.job) === 'claimed',
        leaseUntil: Date.parse(store.leaseExpiresAt(row)),
      };
    },
  });
  const strictProgress = (id, claim, key, expectedRevision, note) => store.transaction(() => api.execute(
    {
      job: id, subject: 'fixture-subject', worker: 'dot', claim: claim.claim_id,
      epoch: claim.epoch, operation: 'progress', key, expectedRevision, args: { note },
    },
    ({ command }) => store.progressInTransaction(
      command.job, command.claim, command.args.note, command.subject, false, command.worker)));

  try {
    // Live check: claimed at base, lease ends base+100, check running on
    // that exact claim.
    const live = 'check_lease_live';
    store.submit(payload(live), { mode: 'none' }, null, 'fixture-owner',
      false, null, 'normal', null, payload(live), null, 'dot', 'host');
    const liveClaim = store.claim(live, 'fixture', 'fixture-subject', 6, null, 'dot', 'live-acquisition', LEASE);
    startCheck(live, liveClaim);
    store.transaction(() => api.initialize(live, 2));
    assert.equal(Date.parse(store.leaseExpiresAt(claimRow(live))), base + LEASE);

    // Abandoned control: same lease, a running check, but no progress.
    const abandoned = 'check_lease_abandoned';
    store.submit(payload(abandoned), { mode: 'none' }, null, 'fixture-owner',
      false, null, 'normal', null, payload(abandoned), null, 'dot', 'host');
    const abandonedClaim = store.claim(abandoned, 'fixture', 'fixture-subject', 6, null, 'dot', 'abandoned-acquisition', LEASE);
    startCheck(abandoned, abandonedClaim);
    store.transaction(() => api.initialize(abandoned, 2));

    // One queued job so ready count and declared free slots are observable.
    const ready = 'check_lease_ready';
    store.submit(payload(ready), { mode: 'none' }, null, 'fixture-owner',
      false, null, 'normal', null, payload(ready), null, 'dot', 'host');

    // Real progress at base+80 renews only the live claim, to base+180.
    now = base + 80;
    const progressed = strictProgress(live, liveClaim, 'live-progress-1', 2, 'check still running');
    assert.equal(progressed.revision, 3);
    assert.equal(Date.parse(store.leaseExpiresAt(claimRow(live))), base + 180);
    assert.equal(claimRow(live).claim_id, liveClaim.claim_id);
    assert.equal(claimRow(live).epoch, liveClaim.epoch);
    assert.equal(checkRow(live).status, 'running');
    assert.equal(checkRow(live).claim_id, liveClaim.claim_id);
    // Exact strict retry replays the receipt and renews nothing further.
    const replay = strictProgress(live, liveClaim, 'live-progress-1', 2, 'check still running');
    assert.deepEqual(replay, progressed);
    assert.equal(Date.parse(store.leaseExpiresAt(claimRow(live))), base + 180);
    assert.equal(store.db.prepare('SELECT count(*) n FROM progress WHERE request_id=?').get(live).n, 1);

    // Past the original boundary (base+100): the sweep abandons only the
    // control. The live check's claim survives on its original epoch.
    now = base + 120;
    assert.deepEqual(store.sweepStaleLeases(), [abandoned]);
    assert.equal(status(live), 'claimed');
    assert.equal(claimRow(live).claim_id, liveClaim.claim_id);
    assert.equal(claimRow(live).state, 'active');
    assert.equal(status(abandoned), 'queued');

    // Ready count and declared free slots are unchanged by the renewal:
    // one ready job, and a worker declaring 2 free slots is offered the
    // ready job, limited by ready_jobs, not by the held check claim.
    assert.equal(store.listPending('dot', { batch: true, signalCount: true }), 2,
      'abandoned control requeued beside the ready job');
    const free = store.freeLanes('fixture-subject', 'dot', 6, 6);
    const offer = describePullOffer({ declared: 2, advised: 1, free, available: free, ready: 2 });
    assert.equal(offer.evidence.declared_worker_free_slots, 2);
    assert.equal(offer.evidence.ready_jobs, 2);
    assert.equal(offer.next, 2);

    // The abandoned check verifiably stops, a replacement claims a new
    // epoch, and stale progress from the old claim is rejected by both
    // the strict commands and the ordinary progress route, writing nothing.
    stopCheck(abandoned);
    const replacement = store.claim(abandoned, 'replacement', 'fixture-subject', 6, null, 'dot', 'replacement-acquisition', LEASE);
    assert.notEqual(replacement.claim_id, abandonedClaim.claim_id);
    assert.equal(replacement.epoch, abandonedClaim.epoch + 1);
    const progressBefore = store.db.prepare('SELECT count(*) n FROM progress WHERE request_id=?').get(abandoned).n;
    assert.throws(
      () => strictProgress(abandoned, abandonedClaim, 'stale-progress', 2, 'stale check progress'),
      /stale_authority|claim_superseded|invalid claim/);
    assert.throws(
      () => store.progress(abandoned, abandonedClaim.claim_id, 'stale check progress', 'fixture-subject', false, 'dot'),
      /claim_superseded|invalid claim/);
    assert.equal(store.db.prepare('SELECT count(*) n FROM progress WHERE request_id=?').get(abandoned).n,
      progressBefore, 'stale progress was recorded');
    assert.equal(claimRow(abandoned).claim_id, replacement.claim_id);

    // The live check can still renew again before its renewed boundary,
    // then finish on the same claim it started under.
    now = base + 170;
    const again = strictProgress(live, liveClaim, 'live-progress-2', 3, 'check still running');
    assert.equal(again.revision, 4);
    assert.equal(Date.parse(store.leaseExpiresAt(claimRow(live))), base + 270);
    stopCheck(live);
    const finished = store.finish(live, liveClaim.claim_id, 'completed',
      'Check journey complete', 'Renewed across the lease boundary.', 'fixture-subject', null, 'dot');
    assert.ok(finished.receipt_id);
    assert.equal(status(live), 'finished');
    assert.equal(checkRow(live).claim_id, liveClaim.claim_id);
  } finally {
    store.db.close();
  }
});
