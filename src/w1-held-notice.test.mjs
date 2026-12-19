// W1-20 owner notice (v3 W1.2): a job held because its stop is unproved keeps a lane charged; the owner is told once per hold episode.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { checkAlerts } from './alerts.mjs';
import { Store } from './store.mjs';
import { ownerIssuerFingerprint } from './w1-retirement.mjs';
import { LEGACY_PROFILE, parseWorkers } from './workers.mjs';
import { scratchDir } from './test-support/scratch.mjs';

const home = scratchDir('dalan-held-notice-');
// No owner channel file: the test injects its own publisher, which confirms delivery (returns true).
process.env.DALAN_ALERTS_FILE = join(home, 'no-config');
const MIN = 60000, HOUR = 3600000;
const limits = { intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: HOUR, laneCapacity: 2, rewakeMs: 90000, rewakeWindowMs: 2 * HOUR,
  breakSilenceMs: 20 * MIN, breakProbeMs: 30 * MIN, maxClaimsPerHour: 30, maxToolCallsPerHour: 330, maxResponseBytesPerHour: 2500000 };
let n = 0;
function fixture() {
  const clock = { now: Date.parse('2026-12-15T00:00:00.000Z') };
  const workers = { ...LEGACY_PROFILE, workers: new Map([['dot', { ...LEGACY_PROFILE.workers.get('dot'), unmediatedEffects: false }]]) };
  const s = new Store(join(home, `s${n++}.db`), { now: () => clock.now, capacity: 2, limits, workers, ownerIssuer: ownerIssuerFingerprint('fixture-operator-key') });
  s.startedMs = clock.now - HOUR;
  return { s, clock };
}
const submit = (s, id) => s.submit({ schema_version: 1, request_id: id, brief: `private brief for ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
const claim = (s, id, acq) => s.claim(id, 'dot', 'local-principal', 2, null, 'dot', acq);
function grantTool(s, name) {
  s.db.prepare("INSERT INTO registered_tools(name,description,input_schema,class,handler,schema_hash,enabled,created_at) VALUES(?,?,?,'write',?,?,1,?)")
    .run(name, 'fixture tool', '{}', JSON.stringify({ kind: 'command' }), '0'.repeat(64), s.stamp());
  s.db.prepare('INSERT INTO tool_grants(tool,worker,granted_at,expires_at,scope) VALUES(?,?,?,NULL,NULL)').run(name, 'dot', s.stamp());
}
// Like the owner-attention ledger: a key already delivered is replayed as delivered and sends nothing (src/owner-attention.mjs).
const delivered = new WeakMap();
const publisher = sent => ({ alert: (title, message, key) => {
  if (!message.startsWith('held_stop_unproved:')) return true;
  const keys = delivered.get(sent) ?? new Set(); delivered.set(sent, keys);
  if (keys.has(key)) return true;
  keys.add(key); sent.push({ title, message, key }); return true;
} });

test('a held job gets exactly one owner notice naming the job, the reason and the retire action; a fenced release gets none', async () => {
  const { s, clock } = fixture();
  submit(s, 'held_job');
  grantTool(s, 'fixture_publish');
  const granted = claim(s, 'held_job', 'acq-h');
  assert.equal(s.markWorkerExposure('dot', 'call_tool_write'), 1);
  s.db.prepare('DELETE FROM tool_grants WHERE tool=?').run('fixture_publish');
  // The control claim is made by a second store state: nothing is disclosed to it.
  const control = fixture();
  submit(control.s, 'plain_job');
  claim(control.s, 'plain_job', 'acq-p');
  clock.now += HOUR + MIN; control.clock.now += HOUR + MIN;
  assert.deepEqual(s.sweepStaleLeases().held, ['held_job']);
  assert.deepEqual([...control.s.sweepStaleLeases()], ['plain_job']);
  const open = s.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=?').get('held_job');
  assert.equal(open.resolved_at, null, 'still held');
  assert.equal(open.claim_id, granted.claim_id);

  const sent = [];
  await checkAlerts(s, () => {}, publisher(sent));
  assert.equal(sent.length, 1, 'exactly one notice');
  const { message, key } = sent[0];
  const review = s.db.prepare("SELECT review_id FROM w1_debt_reviews WHERE request_id='held_job' AND state='open'").get();
  assert.ok(review, 'the hold has its debt review');
  for (const part of ['held_job', 'dot', 'epoch 1', 'exposed_unproven', 'dalan retire decide', review.review_id, 'host shows the run stopped'])
    assert.ok(message.includes(part), part);
  assert.ok(!message.includes('private brief'), 'no job content');
  assert.equal(key, `alert:held_stop_unproved:held_job:${granted.claim_id}:1:${open.held_at}`);
  assert.ok(s.db.prepare('SELECT alerted_at FROM stop_unproved_holds WHERE request_id=?').get('held_job').alerted_at);

  await checkAlerts(s, () => {}, publisher(sent));
  assert.equal(sent.length, 1, 'a second check sends none');

  const controlSent = [];
  await checkAlerts(control.s, () => {}, publisher(controlSent));
  assert.equal(controlSent.length, 0, 'a fenced release is not a hold and gets no notice');
});

test('a notice the owner channel declines is retried; a reopened hold is a new episode with a new notice', async () => {
  const { s, clock } = fixture();
  submit(s, 'retry_job');
  grantTool(s, 'fixture_publish');
  claim(s, 'retry_job', 'acq-r');
  s.markWorkerExposure('dot', 'call_tool_write');
  s.db.prepare('DELETE FROM tool_grants WHERE tool=?').run('fixture_publish');
  clock.now += HOUR + MIN;
  assert.deepEqual(s.sweepStaleLeases().held, ['retry_job']);
  const declined = [];
  const decline = { alert: (_t, message) => { if (message.startsWith('held_stop_unproved:')) declined.push(1); return false; } };
  await checkAlerts(s, () => {}, decline);
  await checkAlerts(s, () => {}, decline);
  assert.equal(declined.length, 1, 'a declined notice is not marked, and waits before it is tried again');
  clock.now += 10 * MIN;
  await checkAlerts(s, () => {}, decline);
  assert.equal(declined.length, 2, 'it is tried again after the retry wait');
  const sent = [];
  clock.now += 10 * MIN;
  await checkAlerts(s, () => {}, publisher(sent));
  assert.equal(sent.length, 1);
  // The run comes back (holder_returned) and expires again: same row reopened, mark cleared.
  const h = s.db.prepare('SELECT * FROM stop_unproved_holds WHERE request_id=?').get('retry_job');
  s.transaction(() => s.resolveStopUnprovedInTransaction('retry_job', h.claim_id, 'holder_returned', 'worker'));
  clock.now += 1;
  s.transaction(() => s.holdStopUnprovedInTransaction(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('retry_job'), 'lease_expired'));
  assert.equal(s.db.prepare('SELECT alerted_at FROM stop_unproved_holds WHERE request_id=?').get('retry_job').alerted_at, null);
  await checkAlerts(s, () => {}, publisher(sent));
  assert.equal(sent.length, 2, 'the new episode is notified even through a channel that replays delivered keys');
  // A resolved hold is not notified.
  s.transaction(() => s.resolveStopUnprovedInTransaction('retry_job', h.claim_id, 'stop_proved', 'observer:fixture'));
  s.db.prepare('UPDATE stop_unproved_holds SET alerted_at=NULL WHERE request_id=?').run('retry_job');
  await checkAlerts(s, () => {}, publisher(sent));
  assert.equal(sent.length, 2);
});

test('a parked question is not paged as a held run, and a cancel reason shows only its code', async () => {
  const { s, clock } = fixture();
  for (const id of ['parked_job', 'cancel_job']) submit(s, id);
  const parked = claim(s, 'parked_job', 'acq-q');
  const cancelled = claim(s, 'cancel_job', 'acq-c');
  s.transaction(() => s.holdStopUnprovedInTransaction(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('parked_job'), 'question_parked'));
  s.transaction(() => s.holdStopUnprovedInTransaction(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('cancel_job'), 'cancelled: the requester typed private words here'));
  assert.ok(parked.claim_id && cancelled.claim_id);
  clock.now += 1;
  const sent = [];
  await checkAlerts(s, () => {}, publisher(sent));
  assert.deepEqual(sent.map(n => n.message.split(' ')[2]), ['cancel_job'], 'only the cancelled run is paged');
  assert.ok(sent[0].message.includes(': cancelled'), sent[0].message);
  assert.ok(!sent[0].message.includes('private words'), 'the requester text stays out of the page');
});

test("an expiry hold's page keeps the bridge's own evidence (tool calls, last tool)", async () => {
  const { s, clock } = fixture();
  submit(s, 'expiry_job');
  claim(s, 'expiry_job', 'acq-e');
  s.transaction(() => s.holdStopUnprovedInTransaction(s.db.prepare('SELECT * FROM claims WHERE request_id=?').get('expiry_job'), 'lease_expired: 3 calls, last fixture_tool'));
  clock.now += 1;
  const sent = [];
  await checkAlerts(s, () => {}, publisher(sent));
  assert.equal(sent.length, 1);
  assert.ok(sent[0].message.includes('lease_expired: 3 calls, last fixture_tool'), sent[0].message);
});

// v3 Amendment 12 items 3 and 3a with Amendment 6: outside effects, the held lane, and the owner alert.
// The worker declares no unmediated effects, so the fence alone WOULD free its lane; only the push mark can hold it.
function pushFixture({push=true,repos=['owner/example']}={}) {
  const clock = { now: Date.parse('2026-12-15T00:00:00.000Z') };
  const workers = parseWorkers({ workers: { 'dot': { repos, worker_push: push, unmediated_effects: false } } }, { builtin: true });
  const s = new Store(join(home, `p${n++}.db`), { now: () => clock.now, capacity: 4, limits, workers, ownerIssuer: ownerIssuerFingerprint('fixture-operator-key') });
  s.startedMs = clock.now - HOUR;
  return { s, clock };
}
const implementation = (s, id, { ask = null, repo = 'owner/example' } = {}) => {
  s.submit({ schema_version: 1, request_id: id, brief: `change ${id}`, inputs: [{ github_repo: repo, base_sha: 'a'.repeat(40) }], expected_output: 'patch', execution_scope: 'implementation' },
    { mode: 'none' }, null, 'owner', false, undefined, 'normal', {}, undefined, null, 'dot');
  if (ask) s.recordWorkerPushAsk(id, ask);
};
const claimFor = (s, id) => s.claim(id, 'dot', 'local-principal', 4, null, 'dot', `acq-${id}`);
const fenceBasis = (s, id) => s.db.prepare('SELECT resolution FROM stop_unproved_holds WHERE request_id=? ORDER BY epoch DESC LIMIT 1').get(id)?.resolution ?? null;
const pushPublisher = sent => ({ alert: (title, message, key) => { if (message.startsWith('worker_push_held_lane:')) sent.push({ title, message, key }); return true; } });

test('A12-4 only a job that asked AND was given push guidance has outside effects; the fence never frees its lane', () => {
  const { s, clock } = pushFixture();
  implementation(s, 'a12_pushed_job', { ask: 'owner' });           // asked, allowed, guidance given
  implementation(s, 'a12_no_ask_job');                              // setting on, did not ask
  implementation(s, 'a12_denied_job', { ask: 'owner', repo: 'owner/other' }); // asked, but the repository is off the allowlist
  // Claim in submission order: with W1 live an exact-ID call cannot bypass the chosen
  // order (docs/design/target-architecture-v3.md:210), so the head job goes first.
  const pushedClaim = claimFor(s, 'a12_pushed_job');
  const noAskClaim = claimFor(s, 'a12_no_ask_job');
  const deniedClaim = claimFor(s, 'a12_denied_job');
  assert.ok(noAskClaim.claim_id && deniedClaim.claim_id && pushedClaim.claim_id);
  assert.equal(s.workerPushGuided('a12_pushed_job'), true);
  assert.equal(s.workerPushGuided('a12_no_ask_job'), false, 'a worker with the setting on that was not asked has no mark');
  assert.equal(s.workerPushGuided('a12_denied_job'), false, 'a job that asked but was denied the guidance has no mark');
  clock.now += HOUR + MIN;
  const swept = s.sweepStaleLeases();
  assert.deepEqual(swept.held, ['a12_pushed_job'], 'only the job whose guidance let the worker push is held');
  assert.deepEqual([...swept].sort(), ['a12_denied_job', 'a12_no_ask_job']);
  assert.equal(fenceBasis(s, 'a12_no_ask_job'), 'epoch_fenced_no_outside_effect');
  assert.equal(fenceBasis(s, 'a12_denied_job'), 'epoch_fenced_no_outside_effect');
  const hold = s.stopUnprovedHold('a12_pushed_job', pushedClaim.claim_id);
  assert.equal(hold.fence_refused, 'worker_push_outside_effect');
  assert.equal(s.db.prepare("SELECT status FROM assignments WHERE request_id='a12_pushed_job'").get().status, 'claimed', 'no other run gets the job');
  assert.equal(s.freeLanes('local-principal', 'dot', 4, 4), 3, 'its lane stays charged; the two released lanes are free');
});

test('A12-4 a held push lane raises one owner alert only once it is held past the cooling floor, and status shows it', async () => {
  const { s, clock } = pushFixture();
  implementation(s, 'a12_alert_job', { ask: 'owner' });
  claimFor(s, 'a12_alert_job');
  clock.now += HOUR + MIN;
  assert.deepEqual(s.sweepStaleLeases().held, ['a12_alert_job']);
  const sent = [];
  await checkAlerts(s, () => {}, pushPublisher(sent));
  assert.equal(sent.length, 0, 'no held-lane alert before the cooling floor');
  assert.equal(s.leaseRecoveryStatus().by_worker['dot'].held_worker_push_lanes[0].alert, null);
  clock.now += 29 * MIN;
  await checkAlerts(s, () => {}, pushPublisher(sent));
  assert.equal(sent.length, 0, 'still inside the 30-minute floor');
  clock.now += 2 * MIN;
  await checkAlerts(s, () => {}, pushPublisher(sent));
  assert.equal(sent.length, 1, 'one alert once held past the cooling floor');
  for (const part of ['a12_alert_job', 'dot', '30-minute cooling floor', 'off by default', 'decision cutoff', 'risk allowance'])
    assert.ok(sent[0].message.includes(part), part);
  assert.ok(!sent[0].message.includes('change a12_alert_job'), 'no job content');
  assert.equal(s.leaseRecoveryStatus().by_worker['dot'].held_worker_push_lanes[0].alert, 'worker_push_held_lane_past_cooling');
  await checkAlerts(s, () => {}, pushPublisher(sent));
  assert.equal(sent.length, 1, 'once per hold episode');
  // A declined alert is retried on the next pass.
  const next = pushFixture();
  implementation(next.s, 'a12_retry_job', { ask: 'owner' });
  claimFor(next.s, 'a12_retry_job');
  next.clock.now += HOUR + MIN;
  next.s.sweepStaleLeases();
  next.clock.now += 31 * MIN;
  const declined = [];
  await checkAlerts(next.s, () => {}, { alert: (_t, message) => { if (message.startsWith('worker_push_held_lane:')) declined.push(1); return false; } });
  await checkAlerts(next.s, () => {}, { alert: (_t, message) => { if (message.startsWith('worker_push_held_lane:')) declined.push(1); return false; } });
  assert.equal(declined.length, 2, 'an undelivered alert is not marked');
  assert.equal(next.s.db.prepare('SELECT alerted_at FROM worker_push_jobs WHERE request_id=?').get('a12_retry_job').alerted_at, null);
});

test('A12-4 a held push lane cancelled while held stays listed in status while its hold is open', () => {
  const { s, clock } = pushFixture();
  implementation(s, 'a12_cancel_held_job', { ask: 'owner' });
  const claim = claimFor(s, 'a12_cancel_held_job');
  clock.now += HOUR + MIN;
  assert.deepEqual(s.sweepStaleLeases().held, ['a12_cancel_held_job']);
  s.cancel('a12_cancel_held_job', 'owner cancel');
  assert.equal(s.db.prepare("SELECT status FROM assignments WHERE request_id='a12_cancel_held_job'").get().status, 'cancelled');
  assert.ok(s.stopUnprovedHold('a12_cancel_held_job', claim.claim_id), 'the hold is still open, so the lane stays charged');
  const lanes = s.leaseRecoveryStatus().by_worker['dot'];
  assert.equal(lanes.held_stop_unproved, 1);
  assert.deepEqual(lanes.held_worker_push_lanes.map(l => l.request_id), ['a12_cancel_held_job'], 'status lists every open held push lane, cancelled or not');
  clock.now += 31 * MIN;
  assert.equal(s.leaseRecoveryStatus().by_worker['dot'].held_worker_push_lanes[0].alert, 'worker_push_held_lane_past_cooling');
  // The W4 deadline ending a held job as execution_unknown lists the same way.
  implementation(s, 'a12_unknown_held_job', { ask: 'owner' });
  claimFor(s, 'a12_unknown_held_job');
  clock.now += HOUR + MIN;
  assert.deepEqual(s.sweepStaleLeases().held, ['a12_unknown_held_job']);
  const deadline = s.heldJobDeadline({ request_id: 'a12_unknown_held_job', due_ms: clock.now });
  assert.ok(deadline, 'the held job has a deadline settlement');
  s.transaction(() => deadline.end()); // the W4 settlement ends a held job inside its transaction
  const unknown = s.db.prepare("SELECT status,cancelled_reason FROM assignments WHERE request_id='a12_unknown_held_job'").get();
  assert.deepEqual({ ...unknown }, { status: 'cancelled', cancelled_reason: 'execution_unknown' });
  assert.deepEqual(s.leaseRecoveryStatus().by_worker['dot'].held_worker_push_lanes.map(l => l.request_id),
    ['a12_cancel_held_job', 'a12_unknown_held_job'], 'owner-cancelled and execution_unknown held lanes each listed once');
});

test('R-20 one status call runs the lane-charges read once per worker and skips check-job ids', () => {
  const { s, clock } = pushFixture();
  implementation(s, 'r20_cancel_held_job', { ask: 'owner' });
  claimFor(s, 'r20_cancel_held_job');
  implementation(s, 'r20_check_job');
  const checkClaim = claimFor(s, 'r20_check_job');
  clock.now += HOUR + MIN;
  assert.deepEqual(s.sweepStaleLeases().held, ['r20_cancel_held_job']);
  s.cancel('r20_cancel_held_job', 'owner cancel');
  s.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at)
    VALUES('r20_check','r20_check_job',?,'tests','','completed',?)`).run(checkClaim.claim_id, s.stamp());
  s.signalPollSubject = () => 'local-principal';
  const charges = new Map(), perId = [];
  const origCharges = s.chargesWithoutStopProof.bind(s);
  s.chargesWithoutStopProof = worker => { charges.set(worker, (charges.get(worker) ?? 0) + 1); return origCharges(worker); };
  const origHeld = s.heldWorkerPushLanes.bind(s);
  s.heldWorkerPushLanes = opts => { if (opts?.requestId) perId.push(opts.requestId); return origHeld(opts); };
  // R-20 P1: with W1 live, freeLanes also consults poolRoom, which must reuse the same stops snapshot
  // instead of re-reading chargesWithoutStopProof. Restore the ambient env after.
  const beforeW1Live = process.env.DALAN_W1_LIVE;
  process.env.DALAN_W1_LIVE = '1';
  let status;
  try { status = s.status(); } finally {
    if (beforeW1Live === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = beforeW1Live;
  }
  for (const [worker, n] of charges) assert.equal(n, 1, `chargesWithoutStopProof ran ${n} times for ${worker} in one status call`);
  assert.ok(charges.size > 0, 'the charges read ran');
  assert.deepEqual(perId, ['r20_cancel_held_job'], 'per-id held-lane read only for the cancelled-with-open-hold branch');
  assert.deepEqual(status.lease_recovery.by_worker['dot'].held_worker_push_lanes.map(l => l.request_id),
    ['r20_cancel_held_job'], 'cancelled held lane listed exactly once');
});
