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

test('R-20 one status call runs the lane-charges read once per worker', () => {
  const { s } = fixture();
  submit(s, 'r20_check_job');
  const checkClaim = claim(s, 'r20_check_job', 'acq-r20');
  s.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at)
    VALUES('r20_check','r20_check_job',?,'tests','','completed',?)`).run(checkClaim.claim_id, s.stamp());
  s.signalPollSubject = () => 'local-principal';
  const charges = new Map();
  const origCharges = s.chargesWithoutStopProof.bind(s);
  s.chargesWithoutStopProof = worker => { charges.set(worker, (charges.get(worker) ?? 0) + 1); return origCharges(worker); };
  // R-20 P1: with W1 live, freeLanes also consults poolRoom, which must reuse the same stops snapshot
  // instead of re-reading chargesWithoutStopProof. Restore the ambient env after.
  const beforeW1Live = process.env.DALAN_W1_LIVE;
  process.env.DALAN_W1_LIVE = '1';
  try { s.status(); } finally {
    if (beforeW1Live === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = beforeW1Live;
  }
  for (const [worker, n] of charges) assert.equal(n, 1, `chargesWithoutStopProof ran ${n} times for ${worker} in one status call`);
  assert.ok(charges.size > 0, 'the charges read ran');
});
