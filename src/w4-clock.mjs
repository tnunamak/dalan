// W4 authority clock, incident service and version-skew pause on the running bridge (v3 W4.1 "Use a qualified
// authority time interval", "Repair ownership and version skew", "Service watchdog, admission and readback").
//
// An authority interval follows a fixed UTC reference plus same-boot monotonic elapsed time. The current
// wall sample can veto the relation (cumulative drift/step bounds); it cannot by itself advance or
// delay a deadline. A reboot or unexplained suspend/step freezes new rights. A same-boot suspend-inclusive
// witness explains a gap, and the recovered center then comes from elapsed evidence. A reference that is lost or
// too old (SELF_RECOVERING) is replaced after a steady window, as an operator attestation would replace it. A wall
// clock that the evidence contradicts keeps the stop until it is corrected or an operator attests.
// The same monotonic clock is the separate elapsed monitor for incident service (acknowledgement and escalation). It
// never supplies expiry authority. An incident opened under another boot, or on a Store with no elapsed witness, has
// no verified monitor: it is reported as settlement_monitor_unverified / clock_monitor_unverified and escalated at
// once without asserting an elapsed time.
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { CLOCK_TOLERANCE_MS } from './allocator-holds.mjs';
import { refusalText } from './requester-advice.mjs';

// v3-silent defaults (reported to the amendment owner). Illustrative, not measured.
// Allowed absolute step between wall time and the elapsed anchor: the W1 trusted-time tolerance, so the bridge has one value.
export const W4_CLOCK_STEP_MS = CLOCK_TOLERANCE_MS;
// Cumulative rate allowance. On Linux wall and monotonic time share NTP frequency slewing, so only steps and suspend move
// them apart; 100 ppm also covers platforms whose monotonic clock is not slewed (macOS slews at most 500 ppm, briefly).
export const W4_CLOCK_DRIFT_PPM = 100;
// Do not present an indefinitely ageing estimate as a qualified interval.
export const W4_CLOCK_MAX_GROWTH_MS = 60_000;
// A broken relation is trusted again only after wall and elapsed time agree for this long (catches an NTP step that
// lands seconds after boot or resume).
export const W4_CLOCK_REQUALIFY_MS = 60_000;
// How often a drain that finds nothing to do still saves its clock and its receipt.
export const W4_QUIET_SAVE_MS = 10 * 60_000;
// The old reference is gone or too old, but nothing shows that the wall clock is wrong: a steady window ends the stop.
const SELF_RECOVERING = new Set(['boot_changed', 'wall_ahead_elapsed', 'elapsed_uncertainty_exceeded', 'anchor_missing']);
// The attest command refuses these too: a reading or the stored high-water must be repaired first.
const NOT_ATTESTABLE = new Set(['clock_sample_unreadable', 'wall_unreadable', 'high_water_unreadable', 'boot_identity_unavailable']);
// What ends a stop with this reason: 'wait' (it ends by itself), 'attest' (the command can help) or 'repair'.
export const clockStopRemedy = reason => SELF_RECOVERING.has(reason) || reason === 'suspend_explained' ? 'wait'
  : NOT_ATTESTABLE.has(reason) ? 'repair' : 'attest';

