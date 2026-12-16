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
  const early = [];
  await checkAlerts(before, () => {}, publisher(early));
  assert.equal(early.length, 0, 'no signal before the cutover');
  before.db.close();

  const after = open(W1_LEGACY_ADMISSION_CUTOVER_RELEASE);
  assert.deepEqual(after.status().stranded_legacy, { count: 1, request_ids: ['legacy_job'] });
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
