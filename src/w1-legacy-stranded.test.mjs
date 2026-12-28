// R-13b: after the contract-v1 cutover a queued legacy job can never be granted; the owner gets one typed signal per job and status names it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { join } from 'node:path';
import { checkAlerts } from './alerts.mjs';
import { Store } from './store.mjs';
import { UNNAMED_LEGACY } from './consumer.mjs';
import { W1_LEGACY_ADMISSION_CUTOVER_RELEASE } from './w1-chooser.mjs';
import { LEGACY_PROFILE } from './workers.mjs';
import { scratchDir } from './test-support/scratch.mjs';

const home = scratchDir('dalan-legacy-stranded-');
process.env.DALAN_ALERTS_FILE = join(home, 'no-config');
const MIN = 60000, HOUR = 3600000;
const limits = { intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: HOUR, laneCapacity: 2, rewakeMs: 90000, rewakeWindowMs: 2 * HOUR,
  breakSilenceMs: 20 * MIN, breakProbeMs: 30 * MIN, maxClaimsPerHour: 30, maxToolCallsPerHour: 330, maxResponseBytesPerHour: 2500000 };
const BEFORE = (([a, b, c]) => `${a}.${b}.${c - 1}`)(W1_LEGACY_ADMISSION_CUTOVER_RELEASE.split('.').map(Number));
let n = 0;
function fixture(release) {
  const clock = { now: Date.parse('2026-12-15T00:00:00.000Z') };
  const file = join(home, `s${n++}.db`);
  const open = rel => { const s = new Store(file, { now: () => clock.now, capacity: 2, limits, workers: LEGACY_PROFILE, release: rel }); s.startedMs = clock.now - HOUR; return s; };
  return { clock, open, s: open(release) };
}
const submit = (s, id, consumer) => {
  s.submit({ schema_version: 1, request_id: id, brief: `private brief for ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
  s.db.prepare('UPDATE assignments SET consumer=? WHERE request_id=?').run(consumer, id);
};
const publisher = sent => ({ alert: (title, message, key) => {
  if (!message.startsWith('legacy_stranded:')) return true;
  if (sent.some(x => x.key === key)) return true;
  sent.push({ title, message, key }); return true;
} });

test('a queued legacy job after the cutover gets exactly one owner signal and appears in status; before it, neither', async () => {
  const { open, s: before } = fixture(BEFORE);
  submit(before, 'legacy_job', UNNAMED_LEGACY);
  submit(before, 'named_job', 'owner-digest');
  assert.deepEqual(before.status().stranded_legacy, { count: 0, request_ids: [] });
  assert.equal(before.status().priority_counts.normal.queued, 2);
  const early = [];
  await checkAlerts(before, () => {}, publisher(early));
  assert.equal(early.length, 0, 'no signal before the cutover');
  before.db.close();

  const after = open(W1_LEGACY_ADMISSION_CUTOVER_RELEASE);
  assert.deepEqual(after.status().stranded_legacy, { count: 1, request_ids: ['legacy_job'] });
  assert.equal(after.status().priority_counts.normal.queued, 1, 'a stranded row cannot yield to normal work');
  assert.equal(after.status().counts.find(row => row.status === 'queued').count, 1, 'the count of all jobs follows the same rule');
  assert.equal(after.status().by_worker.dot.counts.find(row => row.status === 'queued').count, 1, 'and so does the count of each worker');
  const sent = [];
  await checkAlerts(after, () => {}, publisher(sent));
  assert.equal(sent.length, 1, 'exactly one signal');
  for (const part of ['legacy_job', 'queued before the cutover', 'no named consumer', 'never be granted', 'Cancel', 'resubmit', 'named consumer'])
    assert.ok(sent[0].message.includes(part), part);
  assert.ok(!sent[0].message.includes('private brief'), 'no job content');
  assert.equal(sent[0].key, 'alert:legacy_stranded:legacy_job');
  await checkAlerts(after, () => {}, publisher(sent));
  assert.equal(sent.length, 1, 'a second check sends none');
});

test('a declined stranded-legacy signal is retried after the wait, not at once', async () => {
  const { clock, open, s: before } = fixture(BEFORE);
  submit(before, 'retry_legacy', UNNAMED_LEGACY);
  before.db.close();
  const s = open(W1_LEGACY_ADMISSION_CUTOVER_RELEASE);
  const declined = [];
  const decline = { alert: (_t, message) => { if (message.startsWith('legacy_stranded:')) declined.push(1); return false; } };
  await checkAlerts(s, () => {}, decline);
  await checkAlerts(s, () => {}, decline);
  assert.equal(declined.length, 1, 'declined is not marked and waits');
  clock.now += 10 * MIN;
  const sent = [];
  await checkAlerts(s, () => {}, publisher(sent));
  assert.equal(sent.length, 1);
});

const insertOrder = (s, id, { consumer, deadline, child = null, state = 'queued', created = '2026-12-15T00:00:00.000Z' }) => {
  s.db.prepare(`INSERT INTO policy_work_orders(work_order_id,request_id,intent_digest,owner_hash,payload,options,routing,approvals,created_at,priority,state,child_request_id)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(`work_${id}`, id, 'd', 'h', JSON.stringify({ request_id: id, brief: 'b' }),
    JSON.stringify(consumer === undefined ? {} : { consumer }),
    JSON.stringify({ version: 1, allowed_workers: ['muse'], deadline_at: deadline }), '{}', created, 'normal', state, child);
};

test('work orders: live unnamed childless orders are stranded; expired, named, childed and cancelled are not', () => {
  const { open, s: before } = fixture(BEFORE);
  const s = before;
  insertOrder(s, 'wo_live', { deadline: '2026-12-16T00:00:00.000Z' });
  insertOrder(s, 'wo_live_legacy', { consumer: UNNAMED_LEGACY, deadline: '2026-12-16T00:00:00.000Z' });
  insertOrder(s, 'wo_expired', { deadline: '2026-12-14T00:00:00.000Z' });
  insertOrder(s, 'wo_named', { consumer: 'owner-digest', deadline: '2026-12-16T00:00:00.000Z' });
  insertOrder(s, 'wo_cancelled', { deadline: '2026-12-16T00:00:00.000Z', state: 'cancelled' });
  submit(s, 'wo_child', 'owner-digest');
  insertOrder(s, 'wo_childed', { deadline: '2026-12-16T00:00:00.000Z', child: 'wo_child' });
  s.db.close();
  const after = open(W1_LEGACY_ADMISSION_CUTOVER_RELEASE);
  assert.deepEqual(after.status().stranded_legacy.request_ids.sort(), ['wo_live', 'wo_live_legacy']);
  assert.equal(after.status().stranded_legacy.count, 2);
});

test('cancelled and claimed assignments are excluded; alerting stops after a cancel and its retry row is deleted', async () => {
  const { open, s: before } = fixture(BEFORE);
  submit(before, 'to_cancel', UNNAMED_LEGACY);
  submit(before, 'claimed_job', UNNAMED_LEGACY);
  submit(before, 'cancelled_job', UNNAMED_LEGACY);
  before.db.prepare("UPDATE assignments SET status='claimed' WHERE request_id='claimed_job'").run();
  before.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at='2026-12-15T00:00:00.000Z' WHERE request_id='cancelled_job'").run();
  before.db.close();
  const s = open(W1_LEGACY_ADMISSION_CUTOVER_RELEASE);
  assert.deepEqual(s.status().stranded_legacy, { count: 1, request_ids: ['to_cancel'] });
  s.db.prepare("INSERT INTO bridge_state(key,value) VALUES('legacy_stranded_alert_retry:to_cancel','0')").run();
  s.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at='2026-12-15T01:00:00.000Z' WHERE request_id='to_cancel'").run();
  const sent = [];
  await checkAlerts(s, () => {}, publisher(sent));
  assert.equal(sent.length, 0, 'no alert after cancel');
  assert.equal(s.db.prepare("SELECT count(*) n FROM bridge_state WHERE key='legacy_stranded_alert_retry:to_cancel'").get().n, 0, 'retry row deleted once job leaves stranded set');
});

test('status caps request_ids at 20 while count stays exact, and the stranded scan itself is capped', () => {
  const { open, s: before } = fixture(BEFORE);
  for (let i = 0; i < 25; i++) submit(before, `legacy_${String(i).padStart(2, '0')}`, UNNAMED_LEGACY);
  before.db.close();
  const s = open(W1_LEGACY_ADMISSION_CUTOVER_RELEASE);
  const st = s.status().stranded_legacy;
  assert.equal(st.count, 25);
  assert.equal(st.request_ids.length, 20);
  assert.equal(s.strandedLegacyJobs(5).length, 5, 'scan honours its cap');
});

test('deferred alerts do not occupy the batch ahead of a due alert', async () => {
  const { clock, open, s: before } = fixture(BEFORE);
  const retry = before.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)');
  for (let i = 0; i < 100; i++) {
    const id = `deferred_${String(i).padStart(3, '0')}`;
    submit(before, id, UNNAMED_LEGACY);
    retry.run(`legacy_stranded_alert_retry:${id}`, String(clock.now + 10 * MIN));
  }
  submit(before, 'later_due', UNNAMED_LEGACY);
  before.db.close();
  const s = open(W1_LEGACY_ADMISSION_CUTOVER_RELEASE);
  const sent = [];
  await checkAlerts(s, () => {}, publisher(sent));
  assert.deepEqual(sent.map(x => x.key), ['alert:legacy_stranded:later_due']);
});

test('expired legacy assignments are absent from stranded status and alert selection', () => {
  const { clock, open, s: before } = fixture(BEFORE);
  submit(before, 'expired', UNNAMED_LEGACY);
  submit(before, 'still_live', UNNAMED_LEGACY);
  const setDeadline = before.db.prepare('UPDATE assignments SET valid_until=? WHERE request_id=?');
  setDeadline.run(new Date(clock.now).toISOString(), 'expired');
  setDeadline.run(new Date(clock.now + MIN).toISOString(), 'still_live');
  before.db.close();
  const s = open(W1_LEGACY_ADMISSION_CUTOVER_RELEASE);
  assert.deepEqual(s.strandedLegacyStatus(), { count: 1, request_ids: ['still_live'] });
  assert.deepEqual(s.strandedLegacyJobs(100,{unalertedOnly:true}).map(r => r.request_id), ['still_live']);
});