// Whether a refused send or claim can go through by itself: the bridge watches the clock for a steady minute after a sleep or a
// restart, ends what became due meanwhile, or has not yet run its first round. A drain that reports an error does not pass.
export function passingStop(error) {
  if (error?.request_certainty === 'unconfirmed') return false;
  const reason = /\bclock_unverified: [^(]*\(([a-z_]+)\)/.exec(error?.message)?.[1];
  if (reason) return reason === 'overdue_draining' || clockStopRemedy(reason) === 'wait';
  return /\bsettlement_service_unverified\b/.test(error?.message) && !error.message.includes('last drain error');
}
export const SEND_WAIT_MS = 90_000;
export const SEND_WAIT_NOTICE = 'Dalan checks the clock first. It does this after the computer slept or restarted, and it can take about a minute. The job is not sent yet; it is sent when that is done.';
// Sends a job, and sends the same request again while the bridge refuses it for such a stop. The bridge refuses before it
// stores anything, and it answers a request ID that it already holds with that job, so this never makes a second job. The
// guard itself stays as it is: only the sender waits. After SEND_WAIT_MS the last refusal is the answer.
export async function sendAfterClockStop(send, { tell = () => {}, now = () => performance.now(), pause = delay } = {}) {
  const giveUp = now() + SEND_WAIT_MS;
  for (let told = false; ; await pause(2000)) {
    try { return await send(); }
    catch (error) {
      if (!passingStop(error) || now() >= giveUp) throw error;
      if (!told) tell(SEND_WAIT_NOTICE);
      told = true;
    }
  }
}
// v3 W4.1 "5m acknowledgement and 15m escalation are illustrative only".
export const W4_INCIDENT_ACK_MS = 5 * 60_000;
export const W4_INCIDENT_ESCALATE_MS = 15 * 60_000;
// Future-kind or future-version faults before the profile is marked version-unverified (v3 "qualified finite burst limit").
export const W4_VERSION_SKEW_BURST = 4;

// Incident kinds: a settlement fault, the authority clock, version skew, and the drain service itself (v3:334, v3:357
// DrainLoopSilentDeath: a drain that stops verifying is a monitored failure, not only a log line).
const incidentTable = name => `CREATE TABLE IF NOT EXISTS ${name}(
  incident_id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('fault','clock','version','service')), detail TEXT,
  opened_at TEXT NOT NULL, opened_boot TEXT, opened_mono_ms REAL,
  noticed_at TEXT, reminded_at TEXT, escalated_at TEXT, escalation TEXT,
  acked_at TEXT, acked_by TEXT, closed_at TEXT
)`;
const schema = `
CREATE TABLE IF NOT EXISTS settlement_clock(
  id INTEGER PRIMARY KEY CHECK(id=1),
  state TEXT NOT NULL CHECK(state IN ('verified','draining','unverified')), reason TEXT, since TEXT,
  anchor_boot TEXT, anchor_wall_ms INTEGER, anchor_mono_ms REAL, anchor_susp_ms REAL, anchor_drift_ms REAL NOT NULL DEFAULT 0,
  high_water_ms INTEGER NOT NULL,
  steady_boot TEXT, steady_wall_ms INTEGER, steady_mono_ms REAL,
  restored_cutoff_ms INTEGER, incident_id TEXT
);
CREATE TABLE IF NOT EXISTS settlement_profile(
  id INTEGER PRIMARY KEY CHECK(id=1),
  version_state TEXT NOT NULL CHECK(version_state IN ('verified','version_unverified')), since TEXT,
  skew_base_seq INTEGER NOT NULL DEFAULT 0, incident_id TEXT
);
${incidentTable('settlement_incidents')};`;

export function migrateSettlementClock(db) {
  db.exec(schema);
  // M-500: the suspend-inclusive anchor reading. NULL on rows written before it, or without the clock: the fallback rule.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('settlement_clock') WHERE name='anchor_susp_ms'").get()) db.exec('ALTER TABLE settlement_clock ADD COLUMN anchor_susp_ms REAL');
  if (!db.prepare("SELECT 1 FROM pragma_table_info('settlement_clock') WHERE name='anchor_drift_ms'").get()) db.exec('ALTER TABLE settlement_clock ADD COLUMN anchor_drift_ms REAL NOT NULL DEFAULT 0');
  // M-066: a table written before the service kind keeps its rows; SQLite cannot widen a CHECK in place.
  const incidents = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='settlement_incidents'").get().sql;
  if (!incidents.includes("'service'")) {
    db.exec('SAVEPOINT settlement_incident_kinds');
    try {
      db.exec(`${incidentTable('settlement_incidents_next')};
        INSERT INTO settlement_incidents_next SELECT incident_id,kind,detail,opened_at,opened_boot,opened_mono_ms,noticed_at,reminded_at,
          escalated_at,escalation,acked_at,acked_by,closed_at FROM settlement_incidents;
        DROP TABLE settlement_incidents; ALTER TABLE settlement_incidents_next RENAME TO settlement_incidents;
        RELEASE settlement_incident_kinds`);
    } catch (error) { db.exec('ROLLBACK TO settlement_incident_kinds; RELEASE settlement_incident_kinds'); throw error; }
  }
  db.prepare("INSERT OR IGNORE INTO settlement_profile(id,version_state,skew_base_seq) VALUES(1,'verified',0)").run();
}

// XNU publishes this kernel-generated per-boot identity as a read-only string.
function darwinBootIdentity(sysctl) {
  try {
    const raw = sysctl('/usr/sbin/sysctl', ['-n','kern.bootsessionuuid'], {
      encoding:'utf8', timeout:1000, maxBuffer:256, killSignal:'SIGKILL', stdio:['ignore','pipe','pipe'],
      env:{PATH:'/usr/bin:/bin:/usr/sbin:/sbin', LANG:'C'},
    });
    if (typeof raw !== 'string' || raw.length > 38) return null;
    const uuid = raw.replace(/\r?\n$/, '').toLowerCase();
    if (uuid.length !== 36 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(uuid)) return null;
    return uuid === '00000000-0000-0000-0000-000000000000' ? null : `darwin:${uuid}`;
  } catch { return null; }
}

// Pure: the authority interval for one sample against the persisted relation. No writes.
export function evaluateClock(row, s, k) {
  if (!Number.isFinite(s.wall) || (k.witness && !Number.isFinite(s.mono)))
    return { status: 'unverified', reason: 'clock_sample_unreadable', L: row?.high_water_ms ?? -Infinity, U: Infinity };
  const env = dt => k.stepMs + Math.abs(dt) * k.driftPpm / 1e6;
  const validTime = n => Number.isFinite(n) && Math.abs(n) <= 8.64e15;
  const hw = validTime(row?.high_water_ms) ? row.high_water_ms : -Infinity;
  const uncertain = reason => ({ status: 'unverified', reason, L: hw, U: Infinity });
  if (!validTime(s.wall)) return uncertain('wall_unreadable');
  if (row && !validTime(row.high_water_ms)) return uncertain('high_water_unreadable');
  if (k.witness && s.bootUnavailable) return uncertain('boot_identity_unavailable');
  if (k.witness && (!Number.isFinite(s.mono) || !s.boot)) return uncertain('elapsed_unreadable');
  let radius = k.uncertaintyMs;
  let center = s.wall; // initial reference; also the explicit legacy no-witness simulation.
  if (row) {
    // A tolerated wall sample can differ from the reference; its qualified hull is checked below.
    if (s.wall + (k.witness ? k.uncertaintyMs + W4_CLOCK_MAX_GROWTH_MS : k.uncertaintyMs) < hw)
      return uncertain('wall_below_high_water');
    if (row.reason === 'anchor_missing') return uncertain('anchor_missing');
    if (k.witness) {
      if (!row.anchor_boot || row.anchor_boot !== s.boot) return uncertain('boot_changed');
      if (!Number.isFinite(row.anchor_mono_ms) || !validTime(row.anchor_wall_ms)) return uncertain('elapsed_unreadable');
      const dt = s.mono - row.anchor_mono_ms;
      center = Math.floor(row.anchor_wall_ms + dt);
      if (dt < 0) return uncertain('elapsed_rollback');
      const off = s.wall - center;
      if (off < -env(dt)) return uncertain('wall_behind_elapsed');
      if (off > env(dt)) return uncertain(stepOrSuspend(row, s, env));
      const inherited = row.anchor_drift_ms ?? 0;
      if (!Number.isFinite(inherited) || inherited < 0) return uncertain('elapsed_unreadable');
      radius += inherited + dt * k.driftPpm / 1e6;
      if (Math.max(radius - k.uncertaintyMs, Math.abs(off)) > W4_CLOCK_MAX_GROWTH_MS)
        return uncertain('elapsed_uncertainty_exceeded');
      if (Math.max(center + radius, s.wall + k.uncertaintyMs) < hw) return uncertain('elapsed_below_high_water');
    }
  }
  // Keep the elapsed reference as the centre, but include both reference drift and the tolerated wall envelope.
  // Whole milliseconds, widened outward: the drift term is fractional, and every reader of the interval wants integers.
  const L = Math.floor(Math.max(Math.min(center - radius, s.wall - k.uncertaintyMs), hw));
  const U = Math.ceil(Math.max(center + radius, s.wall + k.uncertaintyMs));
  return { status: 'verified', reason: null, L, U, center };
}

// Wall time is ahead of the monotonic anchor. A suspend moves the suspend-inclusive clock with the wall clock; a step
// does not. Without a reading on both sides the gap stays ambiguous (fallback); an unreadable sample fails closed.
function stepOrSuspend(row, s, env) {
  if (!Number.isFinite(row.anchor_susp_ms)) return 'wall_ahead_elapsed';
  if (!Number.isFinite(s.susp)) return 'suspend_clock_unreadable';
  const ds = s.susp - row.anchor_susp_ms;
  if (ds < 0) return 'elapsed_rollback';
  const off = s.wall - (row.anchor_wall_ms + ds);
  return off > env(ds) ? 'wall_stepped_ahead' : off < -env(ds) ? 'wall_behind_elapsed' : 'suspend_explained';
}

export function createSettlementClock(store, { uncertaintyMs, elapsedWitness = true, platform = process.platform, sysctl = execFileSync } = {}) {
  const db = store.db;
  migrateSettlementClock(db);
  // W4 only: don't use this evidence to change the Store's lease clock, or
  // infer suspend equivalence. Missing Darwin evidence must not arm a fresh
  // per-process relation. Other platforms retain their existing fallback.
  const nativeDarwin = elapsedWitness && platform === 'darwin';
  const nativeBoot = nativeDarwin && !store.leaseBootId ? darwinBootIdentity(sysctl) : null;
  const processBoot = nativeDarwin ? null : `proc:${randomUUID()}`;
  const k = { uncertaintyMs, stepMs: W4_CLOCK_STEP_MS, driftPpm: W4_CLOCK_DRIFT_PPM, witness: elapsedWitness };
  const suspendNow = store.suspendNow ?? null;
  const sample = () => {
    const boot = store.leaseBootId ?? (nativeDarwin ? nativeBoot : processBoot);
    const bootUnavailable = nativeDarwin && !boot;
    try { return { wall: Math.floor(store.wallClockNow()), mono: store.monotonicNow(), susp: suspendNow ? suspendNow() : NaN, boot, bootUnavailable }; }
    catch { return { wall: NaN, mono: NaN, susp: NaN, boot, bootUnavailable }; }
  };
  const susp = s => Number.isFinite(s.susp) ? s.susp : null;
  const monitors = (s,r) => elapsedWitness && !!s.boot && r.opened_boot === s.boot &&
    Number.isFinite(r.opened_mono_ms) && Number.isFinite(s.mono) && s.mono >= r.opened_mono_ms;
  const stored = () => db.prepare('SELECT * FROM settlement_clock WHERE id=1').get();
  // The high-water that quiet rounds moved in memory only (see advanceInTransaction). Every reader sees the later of the two.
  let heldHighWater = -Infinity, savedAt = -Infinity;
  const get = () => {
    const row = stored();
    if (row && heldHighWater > row.high_water_ms) row.high_water_ms = heldHighWater;
    return row;
  };
  // Call in the transaction that records a new obligation, before it: from then on a reboot must find the exact high-water.
  function saveHighWaterInTransaction() {
    if (heldHighWater > (stored()?.high_water_ms ?? Infinity))
      db.prepare('UPDATE settlement_clock SET high_water_ms=? WHERE id=1').run(heldHighWater);
  }
  const profile = () => db.prepare('SELECT * FROM settlement_profile WHERE id=1').get();
  const early = { count: 0, last: null };

  function openIncidentInTransaction(kind, detail, incidentId = `inc_${randomUUID()}`) {
    const s = sample();
    db.prepare(`INSERT OR IGNORE INTO settlement_incidents(incident_id,kind,detail,opened_at,opened_boot,opened_mono_ms)
      VALUES(?,?,?,?,?,?)`).run(incidentId, kind, detail ?? null, store.stamp(), elapsedWitness ? s.boot : null, elapsedWitness ? s.mono : null);
    return incidentId;
  }
  const closeIncident = id => { if (id) db.prepare('UPDATE settlement_incidents SET closed_at=? WHERE incident_id=? AND closed_at IS NULL').run(store.stamp(), id); };

  // Failed samples cannot date an incident. Record the last proved lower bound as its earliest
  // possible time, with no elapsed monitor. Never fabricate an incident/anchor on a new Store.
  let unreadablePending = false;
  function persistUnreadable({ retryOnRollback = true } = {}) {
    const row = get();
    if (!row) { unreadablePending = false; return; }
    if (db.isTransaction) {
      // A refused grant rolls back the caller's writes. Keep this observed clock fault independently.
      if (retryOnRollback) store.afterRollback(() => {
        if (unreadablePending) store.inTransaction(() => persistUnreadable({ retryOnRollback: false }));
      });
      store.afterCommit(() => { unreadablePending = false; });
    }
    if (row.state !== 'unverified' || row.reason !== 'clock_sample_unreadable') {
      const at = new Date(row.high_water_ms).toISOString();
      const incident = row.incident_id ?? `inc_${randomUUID()}`;
      db.prepare(`INSERT OR IGNORE INTO settlement_incidents(incident_id,kind,detail,opened_at)
        VALUES(?,'clock','clock_sample_unreadable',?)`).run(incident,at);
      db.prepare(`UPDATE settlement_clock SET state='unverified',reason='clock_sample_unreadable',since=?,high_water_ms=?,
        steady_boot=NULL,steady_wall_ms=NULL,steady_mono_ms=NULL,restored_cutoff_ms=NULL,incident_id=? WHERE id=1`)
        .run(row.state === 'unverified' ? row.since : at,row.high_water_ms,incident);
    }
  }

  // The attest rule for both ways back: trusted time never moves below the protected high-water.
  const belowHighWater = (row, s) => s.wall + uncertaintyMs < row.high_water_ms;
  // The one write for both ways back (operator attestation, steady window): a new reference at this sample. Overdue work
  // drains before new grants, and the round that proves it drained closes the incident.
  function reanchorInTransaction(row, s, reason, incident) {
    const L = Math.max(s.wall - uncertaintyMs, row.high_water_ms);
    db.prepare(`UPDATE settlement_clock SET state='draining',reason=?,since=?,anchor_boot=?,anchor_wall_ms=?,anchor_mono_ms=?,anchor_susp_ms=?,anchor_drift_ms=0,high_water_ms=?,
      steady_boot=NULL,steady_wall_ms=NULL,steady_mono_ms=NULL,restored_cutoff_ms=?,incident_id=? WHERE id=1`)
      .run(reason, store.stamp(), s.boot, s.wall, s.mono, susp(s), L, L, incident);
    return L;
  }

  // The persisted state combined with a live sample: a live break refuses at once even before a drain round records it.
  function read() {
    let row = get();
    const s = sample(), v = evaluateClock(row, s, k);
    if (row && v.reason === 'clock_sample_unreadable') unreadablePending = true;
    if (unreadablePending) {
      try { store.inTransaction(persistUnreadable); row = get(); }
      catch { return { status:'unverified', reason:'clock_sample_unreadable', L:row?.high_water_ms??-Infinity,U:Infinity }; }
    }
    if (v.status === 'unverified') return v;
    if (row && row.state !== 'verified') {
      // Persisted unverified with a live sample that again fits the anchor: still frozen until the drain records it.
      return { status: row.state, reason: row.state === 'draining' ? 'overdue_draining' : row.reason, L: row.state === 'draining' ? v.L : row.high_water_ms, U: row.state === 'draining' ? v.U : Infinity };
    }
    return { ...v, wall: s.wall };
  }

  // Once per drain round, inside its transaction: record transitions, advance the high-water, return the interval.
  // `quiet`: nothing is open that a deadline could end. Then a round that only moves the high-water keeps it in memory and saves
  // it every W4_QUIET_SAVE_MS. In the same boot a restart finds the time again from the anchor; after a reboot the saved
  // high-water may be that much older, and there is no obligation that an earlier time could extend.
  function advanceInTransaction({ quiet = false } = {}) {
    let row = get();
    const s = sample(), v = evaluateClock(row, s, k);
    if (row && v.reason === 'clock_sample_unreadable') unreadablePending = true;
    if (unreadablePending) { persistUnreadable(); row = get(); }
    if (v.reason === 'clock_sample_unreadable') return v;
    const now = store.stamp();
    if (!row) {
      const initial=evaluateClock(null,s,k);
      if(initial.status!=='verified')return initial;
      const L = initial.L;
      db.prepare(`INSERT INTO settlement_clock(id,state,since,anchor_boot,anchor_wall_ms,anchor_mono_ms,anchor_susp_ms,high_water_ms)
        VALUES(1,'verified',?,?,?,?,?,?)`).run(now, s.boot, s.wall, s.mono, susp(s), L);
      return { status: 'verified', reason: null, L, U: s.wall + uncertaintyMs };
    }
    const hw = Math.max(row.high_water_ms, Math.floor(v.L));
    if (v.status === 'verified') {
      // A rollback below the high-water that has caught up again: the anchor still fits, drain before reopening.
      const state = row.state === 'unverified' ? 'draining' : row.state;
      if (quiet && state === 'verified' && row.reason === null && s.mono - savedAt >= 0 && s.mono - savedAt < W4_QUIET_SAVE_MS) {
        heldHighWater = hw;
        return { ...v, L: hw };
      }
      savedAt = s.mono;
      db.prepare(`UPDATE settlement_clock SET state=?,reason=?,since=?,high_water_ms=?,
        steady_boot=NULL,steady_wall_ms=NULL,steady_mono_ms=NULL,restored_cutoff_ms=? WHERE id=1`)
        .run(state, state === 'verified' ? null : row.reason, state === row.state ? row.since : now, hw,
          state === 'draining' ? (row.state === 'draining' ? row.restored_cutoff_ms : hw) : null);
      return state === 'verified' ? { ...v, L: hw } : { status: 'draining', reason: 'overdue_draining', L: hw, U: v.U };
    }
    let incident = row.incident_id;
    if (!incident) incident = openIncidentInTransaction('clock', v.reason);
    // Steady means drift only: no step allowance, or a creep under the step size would pass every window and ratchet L
    // (ClockCreepExpiresEarly). The 2 ms covers the whole-millisecond wall sample read just before the elapsed one.
    let steady = { boot: row.steady_boot, wall: row.steady_wall_ms, mono: row.steady_mono_ms };
    const fits = steady.boot === s.boot && Number.isFinite(steady.mono) && s.mono >= steady.mono &&
      Math.abs((s.wall - steady.wall) - (s.mono - steady.mono)) <= 2 + (s.mono - steady.mono) * k.driftPpm / 1e6;
    if (!fits) steady = { boot: s.boot, wall: s.wall, mono: s.mono };
    const steadyWindow = fits && s.mono - steady.mono >= W4_CLOCK_REQUALIFY_MS;
    let reason = v.reason;
    if (v.reason === 'suspend_explained' && steadyWindow) {
      const ds = s.susp - row.anchor_susp_ms;
      const center = Math.floor(row.anchor_wall_ms + ds);
      const growth = row.anchor_drift_ms + ds * k.driftPpm / 1e6;
      const radius = uncertaintyMs + growth;
      const lower = Math.min(center - radius, s.wall - uncertaintyMs);
      const upper = Math.max(center + radius, s.wall + uncertaintyMs);
      if (Math.max(growth, Math.abs(s.wall - center)) > W4_CLOCK_MAX_GROWTH_MS) reason = 'elapsed_uncertainty_exceeded';
      else if (upper < hw) reason = 'elapsed_below_high_water';
      else {
        const L = Math.max(lower, hw);
        db.prepare(`UPDATE settlement_clock SET state='draining',reason=?,since=?,anchor_boot=?,anchor_wall_ms=?,anchor_mono_ms=?,anchor_susp_ms=?,anchor_drift_ms=?,
          high_water_ms=?,steady_boot=NULL,steady_wall_ms=NULL,steady_mono_ms=NULL,restored_cutoff_ms=?,incident_id=? WHERE id=1`)
          .run(v.reason, now, s.boot, center, s.mono, susp(s), growth, Math.floor(L), Math.floor(L), incident);
        return { status: 'draining', reason: 'overdue_draining', L, U: upper };
      }
      // Persist the refusal and associate it with this incident, even if a steady sample was read.
      db.prepare("UPDATE settlement_incidents SET detail=? WHERE incident_id=?").run(reason, incident);
    }
    // A host that has the suspend-inclusive clock must read it here, or the new reference would lose its step protection.
    if (steadyWindow && SELF_RECOVERING.has(reason) && !belowHighWater(row, s) && (!suspendNow || Number.isFinite(s.susp))) {
      const L = reanchorInTransaction(row, s, `automatic:${reason}`, incident);
      return { status: 'draining', reason: 'overdue_draining', L, U: s.wall + uncertaintyMs };
    }
    db.prepare(`UPDATE settlement_clock SET state='unverified',reason=?,since=?,high_water_ms=?,
      steady_boot=?,steady_wall_ms=?,steady_mono_ms=?,restored_cutoff_ms=NULL,incident_id=? WHERE id=1`)
      .run(reason, row.state === 'unverified' ? row.since : now, row.high_water_ms, steady.boot, steady.wall, steady.mono, incident);
    return { status: 'unverified', reason, L: v.L, U: Infinity };
  }

  // After the round's due index is read: rights reopen only once the overdue cohort is drained (v3 "original overdue work drained").
  function afterRoundInTransaction({ cutoff, empty }) {
    const row = get();
    if (row?.state !== 'draining' || !empty || cutoff < row.restored_cutoff_ms) return;
    db.prepare("UPDATE settlement_clock SET state='verified',reason=NULL,since=?,restored_cutoff_ms=NULL,incident_id=NULL WHERE id=1").run(store.stamp());
    closeIncident(row.incident_id);
  }

  // Grant gate for one deadline d. Never accept a new right unless U < d; L >= d means d is reached (equality is past).
  // L < d <= U is an early gate refusal, not expiry.
  function refuseUnverified(v, what) {
    if (v.status !== 'verified') {
      throw Object.assign(new Error(refusalText('clock_unverified', v.status === 'draining'
        ? `The bridge clock was re-verified (overdue_draining) and overdue jobs are still being ended, so it ${what}. This is an early gate refusal, not expiry; no deadline moved.`
        : `The bridge cannot bound the current time (${v.reason}), so it ${what}. This is an early gate refusal, not expiry; no deadline moved.`)),
      { code: 'clock_unverified', reason: v.reason, gate: 'early_refusal' });
    }
  }
  function assertGrant(d, what) {
    const v = read();
    refuseUnverified(v, what);
    if (d != null && !(v.U < d)) {
      const reached = v.L >= d;
      if (!reached) { early.count++; early.last = { at: store.stamp(), due_at: new Date(d).toISOString() }; }
      return { reached, L: v.L, U: v.U };
    }
    return null;
  }

  // The page for one pending notice: incident id, kind and class only, never job content. A missing monitor asserts no time.
  function noticeText(r) {
    const what = r.kind === 'clock' ? `clock_unverified (${r.detail}): the bridge grants no new right until its clock is verified again`
      : r.kind === 'version' ? `settlement_version_unverified (${r.detail}): new intake and the deadline drain are paused`
        : r.kind === 'service' ? `settlement_service_unverified (${r.detail}): the bridge cannot show it is settling job deadlines, so it admits no new job or claim until a drain round is verified`
        : `settlement_fault (${r.detail}): one obligation is held for repair; its reservation and fences stay held`;
    const remedy = r.kind !== 'clock' ? '' : {
      wait: ' This normally ends by itself after about a minute of steady time. If it stays, check the host clock, then run `dalan settlement attest-clock`.',
      attest: ' After verifying the host clock, the operator can run `dalan settlement attest-clock`; overdue work drains before new grants.',
      repair: ' Read settlement.clock in `dalan status --json`: the bridge needs a readable clock before it can continue.',
    }[clockStopRemedy(r.detail)];
    const ack = `Acknowledge with \`dalan settlement ack ${r.incident_id}\`.`;
    if (r.stage === 'notice') return { title: 'Dalan attention', message: `${what}. Incident ${r.incident_id}. ${ack}${remedy}`, key: `alert:settlement_incident:${r.incident_id}:notice` };
    if (r.stage === 'reminder') return { title: 'Dalan attention', message: `Unacknowledged ${what}. Incident ${r.incident_id}, open ${Math.round(r.age_ms / 60_000)} min. ${ack}${remedy}`, key: `alert:settlement_incident:${r.incident_id}:reminder` };
    const when = r.monitor === 'verified' ? `unacknowledged for ${Math.round(r.age_ms / 60_000)} min` : `${r.monitor}: the bridge cannot measure how long it has been open`;
    return { title: 'Dalan escalation', message: `Backup escalation: ${what}. Incident ${r.incident_id}, ${when}. ${ack}${remedy}`, key: `alert:settlement_incident:${r.incident_id}:escalation` };
  }

  function admissionTime(what) {
    const v = read();
    refuseUnverified(v, what);
    return v.center;
  }

  return {
    read, advanceInTransaction, saveHighWaterInTransaction, afterRoundInTransaction, assertGrant, admissionTime, admissionWall: admissionTime,
    holdMissingAnchor(highWater) {
      store.transaction(() => {
        if (get()) return;
        const id = openIncidentInTransaction('clock', 'anchor_missing');
        db.prepare("INSERT INTO settlement_clock(id,state,reason,since,high_water_ms,incident_id) VALUES(1,'unverified','anchor_missing',?,?,?)")
          .run(store.stamp(), highWater, id);
      });
    },
    hasAnchor:()=>!!get(), openIncidentInTransaction,
    // Operator attestation: re-anchor at the current wall time. Refused below the high-water (no time reset).
    attest(by = 'operator') {
      return store.transaction(() => {
        const row = get(), s = sample();
        if (s.bootUnavailable) refuseUnverified({status:'unverified',reason:'boot_identity_unavailable'}, 'cannot re-anchor');
        if (!row) return { status:'unarmed' };
        if (evaluateClock(row, s, k).reason === 'clock_sample_unreadable') {
          unreadablePending = true;
          persistUnreadable();
          throw Object.assign(new Error('Cannot attest an unreadable clock sample.'), { code:'clock_unverified' });
        }
        if (row.state === 'verified' && evaluateClock(row, s, k).status === 'verified') return { status:'verified' };
        if (Math.abs(row.high_water_ms) > 8.64e15 || !Number.isFinite(row.high_water_ms)) {
          refuseUnverified({ status:'unverified',reason:'high_water_unreadable' }, 'cannot re-anchor');
        }
        if (!Number.isFinite(s.wall) || (elapsedWitness && (!Number.isFinite(s.mono) || !s.boot))) {
          refuseUnverified({ status:'unverified',reason:'elapsed_or_wall_unreadable' }, 'cannot re-anchor');
        }
        if (belowHighWater(row, s)) {
          throw Object.assign(new Error(`clock_unverified: Wall time ${new Date(s.wall).toISOString()} is below the protected high-water ${new Date(row.high_water_ms).toISOString()}; the bridge never moves trusted time back. Correct the host clock, then run \`dalan settlement attest-clock\` again.`), { code: 'clock_unverified' });
        }
        const L = reanchorInTransaction(row, s, `attested:${by}`, row.incident_id);
        return { status: 'draining', restored_cutoff: new Date(L).toISOString() };
      });
    },
    // ---- version skew (v3 "future-kind/generation faults reach the profile's qualified finite burst limit") ----
    versionPaused() { return profile().version_state === 'version_unverified'; },
    // Called after each future-kind/version fault is committed (drain and lazy settle), so the pause takes effect at the
    // fault that reaches the limit. Faults count in the order they were recorded (settlement_faults.ordinal) after the
    // last reconcile point (skew_base_seq holds that ordinal), not by envelope seq: a row admitted earlier can fault later.
    noteSkewInTransaction() {
      const p = profile();
      if (p.version_state !== 'verified') return false;
      const n = db.prepare("SELECT count(*) n FROM settlement_faults WHERE repair_class='kind_unsupported' AND ordinal>?").get(p.skew_base_seq).n;
      if (n < W4_VERSION_SKEW_BURST) return false;
      const id = openIncidentInTransaction('version', `${n} future-kind or future-version settlement rows`);
      db.prepare("UPDATE settlement_profile SET version_state='version_unverified',since=?,incident_id=? WHERE id=1").run(store.stamp(), id);
      return true;
    },
    reconcileVersion(by = 'operator') {
      return store.transaction(() => {
        const p = profile();
        if (p.version_state === 'verified') return { status: 'verified' };
        const base = db.prepare('SELECT coalesce(max(ordinal),0) m FROM settlement_faults').get().m;
        db.prepare("UPDATE settlement_profile SET version_state='verified',since=?,skew_base_seq=?,incident_id=NULL WHERE id=1").run(store.stamp(), base);
        db.prepare('UPDATE settlement_incidents SET acked_at=coalesce(acked_at,?),acked_by=coalesce(acked_by,?),closed_at=? WHERE incident_id=?').run(store.stamp(), by, store.stamp(), p.incident_id);
        return { status: 'verified' };
      });
    },
    // ---- drain service (v3:334: record the interval; the operator acknowledges, repairs or escalates) ----
    // Called after each drain attempt. Opens one service incident when the gate is held and none is open; a verified
    // round with the gate qualified again closes it. Writes only on a change, so a steady state costs one read.
    noteService({ held, restored, detail }) {
      const open = () => db.prepare("SELECT incident_id FROM settlement_incidents WHERE kind='service' AND closed_at IS NULL ORDER BY opened_at LIMIT 1").get();
      if (held && !open()) return store.transaction(() => open()?.incident_id ?? openIncidentInTransaction('service', detail));
      if (restored && open()) store.transaction(() => { let row; while ((row = open())) closeIncident(row.incident_id); });
      return held ? open()?.incident_id ?? null : null;
    },
    // ---- incident service ----
    acknowledge(incidentId, by = 'operator') {
      return store.transaction(() => {
        const row = db.prepare('SELECT * FROM settlement_incidents WHERE incident_id=?').get(incidentId);
        if (!row) throw Object.assign(new Error('settlement_incident_not_found: no settlement incident has this id. Run `dalan status --json` and read settlement.incidents.'), { code: 'settlement_incident_not_found' });
        if (!row.acked_at) db.prepare('UPDATE settlement_incidents SET acked_at=?,acked_by=? WHERE incident_id=?').run(store.stamp(), by, incidentId);
        // Acknowledgement never releases the reservation, the fence or the held row.
        return { incident_id: incidentId, kind: row.kind, acknowledged_at: row.acked_at ?? store.stamp(), charge: 'retained' };
      });
    },
    // Every open incident whose next notice is due: the first notice (clock and version; faults have their own first
    // alert), the acknowledgement reminder, then the backup escalation. A missing monitor escalates at once.
    pendingNotices() {
      const s = sample(), out = [];
      // No oldest-N cap: already-escalated incidents awaiting an ack must not starve later ones of their
      // reminder/escalation. Select every incident with a stage still pending; age decides due-ness below.
      for (const r of db.prepare(`SELECT * FROM settlement_incidents WHERE closed_at IS NULL AND acked_at IS NULL
        AND (escalated_at IS NULL OR (kind <> 'fault' AND noticed_at IS NULL)) ORDER BY opened_at`).all()) {
        const verified = monitors(s,r);
        const age = verified ? s.mono - r.opened_mono_ms : null;
        const missing = r.kind === 'clock' ? 'clock_monitor_unverified' : 'settlement_monitor_unverified';
        if (r.kind !== 'fault' && !r.noticed_at) out.push({ ...r, stage: 'notice', monitor: verified ? 'verified' : missing });
        else if (!verified && !r.escalated_at) out.push({ ...r, stage: 'escalation', monitor: missing });
        else if (verified && !r.escalated_at && age >= W4_INCIDENT_ESCALATE_MS) out.push({ ...r, stage: 'escalation', monitor: 'verified', age_ms: age });
        else if (verified && !r.reminded_at && !r.escalated_at && age >= W4_INCIDENT_ACK_MS) out.push({ ...r, stage: 'reminder', monitor: 'verified', age_ms: age });
      }
      return out.map(r => ({ ...r, ...noticeText(r) }));
    },
    markNotice(incidentId, stage, monitor) {
      const col = { notice: 'noticed_at', reminder: 'reminded_at', escalation: 'escalated_at' }[stage];
      if (!col) throw new Error(`settlement: unknown notice stage ${stage}`);
      db.prepare(`UPDATE settlement_incidents SET ${col}=?${stage === 'escalation' ? ',escalation=?' : ''} WHERE incident_id=? AND ${col} IS NULL`)
        .run(...(stage === 'escalation' ? [store.stamp(), monitor ?? 'verified', incidentId] : [store.stamp(), incidentId]));
    },
    status() {
      const row = get(), v = read(), p = profile(), s = sample();
      const fallback = !suspendNow || !row || !Number.isFinite(row.anchor_susp_ms);
      const incidents = db.prepare('SELECT * FROM settlement_incidents WHERE closed_at IS NULL ORDER BY opened_at LIMIT 20').all().map(r => {
        const verified = monitors(s,r);
        return { incident_id: r.incident_id, kind: r.kind, opened_at: r.opened_at, acknowledged: !!r.acked_at,
          escalated: !!r.escalated_at, monitor: verified ? 'verified' : r.kind === 'clock' ? 'clock_monitor_unverified' : 'settlement_monitor_unverified',
          ...(verified ? { age_ms: Math.round(s.mono - r.opened_mono_ms) } : {}) };
      });
      return {
        clock: { state: v.reason === 'boot_identity_unavailable' ? 'clock_unverified'
           : row ? (v.status === 'verified' ? 'verified' : v.status === 'draining' ? 'draining' : 'clock_unverified') : 'unarmed',
          ...(v.reason ? { reason: v.reason } : {}),
          lower: Number.isFinite(v.L) ? new Date(Math.floor(v.L)).toISOString() : null,
          upper: Number.isFinite(v.U) ? new Date(Math.ceil(v.U)).toISOString() : null,
          high_water: row && Number.isFinite(new Date(row.high_water_ms).getTime()) ? new Date(row.high_water_ms).toISOString() : null,
          monitor: elapsedWitness && !!s.boot && Number.isFinite(s.mono) &&
            (!row || (s.boot === row.anchor_boot && Number.isFinite(row.anchor_mono_ms) && s.mono >= row.anchor_mono_ms))
            ? 'verified' : 'clock_monitor_unverified',
          authority_source: elapsedWitness
            ? (row ? (v.status === 'unverified' ? 'elapsed_anchor_unverified' : 'same_boot_elapsed_anchor') : 'unarmed')
            : 'unwitnessed_library_clock',
          ...(v.reason === 'boot_identity_unavailable' ? { recovery_action: 'Restore access to the native boot identity and restart Dalan.' }
             : v.status === 'unverified' && row ? { recovery_action: {
               wait: 'Wait: this normally ends by itself after about a minute of steady time. If it stays, check the host clock, then run dalan settlement attest-clock.',
               attest: 'dalan settlement attest-clock',
               repair: 'The bridge needs a readable host clock and clock record before it can continue.',
             }[clockStopRemedy(v.reason)] } : {}),
          // R-068: what protects the CURRENT anchor, not only whether the platform has the clock. The platform field says
          // the provider exists; step_witness is suspend_inclusive only when the anchor and this sample both carry a
          // reading. An anchor written before the column, or without a reading, steps down to
          // the fallback, where a step ends by itself like a suspend; an unreadable sample fails closed (suspend_clock_unreadable).
          step_witness_platform: suspendNow ? 'supported' : 'unavailable',
          unexplained_gap_recovery: fallback ? 'automatic_after_steady_window' : 'operator_attestation_after_host_verification',
          step_witness: fallback ? 'unavailable_fallback'
            : !Number.isFinite(s.susp) ? 'suspend_clock_unreadable' : 'suspend_inclusive',
          early_refusals: early.count, ...(early.last ? { last_early_refusal: early.last } : {}) },
        version: p.version_state, incidents,
      };
    },
  };
}
