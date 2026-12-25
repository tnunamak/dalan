// W4 authority clock on the real Store: the [L,U] grant gate, cumulative drift against a fixed elapsed anchor,
// suspend and reboot treated as ambiguity, requalification with drain-before-reopen, the protected high-water, the
// incident service (acknowledgement, reminder, backup escalation, missing monitor), the version-skew pause, lazy
// settle on read, and a capacity cut that keeps every existing obligation.
import './w4-darwin-boot-clock.test.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { checkAlerts } from '../src/alerts.mjs';
import { W4_CLOCK_REQUALIFY_MS, W4_INCIDENT_ACK_MS, W4_INCIDENT_ESCALATE_MS, W4_VERSION_SKEW_BURST, sendAfterClockStop } from '../src/w4-clock.mjs';

const SEC = 1000, MIN = 60 * SEC, U = 2000;
const home = mkdtempSync(join(tmpdir(), 'dalan-w4-clock-'));
test.after(() => rmSync(home, { recursive: true, force: true }));
const payload = id => ({ schema_version: 1, request_id: id, brief: `clock test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' });
// The drain watchdog is tested elsewhere; keep it out of the way so each refusal here is the clock's own.
const quiet = { intervalMs: 0, horizonMs: 10 * MIN, maxDrainAgeMs: 1_000_000, maxOldestDueAgeMs: 1_000_000, clockUncertaintyMs: U };
let n = 0;
// c.wall is the host wall clock, c.mono the same-boot monotonic clock; they move together unless a test splits them.
// c.susp, when a test sets it, is the suspend-inclusive elapsed clock (Linux CLOCK_BOOTTIME); without it the Store has none.
function open(settlement = {}, { c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a' }, file = join(home, `c${++n}.db`) } = {}) {
  const store = new Store(file, { elapsedNow: () => c.mono, wallNow: () => c.wall, bootId: c.boot, capacity: 8, settlement: { ...quiet, ...settlement },
    ...('susp' in c ? { suspendNow: c.susp === null ? null : () => c.susp } : {}) });
  return { store, c, file };
}
const advance = (c, ms) => { c.mono += ms; c.wall += ms; if (Number.isFinite(c.susp)) c.susp += ms; };
const atWall = (c, wall) => advance(c, wall - c.wall);
const submit = (s, id) => s.submit(payload(id), { mode: 'none' }, '', 'owner');
const claim = (s, id) => s.claim(id, 'dot', 'local-principal', 8);
const env = (s, id) => s.db.prepare("SELECT * FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id);
const clockRow = s => s.db.prepare('SELECT * FROM settlement_clock WHERE id=1').get();
const status = (s, id) => s.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id).status;
const refusal = fn => { try { fn(); } catch (error) { return error; } return null; };
// Drain rounds every 20 s of steady time until `ms` has passed.
function steady(s, c, ms) { for (let t = 0; t < ms; t += 20 * SEC) { advance(c, 20 * SEC); s.settlement.drain(); } }

test('W4-29 W4-23: U < d grants; L < d <= U is an early refusal that ends nothing; L == d is reached', () => {
  const { store, c } = open();
  assert.equal(store.settlement.drain().status, 'verified');
  // Far from d: a new start is granted.
  submit(store, 'far'); assert.ok(claim(store, 'far').claim_id);
  submit(store, 'near'); submit(store, 'edge');
  const d = env(store, 'near').due_ms;
  // L < d <= U: refused as a gate refusal, the job and its deadline untouched.
  atWall(c, d - 1000);
  assert.equal(store.settlement.drain().ended.length, 0);
  const early = refusal(() => claim(store, 'near'));
  assert.equal(early?.code, 'deadline_unverified');
  assert.equal(early.gate, 'early_refusal');
  assert.match(early.message, /early gate refusal, not expiry/);
  assert.equal(env(store, 'near').state, 'open');
  assert.equal(env(store, 'near').due_ms, d, 'no deadline moved');
  assert.equal(status(store, 'near'), 'queued');
  assert.equal(store.settlement.status().clock.early_refusals, 1);
  // At the old fixed boundary the aged reference still has a fractional lead uncertainty.
  atWall(c, d + U);
  assert.equal(refusal(() => claim(store, 'near'))?.gate, 'early_refusal');
  advance(c, Math.ceil(d - store.settlement.readClock().L));
  assert.equal(Math.floor(store.settlement.readClock().L), d);
  const reached = refusal(() => claim(store, 'near'));
  assert.equal(reached?.code, 'deadline_unverified');
  assert.equal(reached.gate, 'deadline_reached');
  const round = store.settlement.drain();
  assert.deepEqual(round.ended.sort(), ['edge', 'far', 'near']);
  assert.equal(env(store, 'far').outcome, 'execution_unknown');
  assert.equal(env(store, 'edge').outcome, 'capacity_timeout');
  assert.equal(status(store, 'edge'), 'cancelled');
  store.db.close();
});

test('W4-23: an obligation whose deadline the clock cannot place in the future is refused, not inserted', () => {
  const { store } = open({ horizonMs: U });
  store.settlement.drain();
  const refused = refusal(() => submit(store, 'short'));
  assert.equal(refused?.code, 'deadline_unverified');
  assert.equal(store.db.prepare("SELECT 1 FROM assignments WHERE request_id='short'").get(), undefined);
  assert.equal(env(store, 'short'), undefined);
  store.db.close();
});

test('W4-30 W4-31: a suspend (wall jumps, monotonic stops) is ambiguity: no right granted and no job ended early', () => {
  const c={ mono:1_000_000,wall:Date.now(),boot:'boot-a',susp:2_000_000 };
  const { store } = open({ budget: 1 },{c});
  store.settlement.drain();
  submit(store, 's1'); submit(store, 's2'); submit(store, 'spare');
  const hw0 = clockRow(store).high_water_ms;
  // Host suspended for an hour: wall time moves, the monotonic clock does not.
  c.wall += 60 * MIN; c.susp += 60 * MIN;
  const claimRefused = refusal(() => claim(store, 's1'));
  assert.equal(claimRefused?.code, 'clock_unverified');
  assert.equal(claimRefused.gate, 'early_refusal');
  assert.match(claimRefused.message, /suspend_explained/);
  assert.equal(refusal(() => submit(store, 's-new'))?.code, 'clock_unverified');
  const round = store.settlement.drain();
  assert.equal(round.ended.length, 0, 'the gap is never used as progress');
  assert.equal(env(store, 's1').state, 'open');
  assert.equal(clockRow(store).state, 'unverified');
  assert.equal(clockRow(store).high_water_ms, hw0, 'L stays at the high-water while frozen');
  assert.equal(store.settlement.status().clock.state, 'clock_unverified');
  assert.equal(store.settlement.status().incidents.filter(i => i.kind === 'clock').length, 1);
  // Still frozen before the steady window ends.
  steady(store, c, W4_CLOCK_REQUALIFY_MS - 20 * SEC);
  assert.equal(clockRow(store).state, 'unverified');
  // The relation holds for the window: re-anchored, then the overdue work drains one row per round (budget 1) before
  // any right reopens.
  advance(c, 20 * SEC);
  const first = store.settlement.drain();
  assert.equal(first.ended.length, 1);
  assert.equal(clockRow(store).state, 'draining');
  assert.equal(refusal(() => claim(store, 'spare'))?.code, 'clock_unverified', 'no right while overdue work remains');
  const second = store.settlement.drain();
  assert.equal(second.ended.length, 1);
  store.settlement.drain();
  store.settlement.drain();
  assert.equal(clockRow(store).state, 'verified');
  assert.equal(env(store, 's1').outcome, 'capacity_timeout', 'the original deadline was kept: no resurrection');
  assert.equal(store.settlement.status().incidents.filter(i => i.kind === 'clock').length, 0, 'the clock incident closes');
  assert.ok(clockRow(store).high_water_ms >= hw0);
  submit(store, 'after');
  assert.ok(env(store, 'after').due_ms >= c.wall + 10 * MIN, 'a new deadline is stamped on the authority clock, not the lagging record time');
  assert.ok(claim(store, 'after').claim_id);
  store.db.close();
});

test('W4-30: cumulative creep is refused even when every step is inside the step allowance', () => {
  const { store, c } = open({ horizonMs: 60 * MIN });
  store.settlement.drain();
  submit(store, 'creep');
  // Two 3 s steps forward, ten minutes apart: each alone is under the 5 s allowance, together they are not.
  for (const step of [1, 2]) {
    advance(c, 10 * MIN); c.wall += 3 * SEC;
    store.settlement.drain();
    if (step === 1) assert.equal(clockRow(store).state, 'verified', 'one small step is inside the envelope');
  }
  assert.equal(clockRow(store).state, 'unverified');
  assert.equal(clockRow(store).reason, 'wall_ahead_elapsed');
  assert.equal(refusal(() => claim(store, 'creep'))?.code, 'clock_unverified');
  store.db.close();
});

test('W4-30: a wall clock that keeps creeping ahead never requalifies while it creeps, so L does not ratchet forward', () => {
  // 1.5 s per 20 s round is 4.5 s a minute: under the old 5 s steady-window allowance, far over the drift allowance.
  const { store, c } = open({ horizonMs: 31 * MIN });
  store.settlement.drain();
  submit(store, 'creeping');
  const start = clockRow(store);
  for (let t = 0; t < 30 * MIN; t += 20 * SEC) {
    advance(c, 20 * SEC); c.wall += 1.5 * SEC;
    store.settlement.drain();
    const row = clockRow(store);
    // Everything the elapsed clock proves: the anchor plus elapsed time plus the step and drift allowance.
    const proven = start.anchor_wall_ms + (c.mono - start.anchor_mono_ms) + 5 * SEC + (c.mono - start.anchor_mono_ms) * 100 / 1e6;
    assert.ok(row.high_water_ms <= proven, `the high-water moved ${row.high_water_ms - proven} ms past the elapsed evidence at t=${t / SEC} s`);
    assert.notEqual(row.state, 'draining', `the creeping clock requalified at t=${t / SEC} s`);
  }
  assert.equal(clockRow(store).state, 'unverified');
  assert.equal(clockRow(store).reason, 'wall_ahead_elapsed');
  assert.equal(env(store, 'creeping').state, 'open', 'a job due after true time is not ended by the crept wall clock');
  store.db.close();
});

test('M-500: a wall clock stepped a day ahead within one boot never requalifies by itself, so no job ends early', () => {
  const c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a', susp: 2_000_000 };
  const { store } = open({ horizonMs: 60 * MIN }, { c });
  store.settlement.drain();
  submit(store, 'step1'); submit(store, 'step2');
  const hw0 = clockRow(store).high_water_ms, due = env(store, 'step1').due_ms;
  // The owner's wall clock steps forward one day; no time passes on either elapsed clock (this is not a suspend).
  c.wall += 24 * 60 * MIN;
  for (let t = 0; t < 10 * W4_CLOCK_REQUALIFY_MS; t += 20 * SEC) {
    advance(c, 20 * SEC);
    const round = store.settlement.drain();
    assert.equal(round.ended.length, 0, `a job ended early at t=${t / SEC} s`);
    assert.equal(clockRow(store).state, 'unverified', `the stepped clock requalified at t=${t / SEC} s`);
    assert.equal(clockRow(store).high_water_ms, hw0, 'L does not move while the step is unexplained');
  }
  assert.equal(clockRow(store).reason, 'wall_stepped_ahead');
  assert.equal(env(store, 'step1').state, 'open');
  assert.equal(env(store, 'step1').due_ms, due, 'no deadline moved');
  assert.equal(refusal(() => claim(store, 'step1'))?.code, 'clock_unverified');
  assert.equal(store.settlement.status().clock.step_witness, 'suspend_inclusive');
  // The host clock is set right again: the anchor fits, nothing is overdue, and the clock reopens without an operator.
  c.wall -= 24 * 60 * MIN;
  store.settlement.drain();
  assert.equal(clockRow(store).state, 'verified');
  assert.ok(claim(store, 'step1').claim_id);
  store.db.close();
});

test('R-068: step_witness names the protection the current anchor has, not only the platform capability', () => {
  const c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a', susp: 2_000_000 };
  const { store } = open({ horizonMs: 60 * MIN }, { c });
  store.settlement.drain();
  submit(store, 'w');
  let clock = store.settlement.status().clock;
  assert.deepEqual([clock.step_witness_platform, clock.step_witness], ['supported', 'suspend_inclusive']);
  // A store upgraded with an existing anchor has the column but no reading in it: the fallback applies, and says so.
  store.db.prepare('UPDATE settlement_clock SET anchor_susp_ms=NULL WHERE id=1').run();
  clock = store.settlement.status().clock;
  assert.deepEqual([clock.step_witness_platform, clock.step_witness], ['supported', 'unavailable_fallback']);
  c.wall += 24 * 60 * MIN;
  store.settlement.drain();
  assert.equal(clockRow(store).reason, 'wall_ahead_elapsed', 'the fallback reason the status named is the one applied');
  // With a reading in the anchor but an unreadable sample now, detection fails closed and the status says so.
  store.db.prepare('UPDATE settlement_clock SET anchor_susp_ms=?,anchor_wall_ms=?,anchor_mono_ms=?,state=?,reason=NULL WHERE id=1').run(c.susp, c.wall, c.mono, 'verified');
  c.susp = NaN;
  assert.equal(store.settlement.status().clock.step_witness, 'suspend_clock_unreadable');
  store.db.close();
});

test('M-500: an operator can attest a stepped wall clock; it then drains the overdue work before reopening', () => {
  const c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a', susp: 2_000_000 };
  const { store } = open({ horizonMs: 60 * MIN }, { c });
  store.settlement.drain();
  submit(store, 'att');
  c.wall += 24 * 60 * MIN;
  steady(store, c, 2 * W4_CLOCK_REQUALIFY_MS);
  assert.equal(clockRow(store).state, 'unverified');
  assert.equal(store.settlement.attestClock('test').status, 'draining');
  assert.deepEqual(store.settlement.drain().ended, ['att'], 'attested time is trusted: the overdue job ends then, not before');
  store.db.close();
});

test('M-500: a suspend (wall and suspend-inclusive time advance together, monotonic stalls) still requalifies by itself', () => {
  const c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a', susp: 2_000_000 };
  const { store } = open({ horizonMs: 30 * MIN }, { c });
  store.settlement.drain();
  submit(store, 'slept');
  // Laptop asleep for an hour: CLOCK_MONOTONIC stops, wall and CLOCK_BOOTTIME both move.
  c.wall += 60 * MIN + 3 * SEC; c.susp += 60 * MIN;
  const originalDue=env(store,'slept').due_ms;
  store.settlement.drain();
  assert.equal(clockRow(store).state, 'unverified');
  assert.equal(clockRow(store).reason, 'suspend_explained');
  steady(store, c, W4_CLOCK_REQUALIFY_MS);
  assert.notEqual(clockRow(store).state, 'unverified', 'the suspend requalified after the steady window');
  for (let i = 0; i < 3 && clockRow(store).state !== 'verified'; i++) store.settlement.drain();
  assert.equal(clockRow(store).state, 'verified');
  assert.equal(env(store, 'slept').outcome, 'capacity_timeout', 'the job that fell due during the sleep ends after requalification');
  assert.equal(clockRow(store).anchor_wall_ms,c.wall-3*SEC,'recover from suspend-inclusive time, not stepped wall');
  assert.equal(clockRow(store).anchor_drift_ms,366,'the witnessed suspend does not erase elapsed drift');
  assert.equal(env(store,'slept').due_ms, originalDue);
  assert.ok(store.settlement.readClock().L <= c.wall - 3*SEC - U - 366);
  assert.equal(clockRow(store).anchor_susp_ms, c.susp, 'the new anchor records the suspend-inclusive reading');
  // A second, genuine step after the re-anchor is still caught.
  c.wall += 24 * 60 * MIN;
  store.settlement.drain();
  assert.equal(clockRow(store).reason, 'wall_stepped_ahead');
  store.db.close();
});

test('M-500: without a suspend-inclusive witness a stable wall step ends by itself after the steady window', () => {
  const c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a', susp: null };
  const { store } = open({ horizonMs: 60 * MIN }, { c });
  store.settlement.drain();
  submit(store, 'fb');
  assert.equal(clockRow(store).anchor_susp_ms, null);
  assert.equal(store.settlement.status().clock.step_witness, 'unavailable_fallback');
  c.wall += 24 * 60 * MIN;
  store.settlement.drain();
  assert.equal(clockRow(store).reason, 'wall_ahead_elapsed');
  steady(store, c, W4_CLOCK_REQUALIFY_MS - 20 * SEC);
  assert.equal(clockRow(store).state, 'unverified');
  assert.equal(env(store, 'fb').state, 'open');
  assert.equal(refusal(() => claim(store, 'fb'))?.code, 'clock_unverified');
  advance(c, 20 * SEC);
  assert.deepEqual(store.settlement.drain().ended, ['fb'], 'the overdue job ends in the round that recovers');
  assert.equal(clockRow(store).state, 'verified');
  store.db.close();
});

test('W4-30 W4-31: a rollback below the high-water refuses; attestation cannot move trusted time back', () => {
  const { store, c } = open();
  store.settlement.drain();
  submit(store, 'rb');
  advance(c, 30 * SEC); store.settlement.drain();
  const hw = clockRow(store).high_water_ms;
  c.wall -= 60 * MIN;
  assert.equal(refusal(() => claim(store, 'rb'))?.code, 'clock_unverified');
  store.settlement.drain();
  assert.equal(clockRow(store).reason, 'wall_below_high_water');
  steady(store, c, 2 * W4_CLOCK_REQUALIFY_MS);
  assert.equal(clockRow(store).state, 'unverified', 'a wall clock below the high-water never requalifies by waiting');
  assert.equal(refusal(() => store.settlement.attestClock('test'))?.code, 'clock_unverified');
  assert.equal(clockRow(store).high_water_ms, hw, 'the high-water never decreases');
  // The host clock is corrected: the anchor fits again. Nothing is overdue, so the same round drains and reopens.
  c.wall += 60 * MIN;
  store.settlement.drain();
  assert.equal(clockRow(store).state, 'verified');
  assert.ok(claim(store, 'rb').claim_id);
  store.db.close();
});

test('W4-31: a wall clock behind its anchor needs operator attestation, then drains before reopening', () => {
  const { store, c } = open();
  store.settlement.drain();
  submit(store, 'behind');
  c.mono += 60 * SEC; c.wall += 50 * SEC; // the wall clock lost 10 s against elapsed time
  store.settlement.drain();
  assert.equal(clockRow(store).reason, 'wall_behind_elapsed');
  steady(store, c, 2 * W4_CLOCK_REQUALIFY_MS);
  assert.equal(clockRow(store).state, 'unverified');
  assert.equal(store.settlement.attestClock('test').status, 'draining');
  store.settlement.drain();
  assert.equal(clockRow(store).state, 'verified');
  assert.ok(claim(store, 'behind').claim_id);
  store.db.close();
});

test('W4-31 W4-28: a reboot is a new relation; the old incident has no verified monitor and escalates at once', () => {
  const c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a' };
  const { store, file } = open({}, { c });
  submit(store, 'bad'); submit(store, 'keep');
  store.db.prepare("UPDATE assignments SET payload='{not json' WHERE request_id='bad'").run();
  store.settlement.drain();
  advance(c, 11 * MIN);
  store.settlement.drain();
  assert.equal(env(store, 'bad').state, 'isolated');
  store.db.close();
  // New boot: the monotonic clock restarts.
  Object.assign(c, { boot: 'boot-b', mono: 5_000 });
  c.wall += 2 * MIN;
  const { store: again } = open({}, { c, file });
  assert.equal(refusal(() => submit(again, 'post-boot-ok-later'))?.code,'clock_unverified','no grace before first drain');
  again.settlement.drain();
  assert.equal(clockRow(again).reason, 'boot_changed');
  const pending = again.settlement.pendingIncidentNotices();
  assert.match(pending.find(p => p.kind === 'clock').message,/boot_changed.*dalan settlement attest-clock/);
  assert.equal(again.settlement.status().clock.authority_source,'elapsed_anchor_unverified');
  assert.equal(again.settlement.status().clock.monitor,'clock_monitor_unverified');
  const fault = pending.find(p => p.kind === 'fault');
  assert.equal(fault.stage, 'escalation');
  assert.equal(fault.monitor, 'settlement_monitor_unverified');
  assert.equal(fault.title, 'Dalan escalation');
  assert.match(fault.message, /cannot measure how long/);
  assert.equal(again.settlement.status().incidents.find(i => i.kind === 'fault').monitor, 'settlement_monitor_unverified');
  steady(again, c, W4_CLOCK_REQUALIFY_MS);
  assert.equal(clockRow(again).state, 'verified', 'the steady window ends the stop without the command');
  again.db.close();
});

test('W4-20 W4-32: a fault arms acknowledgement and backup escalation on the elapsed monitor; ack keeps the charge', async t => {
  const prior = { HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, DALAN_ALERTS_FILE: process.env.DALAN_ALERTS_FILE };
  Object.assign(process.env, { HOME: home, TMPDIR: home, DALAN_ALERTS_FILE: join(home, 'no-config') });
  t.after(() => { for (const [k, v] of Object.entries(prior)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const { store, c } = open();
  submit(store, 'f1');
  store.db.prepare("UPDATE assignments SET payload='{not json' WHERE request_id='f1'").run();
  store.settlement.drain();
  advance(c, 11 * MIN);
  store.settlement.drain();
  const sent = [];
  const publisher = { alert: (title, message, key) => { sent.push({ title, message, key }); return true; } };
  await checkAlerts(store, () => {}, publisher);
  assert.equal(sent.length, 1, 'only the first fault alert at once');
  assert.match(sent[0].key, /^alert:settlement_fault:/);
  const incident = store.settlement.status().incidents.find(i => i.kind === 'fault');
  assert.equal(incident.monitor, 'verified');
  advance(c, W4_INCIDENT_ACK_MS); store.settlement.drain();
  await checkAlerts(store, () => {}, publisher);
  assert.equal(sent.at(-1).key, `alert:settlement_incident:${incident.incident_id}:reminder`);
  await checkAlerts(store, () => {}, publisher);
  assert.equal(sent.length, 2, 'the reminder is sent once');
  advance(c, W4_INCIDENT_ESCALATE_MS - W4_INCIDENT_ACK_MS); store.settlement.drain();
  await checkAlerts(store, () => {}, publisher);
  assert.equal(sent.at(-1).title, 'Dalan escalation');
  assert.equal(sent.at(-1).key, `alert:settlement_incident:${incident.incident_id}:escalation`);
  assert.ok(!sent.some(x => x.message.includes('clock test')), 'no job content in a page');
  const ack = store.settlement.acknowledgeIncident(incident.incident_id, 'test');
  assert.equal(ack.charge, 'retained');
  assert.equal(env(store, 'f1').state, 'isolated', 'acknowledgement never releases the held row');
  assert.equal(store.settlement.status().isolated, 1);
  advance(c, 60 * MIN); store.settlement.drain();
  assert.deepEqual(store.settlement.pendingIncidentNotices(), []);
  assert.equal(refusal(() => store.settlement.acknowledgeIncident('inc_missing'))?.code, 'settlement_incident_not_found');
  store.db.close();
});

test('W4-32: with no elapsed clock the clock incident reports clock_monitor_unverified and escalates', () => {
  let now = Date.now();
  const store = new Store(join(home, `c${++n}.db`), { now: () => now, capacity: 8, settlement: quiet });
  store.settlement.drain();
  assert.equal(store.settlement.status().clock.monitor, 'clock_monitor_unverified');
  now -= 60 * MIN;
  store.settlement.drain();
  const [notice] = store.settlement.pendingIncidentNotices();
  assert.equal(notice.kind, 'clock');
  assert.equal(notice.stage, 'notice');
  assert.equal(notice.monitor, 'clock_monitor_unverified');
  store.settlement.markIncidentNotice(notice.incident_id, notice.stage, notice.monitor);
  const [next] = store.settlement.pendingIncidentNotices();
  assert.equal(next.stage, 'escalation');
  assert.equal(next.monitor, 'clock_monitor_unverified');
  store.db.close();
});

test('M-146: incidents past the oldest 20 unacknowledged still get their escalation', () => {
  const { store, c } = open();
  store.settlement.drain();
  const ins = store.db.prepare(`INSERT INTO settlement_incidents(incident_id,kind,detail,opened_at,opened_boot,opened_mono_ms,reminded_at,escalated_at)
    VALUES(?,'fault','burst',?,'boot-a',?,?,?)`);
  for (let i = 0; i < 25; i++) {
    const done = i < 20 ? new Date(c.wall).toISOString() : null;
    ins.run(`inc_burst_${i}`, new Date(c.wall - (25 - i) * SEC).toISOString(), c.mono - W4_INCIDENT_ESCALATE_MS, done, done);
  }
  const notices = store.settlement.pendingIncidentNotices();
  assert.deepEqual(notices.map(x => x.incident_id), ['inc_burst_20', 'inc_burst_21', 'inc_burst_22', 'inc_burst_23', 'inc_burst_24']);
  assert.ok(notices.every(x => x.stage === 'escalation'));
  store.db.close();
});

test('W4-21: a burst of future-version rows pauses intake and the drain until the operator reconciles', () => {
  const { store, c } = open();
  store.settlement.drain();
  const ids = Array.from({ length: W4_VERSION_SKEW_BURST }, (_, i) => `v${i}`);
  for (const id of ids) submit(store, id);
  submit(store, 'v-ok');
  store.db.prepare(`UPDATE settlement_envelopes SET version=2 WHERE request_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  advance(c, 11 * MIN);
  const round = store.settlement.drain();
  // M-091: the pause takes effect at the fault that reaches the limit, so the rest of that round waits too.
  assert.deepEqual([round.status, round.ended], ['paused', []]);
  assert.equal(env(store, 'v-ok').state, 'open', 'a row after the pause waits for reconciliation');
  assert.equal(store.db.prepare("SELECT count(*) n FROM settlement_faults WHERE repair_class='kind_unsupported'").get().n, W4_VERSION_SKEW_BURST);
  assert.equal(store.settlement.status().version, 'version_unverified');
  assert.equal(store.settlement.status().intake, 'settlement_version_unverified');
  assert.equal(refusal(() => submit(store, 'v-new'))?.code, 'settlement_version_unverified');
  assert.equal(store.settlement.drain().status, 'paused');
  assert.equal(store.settlement.reconcileVersion('test').status, 'verified');
  const after = store.settlement.drain();
  assert.deepEqual([after.status, after.ended], ['verified', ['v-ok']]);
  submit(store, 'v-new');
  store.db.close();
});

