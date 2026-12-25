// A clock stop whose reference is only lost or too old ends by itself: after a steady window the bridge takes a new
// reference, ends the overdue jobs, then takes new work. No test here runs the attest command to end such a stop.
// A wall clock that the evidence contradicts keeps the stop. All time is simulated.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/store.mjs';
import { W4_CLOCK_REQUALIFY_MS } from '../src/w4-clock.mjs';

const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR, ROUND = 5 * SEC;
const home = mkdtempSync(join(tmpdir(), 'dalan-w4-clock-self-'));
test.after(() => rmSync(home, { recursive: true, force: true }));
let n = 0;
const T0 = Date.UTC(2026, 11, 1);
// wall: host clock; mono: same-boot elapsed time, stops in sleep; susp: elapsed time that also counts sleep.
const host = () => ({ wall: T0, mono: 1_000_000, susp: 1_000_000, boot: 'boot-0' });
const pass = (c, ms) => { c.wall += ms; c.mono += ms; if (Number.isFinite(c.susp)) c.susp += ms; };
const hostSuspends = (c, ms) => { c.wall += ms; c.susp += ms; };
let boots = 0;
const reboot = (c, offMs) => { c.wall += offMs; c.mono = c.susp = 5_000; c.boot = `boot-${++boots}`; };
const newFile = () => join(home, `s${++n}.db`);
const open = (c, file = ':memory:', settlement = {}, more = {}) => new Store(file, { now: () => c.wall, elapsedNow: () => c.mono, wallNow: () => c.wall, bootId: c.boot,
  suspendNow: c.susp === null ? null : () => c.susp, capacity: 8,
  settlement: { intervalMs: 0, horizonMs: 10 * MIN, maxDrainAgeMs: 1_000_000, maxOldestDueAgeMs: 1_000_000, clockUncertaintyMs: 2000, ...settlement }, ...more });
