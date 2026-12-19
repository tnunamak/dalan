// W4-01 remainder ('proposal' and 'effect_reconcile' kinds), W4-41 (the uncertain-effect window ends as
// effect_uncertain_terminal, never as happened or not happened) and W4-22 (the drain's measured B and T and the bound
// S + ceil(N/B) * T), on the real Store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store, UNCERTAIN_DELIVERY_MAX_AGE_MS } from '../src/store.mjs';
import { CONFIRMATION_TTL_MS, consumeConfirmation, currentConfirmation, requireConfirmation, scopeConfirmationProof, scopeSnapshot, settleConfirmation } from '../src/scope-confirmation.mjs';
import { w2EffectFence } from '../src/w2-effects.mjs';
import { NOTICE_RECONCILE_GRACE_MS } from '../src/w4-obligation-kinds.mjs';
import { W4_CLOCK_MAX_GROWTH_MS } from '../src/w4-clock.mjs';

const MIN = 60_000;
const home = mkdtempSync(join(tmpdir(), 'dalan-w4-kinds-'));
test.after(() => rmSync(home, { recursive: true, force: true }));
let n = 0;
function open(settlement = {}, file = join(home, `k${++n}.db`)) {
  const clock = { t: 0 };
  const store = new Store(file, { elapsedNow: () => clock.t, capacity: 6, settlement: { intervalMs: 0, ...settlement } });
  return { store, clock, file };
}
const payload = id => ({ schema_version: 1, request_id: id, brief: `kinds test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' });
const submit = (s, id) => s.submit(payload(id), { mode: 'none' }, '', 'owner');
const envelope = (s, kind, id) => s.db.prepare('SELECT * FROM settlement_envelopes WHERE kind=? AND obligation_id=?').get(kind, id);
const ended = (s, kind, id) => { const e = envelope(s, kind, id); return e && { state: e.state, outcome: e.outcome }; };
const refusal = fn => { try { fn(); } catch (error) { return error; } return null; };
const sha = s => createHash('sha256').update(s).digest('hex');

// ---- proposal ----
const hold = (s, id) => s.transaction(() => requireConfirmation(s.db, {
  snapshot: scopeSnapshot({ payload: payload(id), worker: 'dot', delivery: { mode: 'none' }, disclosure: null, execution: 'local', exceeds: ['repo'] }),
  ownerHash: 'owner-hash', nowMs: s.nowMs(), stamp: s.stamp }));
const settle=(s,requestId,decision)=>s.transaction(()=>{
  const nowMs=s.nowMs(), preview=currentConfirmation(s.db,requestId,nowMs), secret='synthetic independent owner fixture';
  return settleConfirmation(s.db,{requestId,revision:preview.revision,decision,nowMs,stamp:s.stamp,
    evidence:{role:'owner',secret,proof:scopeConfirmationProof(secret,preview,decision)}});
});
const scopeRow = (s, id) => s.db.prepare('SELECT * FROM scope_confirmations WHERE request_id=? ORDER BY id DESC LIMIT 1').get(id);

test('ProposalIsReservedWithItsHeldPreviewAndRefusedWhenFull', () => {
  const { store } = open({ capacity: 4 });
  const held = hold(store, 'p-1');
  assert.equal(held.admitted, false);
  const row = scopeRow(store, 'p-1');
  const e = envelope(store, 'proposal', `scope:${row.id}`);
  assert.equal(e.state, 'open'); assert.equal(e.due_source, 'admission');
  assert.equal(e.due_ms, row.expires_ms, 'the deadline is the preview expiry');
  assert.equal(row.expires_ms - store.nowMs(), CONFIRMATION_TTL_MS);
  submit(store, 'fills');
  const full = refusal(() => hold(store, 'p-2'));
  assert.equal(full?.code, 'settlement_capacity_full', 'a proposal charges the same capacity as a job');
  assert.equal(scopeRow(store, 'p-2'), undefined, 'a refused reservation leaves no held preview');
  store.db.close();
});

test('ProposalEndsNormallyWhenConsumedDeclinedOrSuperseded', () => {
  const { store } = open();
  hold(store, 'p-use');
  const use = scopeRow(store, 'p-use');
  settle(store,'p-use','confirm');
  assert.equal(ended(store, 'proposal', `scope:${use.id}`).state, 'open', 'a confirmed preview stays open until a job uses it');
  store.transaction(() => consumeConfirmation(store.db,{snapshot:JSON.parse(use.snapshot),ownerHash:use.owner_hash,binding:String(use.id),nowMs:store.nowMs(),stamp:store.stamp}));
  assert.deepEqual(ended(store, 'proposal', `scope:${use.id}`), { state: 'settled', outcome: 'completed' });
  hold(store, 'p-no');
  const no = scopeRow(store, 'p-no');
  settle(store,'p-no','decline');
  assert.deepEqual(ended(store, 'proposal', `scope:${no.id}`), { state: 'settled', outcome: 'cancelled' });
  hold(store, 'p-sup');
  const first = scopeRow(store, 'p-sup');
  store.db.prepare("UPDATE scope_confirmations SET state='superseded' WHERE id=?").run(first.id);
  assert.deepEqual(ended(store, 'proposal', `scope:${first.id}`), { state: 'settled', outcome: 'cancelled' }, 'any close site settles it');
  store.db.close();
});

test('ProposalExpiresAtItsDeadline', () => {
  const { store, clock } = open();
  hold(store, 'p-late');
  const row = scopeRow(store, 'p-late');
  settle(store,'p-late','confirm');
  hold(store, 'p-quiet');
  clock.t = CONFIRMATION_TTL_MS + MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(scopeRow(store, 'p-late').state, 'expired', 'an unused confirmation admits nothing after its expiry');
  assert.equal(scopeRow(store, 'p-quiet').state, 'expired', 'absent consent expires');
  assert.deepEqual(ended(store, 'proposal', `scope:${row.id}`), { state: 'settled', outcome: 'expired' });
  store.db.close();
});

// ---- effect_reconcile: delivery notices ----
function notice(s, requestId, startedMs) {
  const id = `evt_${requestId}`;
  s.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state,attempts,attempt_id,attempt_started_at) VALUES(?,'t3',?,?,'sending',1,?,?)")
    .run(id, requestId, s.stamp(), `attempt_${requestId}`, new Date(startedMs).toISOString());
  return { id, attempt: `attempt_${requestId}` };
}

test('UnknownDeliveryIsReservedAndReadbackEndsItNormally', () => {
  const { store } = open();
  submit(store, 'd-1');
  const { id, attempt } = notice(store, 'd-1', store.nowMs());
  store.finishAttempt(id, attempt, 'uncertain', 'no acknowledgement');
  const e = envelope(store, 'effect_reconcile', `notice:${id}:1`);
  assert.equal(e.state, 'open');
  assert.equal(e.request_id, 'd-1');
  assert.equal(e.due_ms, Date.parse(store.db.prepare('SELECT attempt_started_at t FROM notifications WHERE id=?').get(id).t) + UNCERTAIN_DELIVERY_MAX_AGE_MS + NOTICE_RECONCILE_GRACE_MS,
    'the deadline is the existing 30 minute delivery window from the attempt start, plus the readback grace');
  store.db.prepare("UPDATE notifications SET state='delivered' WHERE id=?").run(id);
  assert.deepEqual(ended(store, 'effect_reconcile', `notice:${id}:1`), { state: 'settled', outcome: 'completed' });
  assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='settlement_notice_delete_held'").get(),
    'migration installed the notice retention guard');
  store.db.prepare('DELETE FROM notifications WHERE id=?').run(id);
  assert.ok(!envelope(store, 'effect_reconcile', `notice:${id}:1`), 'settled notices are still eligible for cleanup');
  store.db.close();
});

test('NoticeRetentionGuardBindsToTheExactNoticeNotAnIdPrefix', () => {
  // R-069: a held obligation of a longer notice id that shares a prefix must not block removing a settled notice.
  const { store } = open();
  submit(store, 'g-1'); submit(store, 'g-2');
  const insert = (id, requestId, attempt) => {
    store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state,attempts,attempt_id,attempt_started_at) VALUES(?,'t3',?,?,'sending',1,?,?)")
      .run(id, requestId, store.stamp(), attempt, new Date(store.nowMs()).toISOString());
    store.finishAttempt(id, attempt, 'uncertain', 'no acknowledgement');
  };
  insert('evt_x', 'g-1', 'attempt_x'); insert('evt_x:y', 'g-2', 'attempt_xy');
  store.db.prepare("UPDATE notifications SET state='delivered' WHERE id='evt_x'").run();
  assert.deepEqual(ended(store, 'effect_reconcile', 'notice:evt_x:1'), { state: 'settled', outcome: 'completed' });
  assert.equal(envelope(store, 'effect_reconcile', 'notice:evt_x:y:1').state, 'open');
  store.db.prepare("DELETE FROM notifications WHERE id='evt_x'").run();
  assert.equal(store.db.prepare("SELECT count(*) n FROM notifications WHERE id='evt_x'").get().n, 0, 'the settled notice is removed');
  assert.match(refusal(() => store.db.prepare("DELETE FROM notifications WHERE id='evt_x:y'").run())?.message ?? '', /notice_reconciliation_pending/,
    'its own held obligation still blocks removal');
  assert.equal(envelope(store, 'effect_reconcile', 'notice:evt_x:y:1').state, 'open');
  store.db.close();
});

test('UnknownDeliveryEndsUncertainTerminalAndKeepsTheFence', () => {
  const { store, clock } = open();
  submit(store, 'd-2');
  const { id, attempt } = notice(store, 'd-2', store.nowMs());
  store.finishAttempt(id, attempt, 'uncertain', 'no acknowledgement');
  clock.t = UNCERTAIN_DELIVERY_MAX_AGE_MS + MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(store.db.prepare('SELECT state FROM notifications WHERE id=?').get(id).state, 'uncertain', 'the readback-first release gets the grace first');
  clock.t = UNCERTAIN_DELIVERY_MAX_AGE_MS + NOTICE_RECONCILE_GRACE_MS + MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  const row = store.db.prepare('SELECT state,terminal_reason FROM notifications WHERE id=?').get(id);
  assert.equal(row.state, 'uncertain_terminal', 'never delivered, never failed: unknown stays unknown');
  assert.match(row.terminal_reason, /not proven undelivered/);
  assert.deepEqual(ended(store, 'effect_reconcile', `notice:${id}:1`), { state: 'settled', outcome: 'effect_uncertain_terminal' });
  assert.equal(store.db.prepare('SELECT count(*) n FROM uncertain_delivery_alerts WHERE notification_id=?').get(id).n, 1, 'the owner is alerted once');
  assert.match(String(refusal(() => store.assertNoUncertainDelivery('d-2'))?.message), /uncertain_delivery/, 'new claims still need positive reconciliation');
  // Late readback may still prove delivery; the W4 receipt does not change.
  store.db.prepare("UPDATE notifications SET state='delivered' WHERE id=?").run(id);
  assert.equal(ended(store, 'effect_reconcile', `notice:${id}:1`).outcome, 'effect_uncertain_terminal');
  store.db.close();
});

test('AgedUnknownReleaseSettlesTheSameRow', () => {
  const { store, clock } = open();
  submit(store, 'd-3');
  const { id, attempt } = notice(store, 'd-3', store.nowMs());
  store.finishAttempt(id, attempt, 'uncertain', 'no acknowledgement');
  clock.t = UNCERTAIN_DELIVERY_MAX_AGE_MS + MIN;
  assert.equal(store.releaseAgedUncertain().length, 1);
  assert.deepEqual(ended(store, 'effect_reconcile', `notice:${id}:1`), { state: 'settled', outcome: 'effect_uncertain_terminal' });
  assert.equal(store.db.prepare('SELECT count(*) n FROM uncertain_delivery_alerts WHERE notification_id=?').get(id).n, 1);
  store.db.close();
});

test('InterruptedSendIsReservedAndANeverRefusedTransition', () => {
  const { store } = open({ capacity: 3 });
  submit(store, 'd-4');
  const { id } = notice(store, 'd-4', store.nowMs());
  // The bridge is full including reserved transition room (M-514), yet the unknown outcome of a send already made is recorded, not refused.
  store.recoverSends();
  assert.equal(store.db.prepare('SELECT state FROM notifications WHERE id=?').get(id).state, 'uncertain');
  assert.equal(envelope(store, 'effect_reconcile', `notice:${id}:1`).state, 'open');
  store.db.close();
});

test('AnUnknownAlreadyPastItsWindowSettlesInline', () => {
  const { store } = open();
  submit(store, 'd-5');
  const { id, attempt } = notice(store, 'd-5', store.nowMs() - UNCERTAIN_DELIVERY_MAX_AGE_MS - NOTICE_RECONCILE_GRACE_MS - MIN);
  store.finishAttempt(id, attempt, 'uncertain', 'no acknowledgement');
  assert.equal(store.db.prepare('SELECT state FROM notifications WHERE id=?').get(id).state, 'uncertain_terminal');
  assert.deepEqual(ended(store, 'effect_reconcile', `notice:${id}:1`), { state: 'settled', outcome: 'effect_uncertain_terminal' },
    'never inserted behind the drain with a past deadline');
  store.db.close();
});

// ---- effect_reconcile: W2 owner effects ----
function sendingEffect(s, event) {
  const effects = s.w2Effects;
  effects.bind({ owner: 'owner', kind: 'attention', route: 't3:owner-thread', enabled: true, maxUnitCost: 0 });
  const r = s.transaction(() => effects.reserve({ owner: 'owner', requestId: '', eventId: event, kind: 'attention', route: 't3:owner-thread',
    caller: 'receiver', bodyDigest: sha(event), cost: 0 }));
  assert.equal(r.state, 'reserved');
  assert.ok(effects.markSending(r.effectKey));
  return r.effectKey;
}

test('UnknownOwnerEffectIsReservedEndsTerminalAndStaysCounted', () => {
  const { store, clock } = open();
  const lost = sendingEffect(store, 'alert-lost');
  const seen = sendingEffect(store, 'alert-seen');
  assert.ok(store.w2Effects.transition(lost, 'sending', 'uncertain', 'send_unconfirmed'));
  assert.ok(store.w2Effects.transition(seen, 'sending', 'uncertain', 'send_unconfirmed'));
  assert.equal(envelope(store, 'effect_reconcile', `w2:${lost}`).state, 'open');
  assert.ok(store.w2Effects.transition(seen, 'uncertain', 'host_accepted', 'readback'));
  assert.deepEqual(ended(store, 'effect_reconcile', `w2:${seen}`), { state: 'settled', outcome: 'completed' });
  const before = store.w2Effects.status('owner').attention.owner_24h.used;
  clock.t = UNCERTAIN_DELIVERY_MAX_AGE_MS + MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.deepEqual(ended(store, 'effect_reconcile', `w2:${lost}`), { state: 'settled', outcome: 'effect_uncertain_terminal' });
  assert.equal(store.w2Effects.get(lost).state, 'uncertain', 'no claim that it was or was not accepted, and no retry');
  assert.equal(store.w2Effects.status('owner').attention.owner_24h.used, before, 'the charge stays (W1 owns any release)');
  store.db.close();
});

test('FencedInstallationEffectsAreReserved', () => {
  const { store } = open();
  const key = sendingEffect(store, 'alert-fenced');
  store.db.prepare("UPDATE w2_effects SET installation_id='inst-1',incarnation=1 WHERE effect_key=?").run(key);
  const out = store.transaction(() => w2EffectFence(store.db, { installationId: 'inst-1', incarnation: 1, now: store.nowMs() }));
  assert.equal(out.uncertain, 1);
  assert.equal(envelope(store, 'effect_reconcile', `w2:${key}`).state, 'open');
  store.db.close();
});

test('StartupBackfillsKindsOpenedByAnOlderBinary', () => {
  const { store, file } = open();
  submit(store, 'b-1');
  hold(store, 'b-p');
  const { id, attempt } = notice(store, 'b-1', store.nowMs());
  store.finishAttempt(id, attempt, 'uncertain', 'x');
  const key = sendingEffect(store, 'alert-old');
  store.w2Effects.transition(key, 'sending', 'uncertain', 'send_unconfirmed');
  const proposal = envelope(store, 'proposal', `scope:${scopeRow(store, 'b-p').id}`);
  const reconcile = envelope(store, 'effect_reconcile', `notice:${id}:1`);
  store.db.exec("DELETE FROM settlement_envelopes WHERE kind IN ('proposal','effect_reconcile')");
  store.db.close();
  const again = new Store(file, { capacity: 6 });
  const p = envelope(again, 'proposal', proposal.obligation_id), r = envelope(again, 'effect_reconcile', reconcile.obligation_id);
  assert.equal(p.due_source, 'backfill'); assert.equal(p.due_ms, proposal.due_ms, 'backfill keeps the original deadline');
  assert.equal(r.due_source, 'backfill'); assert.equal(r.due_ms, reconcile.due_ms);
  assert.equal(envelope(again, 'effect_reconcile', `w2:${key}`).due_source, 'backfill');
  again.db.close();
});

// ---- W4-22: measured B and T, and the bound ----
test('DrainClearsNDueRowsWithinTheMeasuredBound', () => {
  const N = 40, B = 4, T = 1_000, S = 2_000;
  const { store, clock } = open({ capacity: N, budget: B, intervalMs: T, clockUncertaintyMs: S });
  const settledAt = new Map();
  store.settlement.registerKind('clarification', e => { settledAt.set(e.obligation_id, store.nowMs()); return { outcome: 'expired' }; });
  const d = store.nowMs() + 10 * MIN;
  store.transaction(() => { for (let i = 0; i < N; i++) store.settlement.reserveObligationInTransaction({ kind: 'clarification', obligationId: `q${i}`, dueMs: d }); });
  clock.t = 10 * MIN;
  assert.equal(store.nowMs(), d);
  for (let step = 0; step < 100 && settledAt.size < N; step++) {
    assert.notEqual(store.settlement.drain().status, 'unverified');
    clock.t += T;
  }
  assert.equal(settledAt.size, N, 'every due row got one disposition');
  const last = Math.max(...settledAt.values());
  const bound = S + Math.ceil(N / B) * T;
  assert.ok(last - d <= bound, `last disposition ${last - d} ms after d is within S + ceil(N/B) * T = ${bound} ms`);
  const view = store.settlement.status().drain_bound;
  assert.equal(view.label, 'first_sample');
  assert.deepEqual(view.B, { value: B, source: 'measured', backlog_rounds: N / B - 1 });
  // A witnessed clock's qualified interval can lag true time by its whole maximum width, so the reported bound carries that width
  // (twice the uncertainty plus the growth cap); the observed lateness above stays within the tighter configured bound.
  const width = 2 * (S + W4_CLOCK_MAX_GROWTH_MS), widened = width + Math.ceil(N / B) * T;
  assert.equal(view.T_ms, T); assert.equal(view.S_ms, width); assert.equal(view.N, N);
  assert.equal(view.bound_ms, widened);
  assert.ok(view.max_lateness_ms <= bound && view.max_lateness_ms >= S);
  assert.equal(view.bound_held, true);
  assert.equal(view.removed_rows, N);
  store.db.close();
});

test('DrainBoundIsUnmeasuredBeforeTwoRounds', () => {
  const { store } = open();
  const view = store.settlement.status().drain_bound;
  assert.equal(view.label, 'no_sample');
  assert.equal(view.bound_ms, null);
  assert.equal(view.B.source, 'configured');
  store.db.close();
});

test('UnknownDeliveryWithColonInNoticeIdEndsUncertainTerminal', () => {
  const { store, clock } = open();
  submit(store, 'd-colon');
  const id = 'evt:d-colon:extra';
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state,attempts,attempt_id,attempt_started_at) VALUES(?,'t3',?,?,'sending',1,?,?)")
    .run(id, 'd-colon', store.stamp(), 'attempt_d-colon', new Date(store.nowMs()).toISOString());
  store.finishAttempt(id, 'attempt_d-colon', 'uncertain', 'no acknowledgement');
  assert.equal(envelope(store, 'effect_reconcile', `notice:${id}:1`).state, 'open');
  clock.t = UNCERTAIN_DELIVERY_MAX_AGE_MS + NOTICE_RECONCILE_GRACE_MS + MIN;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.equal(store.db.prepare('SELECT state FROM notifications WHERE id=?').get(id).state, 'uncertain_terminal');
  assert.deepEqual(ended(store, 'effect_reconcile', `notice:${id}:1`), { state: 'settled', outcome: 'effect_uncertain_terminal' });
  store.db.close();
});