// M-091: the burst limit holds inside one round. Without the in-loop check one round isolated its whole budget (16).
test('M-091: one round never isolates more future-version rows than the burst limit', () => {
  const { store, c } = open({ capacity: 64 });
  store.settlement.drain();
  const ids = Array.from({ length: 16 }, (_, i) => `b${i}`);
  for (const id of ids) submit(store, id);
  store.db.prepare(`UPDATE settlement_envelopes SET version=2 WHERE request_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  advance(c, 11 * MIN);
  assert.equal(store.settlement.drain().status, 'paused');
  assert.equal(store.db.prepare("SELECT count(*) n FROM settlement_faults WHERE repair_class='kind_unsupported'").get().n, W4_VERSION_SKEW_BURST);
  assert.equal(store.db.prepare("SELECT count(*) n FROM settlement_envelopes WHERE state='open'").get().n, 16 - W4_VERSION_SKEW_BURST, 'the rest stay open, not quarantined row by row');
  assert.equal(store.settlement.status().version, 'version_unverified');
  store.db.close();
});

// M-091: a lazy settle on read isolates through the same fault transition, so it counts toward the same burst.
test('M-091: future-version rows ended by lazy reads count toward the burst and pause the profile', () => {
  const { store, c } = open();
  store.settlement.drain();
  const ids = Array.from({ length: W4_VERSION_SKEW_BURST + 1 }, (_, i) => `l${i}`);
  for (const id of ids) submit(store, id);
  store.db.prepare(`UPDATE settlement_envelopes SET version=2 WHERE request_id IN (${ids.map(() => '?').join(',')})`).run(...ids);
  atWall(c, env(store, 'l0').due_ms + 2 * U);
  for (const id of ids.slice(0, W4_VERSION_SKEW_BURST)) assert.equal(store.settlement.settleDueOriginal(id).settlement, 'isolated');
  assert.equal(store.settlement.status().version, 'version_unverified');
  assert.deepEqual(store.settlement.settleDueOriginal(ids.at(-1)), { settlement: 'unknown', reason: 'settlement_version_unverified' });
  assert.equal(env(store, ids.at(-1)).state, 'open');
  store.db.close();
});

// M-184: the burst counts faults in the order they were recorded, not by envelope seq. Rows admitted earlier (lower
// seq) that come due after a reconcile used to sit below the reconcile point and were never counted.
test('M-184: older-seq future rows that fault after a reconcile still count toward the burst', () => {
  const { store, c } = open({ capacity: 64 });
  store.settlement.drain();
  const late = Array.from({ length: W4_VERSION_SKEW_BURST + 1 }, (_, i) => `late${i}`);
  const early = Array.from({ length: W4_VERSION_SKEW_BURST }, (_, i) => `early${i}`);
  for (const id of [...late, ...early]) submit(store, id);
  const all = [...late, ...early];
  store.db.prepare(`UPDATE settlement_envelopes SET version=2 WHERE request_id IN (${all.map(() => '?').join(',')})`).run(...all);
  // The higher-seq rows come due first (version 2 rows are not integrity-checked: they fault on their version).
  store.db.prepare(`UPDATE settlement_envelopes SET due_ms=due_ms-5*60000 WHERE request_id IN (${early.map(() => '?').join(',')})`).run(...early);
  advance(c, 6 * MIN);
  store.settlement.drain();
  assert.equal(store.settlement.status().version, 'version_unverified');
  assert.equal(store.settlement.reconcileVersion('test').status, 'verified');
  advance(c, 5 * MIN);
  store.settlement.drain();
  assert.equal(store.settlement.status().version, 'version_unverified', 'the later burst pauses the profile again');
  assert.equal(store.db.prepare("SELECT count(*) n FROM settlement_faults WHERE request_id LIKE 'late%'").get().n, W4_VERSION_SKEW_BURST);
  assert.equal(env(store, late.at(-1)).state, 'open');
  store.db.close();
});

test('M-184: faults recorded before the fault order existed keep their reconcile point', () => {
  const { store, file } = open();
  store.db.exec('DROP TABLE settlement_faults');
  store.db.exec(`CREATE TABLE settlement_faults(seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, obligation_id TEXT NOT NULL, request_id TEXT,
    incident_id TEXT NOT NULL UNIQUE, repair_class TEXT NOT NULL, at TEXT NOT NULL, alerted_at TEXT)`);
  for (const seq of [7, 9]) store.db.prepare("INSERT INTO settlement_faults(seq,kind,obligation_id,incident_id,repair_class,at) VALUES(?,'job',?,?,'kind_unsupported','2026-01-01T00:00:00Z')").run(seq, `o${seq}`, `i${seq}`);
  store.db.prepare('UPDATE settlement_profile SET skew_base_seq=9').run();
  store.db.close();
  const { store: again } = open({}, { file });
  assert.deepEqual(again.db.prepare('SELECT seq,ordinal FROM settlement_faults ORDER BY seq').all().map(r => [r.seq, r.ordinal]), [[7, 7], [9, 9]]);
  again.db.close();
});

test('W4-21: fewer future-version rows than the burst limit isolate only those rows', () => {
  const { store, c } = open();
  store.settlement.drain();
  submit(store, 'one');
  store.db.prepare("UPDATE settlement_envelopes SET version=2 WHERE request_id='one'").run();
  advance(c, 11 * MIN);
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(env(store, 'one').state, 'isolated');
  assert.equal(store.settlement.status().version, 'verified');
  submit(store, 'two');
  store.db.close();
});

test('W4-27: a read lazily ends the exact due original; it answers open or unknown when the clock cannot prove it', () => {
  const { store, c } = open();
  store.settlement.drain();
  submit(store, 'lazy'); submit(store, 'other');
  const d = env(store, 'lazy').due_ms;
  assert.deepEqual(store.settlement.settleDueOriginal('lazy'), { settlement: 'open' });
  atWall(c, d - 500);
  assert.deepEqual(store.settlement.settleDueOriginal('lazy'), { settlement: 'unknown', reason: 'deadline_unverified' });
  atWall(c, d + U + 100);
  c.wall += 60 * MIN; // suspended past the deadline: not proof
  assert.deepEqual(store.settlement.settleDueOriginal('lazy'), { settlement: 'unknown', reason: 'clock_unverified' });
  c.wall -= 60 * MIN;
  const read = store.settlement.settleDueOriginal('lazy');
  assert.equal(read.settlement, 'settled');
  assert.equal(read.outcome, 'capacity_timeout');
  assert.deepEqual(read.ended, ['lazy']);
  assert.equal(env(store, 'other').state, 'open', 'only the exact original');
  assert.deepEqual(store.settlement.settleDueOriginal('lazy'), { settlement: 'settled', outcome: 'capacity_timeout' });
  store.db.close();
});

test('W4-09: a capacity cut keeps every obligation and closes intake until occupancy is under the new cap', () => {
  const c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a' };
  const { store, file } = open({ capacity: 9 }, { c });
  store.settlement.drain();
  for (const id of ['k1', 'k2', 'k3']) submit(store, id);
  const before = store.db.prepare("SELECT request_id,due_ms,state FROM settlement_envelopes ORDER BY seq").all();
  store.db.close();
  const { store: cut } = open({ capacity: 6 }, { c, file });
  assert.deepEqual(cut.db.prepare("SELECT request_id,due_ms,state FROM settlement_envelopes ORDER BY seq").all(), before);
  assert.equal(cut.settlement.status().intake, 'closed_until_capacity');
  assert.equal(refusal(() => submit(cut, 'k4'))?.code, 'settlement_capacity_full');
  cut.cancel('k1', 'owner');
  assert.equal(cut.settlement.status().intake, 'closed_until_capacity', 'two jobs hold 6 of 6 (3 each with reserved transitions)');
  cut.cancel('k2', 'owner');
  assert.equal(cut.settlement.status().intake, 'open');
  submit(cut, 'k4');
  cut.db.close();
});

// A wall sample inside its veto envelope is not a deadline timestamp.
test('W4-29: a wall gap inside the envelope does not lengthen admission deadlines', () => {
  const { store, c } = open();
  store.settlement.drain();
  const reference=c.wall;
  c.wall += 3 * SEC; // No elapsed progress; this wall movement is tolerated, not authoritative.
  submit(store, 'small-suspend');
  assert.equal(env(store, 'small-suspend').due_ms, reference + 10 * MIN, 'deadline from the elapsed reference');
  store.db.close();
});

test('W4-29: a forward wall step beyond the envelope refuses the admission and admits nothing', () => {
  const { store, c } = open();
  assert.equal(store.settlement.drain().status, 'verified');
  c.wall += 10 * MIN; // a forward step far outside the envelope
  const refused = refusal(() => submit(store, 'stepped'));
  assert.equal(refused?.code, 'clock_unverified');
  assert.equal(store.db.prepare("SELECT count(*) n FROM assignments WHERE request_id='stepped'").get().n, 0, 'no job');
  assert.equal(env(store, 'stepped'), undefined, 'no deadline was stamped from the stepped wall');
  store.db.close();
});

test('M-500: a clock table written before the suspend-inclusive anchor gains the column and keeps the fallback for that anchor', () => {
  const c = { mono: 1_000_000, wall: Date.now(), boot: 'boot-a', susp: null };
  const { store, file } = open({ horizonMs: 60 * MIN }, { c });
  store.settlement.drain();
  store.db.exec('ALTER TABLE settlement_clock DROP COLUMN anchor_susp_ms');
  store.db.close();
  c.susp = 2_000_000;
  const again = open({ horizonMs: 60 * MIN }, { c, file }).store;
  assert.equal(clockRow(again).anchor_susp_ms, null, 'the old anchor has no reading');
  assert.equal(clockRow(again).state, 'verified');
  again.db.close();
  const third = open({ horizonMs: 60 * MIN }, { c, file }).store; // the migration is idempotent
  third.settlement.drain();
  assert.equal(clockRow(third).state, 'verified');
  third.db.close();
});

// v3:334 and v3:357 (DrainLoopSilentDeath): a stalled drain is a monitored service failure, not only a log line.
const serviceIncidents = s => s.db.prepare("SELECT * FROM settlement_incidents WHERE kind='service' ORDER BY opened_at").all();
test('M-066: a drain that stops verifying opens one service incident with its reason; a verified round closes it', () => {
  const { store, c } = open({ maxDrainAgeMs: MIN, maxOldestDueAgeMs: MIN });
  submit(store, 'stall');
  const ok = store.settlement.drain();
  assert.equal(ok.status, 'verified');
  assert.equal(store.settlement.noteService(ok), null, 'a healthy drain opens nothing');
  assert.deepEqual(serviceIncidents(store), []);
  // Every round now aborts: an envelope fails its integrity check, so the whole transaction rolls back.
  store.db.prepare("UPDATE settlement_envelopes SET due_ms=due_ms-1 WHERE request_id='stall'").run();
  advance(c, 11 * MIN);
  const failed = store.settlement.drain();
  assert.equal(failed.status, 'unverified');
  assert.equal(store.settlement.gate().status, 'held');
  store.settlement.noteService(failed);
  const [opened, ...extra] = serviceIncidents(store);
  assert.deepEqual(extra, []);
  assert.equal(opened.closed_at, null);
  assert.match(opened.detail, /heartbeat|due/, 'the gate reason is recorded');
  assert.match(opened.detail, /integrity/, 'the last drain error is recorded');
  advance(c, 20 * SEC);
  store.settlement.noteService(store.settlement.drain());
  assert.equal(serviceIncidents(store).length, 1, 'a held gate keeps its one incident open');
  // The incident follows the same notice, acknowledgement and escalation path as the other incidents.
  const notice = store.settlement.pendingIncidentNotices().find(r => r.incident_id === opened.incident_id);
  assert.equal(notice?.stage, 'notice');
  assert.match(notice.message, /settlement_service_unverified/);
  assert.doesNotMatch(notice.message, /held for repair/);
  assert.equal(store.settlement.status().incidents.find(r => r.incident_id === opened.incident_id)?.kind, 'service');
  // Repair: the round verifies and the gate qualifies again, so the interval is closed.
  store.db.prepare("UPDATE settlement_envelopes SET due_ms=due_ms+1 WHERE request_id='stall'").run();
  advance(c, 20 * SEC);
  const repaired = store.settlement.drain();
  assert.equal(repaired.status, 'verified');
  store.settlement.noteService(repaired);
  const [closed] = serviceIncidents(store);
  assert.ok(closed.closed_at, 'the verified round closes the interval');
  assert.ok(Date.parse(closed.closed_at) >= Date.parse(closed.opened_at));
  store.db.close();
});

test('M-066: an incident table from before the service kind is rebuilt in place with its rows kept', () => {
  const { store, file } = open();
  store.settlement.drain();
  store.db.exec(`DROP TABLE settlement_incidents; CREATE TABLE settlement_incidents(
    incident_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('fault','clock','version')), detail TEXT,
    opened_at TEXT NOT NULL, opened_boot TEXT, opened_mono_ms REAL,
    noticed_at TEXT, reminded_at TEXT, escalated_at TEXT, escalation TEXT,
    acked_at TEXT, acked_by TEXT, closed_at TEXT)`);
  store.db.prepare("INSERT INTO settlement_incidents(incident_id,kind,detail,opened_at) VALUES('inc_old','clock','kept',?)").run(new Date().toISOString());
  store.db.close();
  const again = open({}, { file }).store;
  assert.equal(again.db.prepare("SELECT detail FROM settlement_incidents WHERE incident_id='inc_old'").get().detail, 'kept');
  again.db.prepare("INSERT INTO settlement_incidents(incident_id,kind,detail,opened_at) VALUES('inc_new','service','new',?)").run(new Date().toISOString());
  assert.throws(() => again.db.prepare("INSERT INTO settlement_incidents(incident_id,kind,opened_at) VALUES('inc_bad','other',?)").run(new Date().toISOString()), /CHECK/);
  again.db.close();
  const third = open({}, { file }).store; // the rebuild is idempotent
  assert.equal(third.db.prepare('SELECT count(*) n FROM settlement_incidents').get().n, 2);
  third.db.close();
});

// The bridge maintenance tick (src/server.mjs maintain) runs the drain and reports its health. Read the tick's source:
// starting the bridge is not needed to see the order.
test('M-186 M-066: the maintenance tick drains before the sealing stop and reports drain health after each round', async () => {
  const { readFileSync } = await import('node:fs');
  const server = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  const body = name => { const at = server.indexOf(`function ${name}() {`); return server.slice(at, server.indexOf('\n}\n', at)); };
  const maintain = body('maintain');
  const drain = maintain.indexOf('settleDeadlines()'), stop = maintain.indexOf('if(sealing())return;');
  assert.ok(drain > 0 && stop > 0 && drain < stop, 'the deadline drain runs while the bridge is sealing');
  assert.match(maintain.slice(0, drain), /restartPhase!=='sealed'/, 'but not once the sealed snapshot made the database read-only');
  const settle = body('settleDeadlines');
  assert.ok(settle.indexOf('store.settlement.noteService(round)') > settle.indexOf('store.settlement.drain()'));
});

test('W4 monotonic authority: a tolerated wall step neither expires an old job nor extends a new one', () => {
  const { store, c } = open();
  try {
    store.settlement.drain();
    submit(store, 'before-step');
    const old = env(store, 'before-step').due_ms;
    advance(c, 10 * MIN + 1000); // L is still one second before the deadline.
    c.wall += 3000;              // Below the 5 s drift/step fence.
    const round = store.settlement.drain();
    assert.deepEqual(round.ended, []);
    assert.equal(env(store, 'before-step').due_ms, old);
    assert.equal(store.settlement.settleDueOriginal('before-step').settlement, 'unknown');
    submit(store, 'after-step');
    assert.equal(env(store, 'after-step').due_ms, old + 10 * MIN + 1000, 'new deadline is anchored to elapsed time');
    advance(c, 1000);
    assert.deepEqual(store.settlement.drain().ended, [], 'old fixed bound is not yet enough');
    advance(c, 100);
    assert.deepEqual(store.settlement.drain().ended, ['before-step']);
  } finally { store.db.close(); }
});

test('aged elapsed evidence bounds both tolerated wall offsets and accumulated drift', async () => {
  const {evaluateClock}=await import('../src/w4-clock.mjs');
  const start=Date.UTC(2026,0,1), dt=30*60*MIN;
  const row={anchor_boot:'b',anchor_wall_ms:start,anchor_mono_ms:100,high_water_ms:start-U};
  const k={witness:true,uncertaintyMs:U,stepMs:5000,driftPpm:100};
  for(const off of [-12*SEC,12*SEC]) {
    const center=start+dt,wall=center+off;
    const v=evaluateClock(row,{boot:'b',wall,mono:100+dt},k);
    assert.equal(v.status,'verified');
    assert.ok(v.L<=Math.min(wall,center-dt*100/1e6)-U);
    assert.ok(v.U>=Math.max(wall,center+dt*100/1e6)+U);
  }
  assert.equal(evaluateClock(row,{wall:NaN,mono:100+dt,boot:'b'},k).reason,'clock_sample_unreadable');
  assert.equal(evaluateClock(row,{wall:1e20,mono:100+dt,boot:'b'},k).reason,'wall_unreadable');
  const tooOld=7*24*60*MIN;
  assert.equal(evaluateClock(row,{wall:start+tooOld,mono:100+tooOld,boot:'b'},k).reason,'elapsed_uncertainty_exceeded');
});

test('reopening accepted work without an anchor holds rights and names operator recovery', () => {
  const {store,c,file}=open();
  submit(store,'missing-anchor');
  assert.equal(clockRow(store),undefined);
  const due=env(store,'missing-anchor').due_ms;
  store.db.close(); c.boot='boot-b'; advance(c,11*MIN);
  const reopened=open({}, {c,file}).store;
  try {
    assert.equal(refusal(()=>claim(reopened,'missing-anchor'))?.code,'clock_unverified');
    assert.deepEqual(reopened.settlement.drain().ended,[]);
    assert.equal(env(reopened,'missing-anchor').due_ms,due);
    const notice=reopened.settlement.pendingIncidentNotices().find(r=>r.kind==='clock');
    assert.match(notice?.message??'',/dalan settlement attest-clock/);
    assert.equal(reopened.settlement.status().clock.authority_source,'elapsed_anchor_unverified');
    assert.equal(reopened.settlement.attestClock('test').status,'draining');
    assert.deepEqual(reopened.settlement.drain().ended,['missing-anchor']);
  } finally {reopened.db.close();}
});

test('a steady suspend estimate below protected time persists the refusal and incident', () => {
  const c={mono:1_000_000,wall:Date.now(),boot:'b',susp:2_000_000};
  const {store}=open({}, {c});
  try {
    store.settlement.drain();
    const start=c.wall;
    c.wall+=60*MIN; c.susp+=60*MIN;
    store.settlement.drain();
    advance(c,W4_CLOCK_REQUALIFY_MS);
    const hw=start+61*MIN+5*SEC;
    // The persisted high-water may be newer than this local estimate after restore.
    store.db.prepare("UPDATE settlement_clock SET high_water_ms=?,state='verified' WHERE id=1").run(hw);
    store.settlement.drain();
    const row=clockRow(store);
    assert.equal(row.state,'unverified');
    assert.equal(row.reason,'elapsed_below_high_water');
    assert.equal(row.high_water_ms,hw);
    assert.ok(row.incident_id);
    assert.equal(store.settlement.status().clock.authority_source,'elapsed_anchor_unverified');
  } finally {store.db.close();}
});

test('corrupt persisted clock range is unverified without minting another cutoff', () => {
  const {store}=open();
  try {
    store.settlement.drain();
    submit(store,'corrupt-anchor');
    store.db.prepare('UPDATE settlement_clock SET high_water_ms=?').run(9e15);
    assert.equal(store.settlement.status().clock.authority_source,'elapsed_anchor_unverified');
    assert.equal(store.settlement.status().clock.high_water,null);
    assert.equal(refusal(()=>store.settlement.attestClock('test'))?.reason,'high_water_unreadable');
    assert.deepEqual(store.settlement.drain().ended,[]);
    assert.equal(env(store,'corrupt-anchor').state,'open');
  } finally {store.db.close();}
});

test('a send after a sleep waits and then goes through once, without a second job', async () => {
  const { store, c } = open({}, { c: { mono: 1_000_000, wall: Date.now(), boot: 'boot-a', susp: 5_000_000 } });
  try {
    store.settlement.drain();
    submit(store, 'due-while-asleep');
    c.wall += 60 * MIN; c.susp += 60 * MIN; store.settlement.drain();
    const refused = [], said = [];
    const send = async () => { try { return submit(store, 'after-sleep'); } catch (error) { refused.push(error.message); throw error; } };
    const pause = async () => { advance(c, 2 * SEC); store.settlement.drain(); };
    await sendAfterClockStop(send, { tell: line => said.push(line), now: () => c.mono, pause });
    assert.match(refused[0], /clock_unverified: .*\(suspend_explained\)/);
    assert.equal(said.length, 1);
    await sendAfterClockStop(send, { now: () => c.mono, pause });
    assert.equal(store.db.prepare("SELECT count(*) n FROM assignments WHERE request_id='after-sleep'").get().n, 1);
  } finally { store.db.close(); }
});

test('a send waits only for a stop that ends by itself, and not for ever', async () => {
  let time = 0, sends = 0;
  const clock = { now: () => time, pause: async ms => { time += ms; } };
  const refuse = (message, more) => sendAfterClockStop(async () => { sends++; throw Object.assign(new Error(message), more); }, clock);
  await assert.rejects(refuse('clock_unverified: The bridge clock was re-verified (overdue_draining) and overdue jobs are still being ended'), /overdue_draining/);
  assert.equal(time, 90 * SEC); assert.ok(sends > 40);
  for (const [message, more] of [['clock_unverified: The bridge cannot bound the current time (wall_unreadable)'], ['not allowed'],
    ['settlement_service_unverified: The bridge cannot show it (heartbeat-unverified; last drain error: disk full)'],
    ['clock_unverified: The bridge cannot bound the current time (boot_changed)', { request_certainty: 'unconfirmed' }]]) {
    sends = 0; await assert.rejects(refuse(message, more)); assert.equal(sends, 1, message);
  }
});