const row = s => s.db.prepare('SELECT * FROM settlement_clock WHERE id=1').get();
const openIncidents = s => s.db.prepare("SELECT * FROM settlement_incidents WHERE kind='clock' AND closed_at IS NULL").all();
const submit = (s, id) => s.submit({ schema_version: 1, request_id: id, brief: `clock ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' }, { mode: 'none' }, '', 'owner');
const claim = (s, id) => s.claim(id, 'dot', 'local-principal', 8);
const refusal = fn => { try { fn(); } catch (error) { return error; } return null; };
// While overdue jobs wait behind the stop, the drain watchdog can refuse first; both refusals admit nothing.
const refused = fn => ['clock_unverified', 'settlement_service_unverified'].includes(refusal(fn)?.code);
const envelope = (s, id) => s.db.prepare("SELECT state,outcome,due_ms FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id);

// One drain round; the live reading must agree with the recorded state, and the high-water must not move back.
function round(s) {
  const before = row(s)?.high_water_ms ?? -Infinity, result = s.settlement.drain(), after = row(s), live = s.settlement.readClock();
  assert.equal(live.status, after.state, `live ${live.reason} against recorded ${after.reason}`);
  if (after.state === 'unverified') assert.equal(live.reason, after.reason);
  assert.ok(after.high_water_ms >= before, 'the high-water never moves back');
  return result;
}
// The stop is recorded with `reason`, holds for the whole steady window, then ends without the command.
function endsByItself(s, c, reason, during = () => {}) {
  round(s);
  assert.deepEqual([row(s).state, row(s).reason], ['unverified', reason]);
  assert.equal(openIncidents(s).length, 1);
  let waited = 0;
  const ended = [];
  while (row(s).state !== 'verified') {
    assert.ok(waited <= W4_CLOCK_REQUALIFY_MS + 4 * ROUND, `still stopped after ${waited / SEC} s: ${row(s).reason}`);
    assert.ok(refused(() => submit(s, `held-${waited}`)));
    pass(c, ROUND); waited += ROUND;
    ended.push(...round(s).ended);
    if (row(s).state === 'draining') assert.equal(row(s).reason, `automatic:${reason}`, 'the record says that no operator did it');
    during(waited);
  }
  assert.ok(waited >= W4_CLOCK_REQUALIFY_MS, `ended after only ${waited / SEC} s`);
  assert.equal(row(s).reason, null);
  assert.equal(openIncidents(s).length, 0, 'the incident closed');
  return ended;
}
function takesWork(s, id) { submit(s, id); assert.ok(claim(s, id).claim_id); }

for (const [name, off] of [['two minutes', 2 * MIN], ['ten days', 10 * DAY]])
  test(`a computer that was off for ${name} takes work again by itself`, () => {
    const c = host(), file = newFile();
    let s = open(c, file);
    round(s); submit(s, 'before'); const due = envelope(s, 'before').due_ms; s.db.close();
    reboot(c, off);
    s = open(c, file);
    const ended = endsByItself(s, c, 'boot_changed');
    assert.equal(envelope(s, 'before').due_ms, due, 'no deadline moved');
    assert.deepEqual(ended, off > 10 * MIN ? ['before'] : [], 'only a job that is really overdue ends');
    if (off < 10 * MIN) assert.ok(claim(s, 'before').claim_id);
    takesWork(s, 'after');
    s.db.close();
  });

for (const days of [7, 30, 90])
  test(`${days} days of running: each stop ends by itself`, () => {
    const c = host(), s = open(c);
    round(s);
    let stops = 0;
    // Coarse rounds while the clock is good; ordinary rounds from the moment it stops.
    for (const end = c.wall + days * DAY; c.wall < end;) {
      pass(c, 5 * MIN);
      if (s.settlement.readClock().status === 'verified') { round(s); continue; }
      endsByItself(s, c, 'elapsed_uncertainty_exceeded'); stops++;
    }
    assert.equal(stops, Math.floor(days * DAY / 600_000_000), 'one stop for each 600000 s');
    takesWork(s, 'after');
    s.db.close();
  });

test('seven days with a drain every few seconds around the limit end by themselves', () => {
  const c = host(), s = open(c);
  round(s); pass(c, 599_900 * SEC); round(s);
  while (s.settlement.readClock().status === 'verified') { pass(c, 2 * SEC); if (s.settlement.readClock().status === 'verified') round(s); }
  endsByItself(s, c, 'elapsed_uncertainty_exceeded');
  s.db.close();
});

test('ten days of explained sleep end by themselves', () => {
  const c = host(), s = open(c);
  round(s); submit(s, 'slept');
  hostSuspends(c, 10 * DAY);
  round(s);
  assert.equal(row(s).reason, 'suspend_explained');
  let waited = 0; const ended = [];
  while (row(s).state !== 'verified') {
    assert.ok(waited <= W4_CLOCK_REQUALIFY_MS + 4 * ROUND, `still stopped: ${row(s).reason}`);
    pass(c, ROUND); waited += ROUND; ended.push(...round(s).ended);
  }
  assert.ok(waited >= W4_CLOCK_REQUALIFY_MS);
  assert.deepEqual(ended, ['slept']);
  assert.equal(row(s).anchor_drift_ms, 0);
  assert.equal(openIncidents(s).length, 0);
  takesWork(s, 'after');
  s.db.close();
});

test('an unexplained forward gap on a host without the suspend clock ends by itself', () => {
  const c = host(); c.susp = null;
  const s = open(c);
  round(s); submit(s, 'gap');
  c.wall += HOUR;
  assert.deepEqual(endsByItself(s, c, 'wall_ahead_elapsed'), ['gap']);
  takesWork(s, 'after');
  s.db.close();
});

test('open jobs without a clock record: the stop ends by itself and overdue jobs end before the first grant', () => {
  const c = host(), file = newFile();
  let s = open(c, file);
  for (const id of ['old-1', 'old-2', 'old-3']) submit(s, id);
  assert.equal(row(s), undefined, 'no drain ran, so there is no clock record');
  s.db.close();
  reboot(c, HOUR);
  s = open(c, file, { budget: 1 });
  assert.equal(row(s).reason, 'anchor_missing');
  const seen = [];
  const ended = endsByItself(s, c, 'anchor_missing', () => { if (row(s).state === 'draining') seen.push(refused(() => submit(s, 'early'))); });
  assert.deepEqual(ended, ['old-1', 'old-2', 'old-3'], 'oldest first');
  assert.ok(seen.length >= 2 && seen.every(Boolean), 'no grant while overdue jobs remain');
  takesWork(s, 'after');
  s.db.close();
});

test('three restarts inside the steady window each start it again; the last one ends', () => {
  const c = host(), file = newFile();
  let s = open(c, file);
  round(s);
  for (let i = 0; i < 3; i++) {
    s.db.close(); reboot(c, 30 * SEC); s = open(c, file);
    for (let t = 0; t < 40 * SEC; t += ROUND) { round(s); assert.equal(row(s).state, 'unverified'); pass(c, ROUND); }
  }
  s.db.close(); reboot(c, 30 * SEC); s = open(c, file);
  endsByItself(s, c, 'boot_changed');
  s.db.close();
});

test('a wall clock that drifts during the window does not recover until it is steady', () => {
  const c = host(), file = newFile();
  let s = open(c, file);
  round(s); submit(s, 'keep'); s.db.close();
  reboot(c, MIN); s = open(c, file);
  const high = row(s).high_water_ms;
  for (let t = 0; t < 5 * MIN; t += ROUND) {
    round(s);
    assert.equal(row(s).state, 'unverified', `recovered while drifting at ${t / SEC} s`);
    pass(c, ROUND); c.wall += 50;
  }
  assert.equal(row(s).high_water_ms, high);
  assert.equal(envelope(s, 'keep').state, 'open');
  endsByItself(s, c, 'boot_changed');
  s.db.close();
});

test('a wall clock below the protected time never recovers by waiting, and the message names the command', () => {
  for (const anchored of [true, false]) {
    const c = host(), file = newFile();
    let s = open(c, file);
    if (anchored) round(s);
    submit(s, 'keep'); s.db.close();
    reboot(c, 0); s = open(c, file);
    s.db.prepare('UPDATE settlement_clock SET high_water_ms=?').run(c.wall + DAY);
    for (let t = 0; t < 5 * MIN; t += 20 * SEC) { round(s); pass(c, 20 * SEC); }
    assert.deepEqual([row(s).state, row(s).reason, row(s).high_water_ms], ['unverified', 'wall_below_high_water', T0 + DAY]);
    assert.equal(s.settlement.status().clock.recovery_action, 'dalan settlement attest-clock');
    assert.match(s.settlement.pendingIncidentNotices().find(p => p.kind === 'clock').message, /dalan settlement attest-clock/);
    const refused = refusal(() => s.settlement.attestClock('test'));
    assert.equal(refused?.code, 'clock_unverified', 'the command does not move it back either');
    assert.match(refused.message, /Correct the host clock, then run `dalan settlement attest-clock` again\.$/);
    assert.doesNotMatch(refused.message, /Wait 90 seconds/, 'waiting does not help here');
    // Just below: the same rule as the command, one uncertainty wide. The wall clock then passes the protected time.
    c.wall = T0 + DAY - 30 * SEC; round(s);
    let waited = 0;
    while (row(s).state !== 'verified') { assert.ok(waited <= 2 * MIN); pass(c, ROUND); waited += ROUND; round(s); }
    assert.ok(c.wall + 2000 >= T0 + DAY && waited >= W4_CLOCK_REQUALIFY_MS);
    s.db.close();
  }
});

test('ClockCreepExpiresEarly: a creeping wall clock keeps the stop; it ends only when the creep ends', () => {
  const c = host(); c.susp = null;
  const s = open(c, ':memory:', { horizonMs: 31 * MIN });
  round(s); submit(s, 'creep');
  for (let t = 0; t < 30 * MIN; t += 20 * SEC) {
    pass(c, 20 * SEC); c.wall += 1.5 * SEC; round(s);
    assert.notEqual(row(s).state, 'draining', `recovered while creeping at ${t / SEC} s`);
  }
  assert.equal(envelope(s, 'creep').state, 'open');
  endsByItself(s, c, 'wall_ahead_elapsed');
  s.db.close();
});

test('a clock that the evidence contradicts keeps the stop until the operator acts', () => {
  for (const [reason, upset] of [
    ['wall_stepped_ahead', c => { c.wall += DAY; }],
    ['wall_behind_elapsed', c => { pass(c, MIN); c.wall -= 10 * SEC; }],
    ['suspend_clock_unreadable', c => { c.wall += HOUR; c.susp = NaN; }],
    ['elapsed_rollback', c => { c.mono -= 15 * MIN; }],
  ]) {
    const c = host(), file = newFile();
    let s = open(c, file);
    round(s); s.db.close(); upset(c); s = open(c, file);
    for (let t = 0; t < 10 * MIN; t += 20 * SEC) { round(s); pass(c, 20 * SEC); }
    assert.deepEqual([row(s).state, row(s).reason], ['unverified', reason]);
    assert.equal(s.settlement.status().clock.recovery_action, 'dalan settlement attest-clock');
    assert.equal(s.settlement.attestClock('test').status, 'draining');
    assert.equal(row(s).reason, 'attested:test');
    round(s);
    assert.equal(row(s).state, 'verified');
    s.db.close();
  }
  // A host that has the suspend clock but cannot read it keeps the stop: a new reference would lose its step protection.
  const c = host(), file = newFile();
  let s = open(c, file);
  round(s); s.db.close(); reboot(c, MIN); c.susp = NaN; s = open(c, file);
  for (let t = 0; t < 5 * MIN; t += ROUND) { round(s); pass(c, ROUND); }
  assert.equal(row(s).state, 'unverified');
  c.susp = 400_000; pass(c, ROUND); round(s);
  assert.equal(row(s).state, 'verified');
  assert.equal(row(s).anchor_susp_ms, c.susp);
  s.db.close();
});

test('status and the owner alert say that the stop ends by itself', () => {
  const c = host(), file = newFile();
  let s = open(c, file);
  round(s); s.db.close(); reboot(c, MIN); s = open(c, file); round(s);
  assert.match(s.settlement.status().clock.recovery_action, /^Wait: .*ends by itself/);
  assert.match(s.settlement.pendingIncidentNotices().find(p => p.kind === 'clock').message, /ends by itself after about a minute.*attest-clock/);
  s.db.close();
});

// The row that 0.9.96 leaves: the reason, the steady sample of its first stopped round, and an open, escalated incident.
for (const reason of ['boot_changed', 'elapsed_uncertainty_exceeded'])
  for (const [ago, ms] of [['one hour', HOUR], ['five days', 5 * DAY]])
    test(`a database that 0.9.96 stopped ${ago} ago (${reason}) opens and recovers`, () => {
      const c = host(), file = newFile();
      let s = open(c, file);
      round(s);
      if (reason === 'elapsed_uncertainty_exceeded') { pass(c, 599_900 * SEC); round(s); submit(s, 'old'); pass(c, 200 * SEC); }
      else submit(s, 'old');
      const anchorBoot = row(s).anchor_boot;
      if (reason === 'boot_changed') { s.db.close(); reboot(c, 2 * MIN); s = open(c, file); }
      const stop = new Date(c.wall).toISOString();
      s.db.prepare(`INSERT INTO settlement_incidents(incident_id,kind,detail,opened_at,opened_boot,opened_mono_ms,noticed_at,reminded_at,escalated_at,escalation)
        VALUES('inc_0996','clock',?,?,?,?,?,?,?,'verified')`).run(reason, stop, c.boot, c.mono, stop, stop, stop);
      s.db.prepare(`UPDATE settlement_clock SET state='unverified',reason=?,since=?,steady_boot=?,steady_wall_ms=?,steady_mono_ms=?,
        restored_cutoff_ms=NULL,incident_id='inc_0996' WHERE id=1`).run(reason, stop, c.boot, c.wall, c.mono);
      s.db.close();
      pass(c, ms);
      s = open(c, file);
      assert.deepEqual([row(s).anchor_boot, s.settlement.readClock().reason], [anchorBoot, reason]);
      assert.ok(refused(() => submit(s, 'too-early')), 'the overdue job ends first');
      let waited = 0; const ended = [...round(s).ended];
      while (row(s).state !== 'verified') { assert.ok(waited <= W4_CLOCK_REQUALIFY_MS + 4 * ROUND); pass(c, ROUND); waited += ROUND; ended.push(...round(s).ended); }
      assert.deepEqual(ended, ['old']);
      assert.equal(openIncidents(s).length, 0, 'the incident of 0.9.96 closed');
      takesWork(s, 'after');
      s.db.close();
    });

// A computer that restarts with its clock set far ahead must not make a running job look over. Nothing on the host can
// tell that from a computer that was really off so long, so in both cases the job stays reserved for one lease from the
// start. `boot` false: a host without a boot id (a Mac), where a lease is judged by the wall clock after every start.
const AHEAD = 2 * DAY, LONG = { horizonMs: 40 * DAY };
const first = (s, id, ...more) => s.claim(id, 'first', 'local-principal', 8, null, 'dot', `run-${id}`, HOUR, null, null, null, ...more);
const calls = (s, id, claimId) => refusal(() => { s.assertClaim(id, claimId); s.refreshClaimActivity(id, claimId); });
const restart = (s, c, file, jump, boot, more) => { s.db.close(); reboot(c, jump); if (!boot) c.boot = undefined; return open(c, file, LONG, more); };
// Minutes from now until another worker gets the job by its id; the sweep runs as in the service. `at` runs once a round.
function secondGets(s, c, id, at = () => {}) {
  for (let t = 0; t <= 3 * HOUR;) {
    at(t); round(s); s.sweepStaleLeases();
    if (!refusal(() => s.claim(id, 'second', 'other-subject', 8))) return t / MIN;
    const step = t < 5 * MIN ? 20 * SEC : 5 * MIN; // short rounds only while the clock is not confirmed
    pass(c, step); t += step;
  }
  return Infinity;
}
for (const boot of [true, false]) {
  const on = boot ? '' : ' on a host without a boot id';
  const start = (limits = {}) => {
    const c = host(), file = newFile(); if (!boot) c.boot = undefined;
    const s = open(c, file, LONG); Object.assign(s.limits, limits); round(s);
    return { c, file, s };
  };
  test(`a clock far ahead after a restart gives no job to a second worker while the first may work${on}`, () => {
    for (const returns of [true, false]) {
      let { c, file, s } = start();
      submit(s, 'job'); submit(s, 'new'); const held = first(s, 'job').claim_id;
      pass(c, MIN); round(s); s = restart(s, c, file, AHEAD, boot);
      assert.equal(refusal(() => s.assertClaim('job', held)), null, 'the first worker goes on at once');
      let newJob = null;
      const got = secondGets(s, c, 'job', t => {
        if (returns && t === 30 * MIN) assert.equal(calls(s, 'job', held), null);
        if (newJob === null && !refusal(() => claim(s, 'new'))) newJob = t;
      });
      assert.ok(newJob !== null && newJob <= W4_CLOCK_REQUALIFY_MS + MIN, `other work waited ${newJob / MIN} minutes`);
      assert.equal(got, returns ? 90 : 60, 'one lease from the start, or from the last call of the first worker');
      assert.equal(refusal(() => s.assertClaim('job', held))?.message.includes('claim'), true, 'the first worker lost the job');
      s.db.close();
    }
  });
  test(`the other limits of a run survive a clock far ahead after a restart${on}`, () => {
    for (const [name, limits, timeout, minutes] of [
      ['its own run time', {}, 30 * MIN, 30],
      ['the run cap of its worker', { workerRunCapMs: { dot: 40 * MIN } }, null, 40],
      ['the start window of its worker', { workerStartWindowMs: { dot: 5 * MIN } }, null, 5],
      ['a shorter hold after a start', { workerPostStartHoldMs: { dot: 10 * MIN } }, null, 10],
    ]) {
      let { c, file, s } = start(limits);
      submit(s, 'job'); const held = first(s, 'job', timeout).claim_id, set = s.limits;
      pass(c, MIN); round(s); s = restart(s, c, file, AHEAD, boot, { limits: set });
      if (timeout || limits.workerRunCapMs) assert.equal(calls(s, 'job', held), null, name);
      assert.equal(refusal(() => s.assertClaim('job', held)), null, name);
      assert.equal(secondGets(s, c, 'job'), minutes, name);
      s.db.close();
    }
  });
  test(`a lease written under a wrong clock does not hold the job after the clock is right again${on}`, () => {
    let { c, file, s } = start();
    submit(s, 'job'); const held = first(s, 'job').claim_id;
    pass(c, MIN); round(s); s = restart(s, c, file, AHEAD, boot);
    assert.equal(calls(s, 'job', held), null);
    s = restart(s, c, file, MIN - AHEAD, boot);
    assert.equal(secondGets(s, c, 'job'), 60);
    s.db.close();
  });
}
