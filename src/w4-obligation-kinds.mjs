// W4-01 (remainder) and W4-41 on the running bridge: the 'proposal' and 'effect_reconcile' settlement kinds.
//
// proposal: a requester's submit outside the relationship's standing scope is held as a scope confirmation (the
//   preview the owner confirms or declines, v3 W6.2 fallback; v3 W4.1 "changed rights need separately consented linked
//   proposal"). It opens in requireConfirmation, inside the submit transaction, and is reserved there. It ends
//   normally when the confirmation is consumed by the job it admits, declined or superseded, and at its deadline
//   (the confirmation's own expiry, CONFIRMATION_TTL_MS) the drain marks it expired.
// effect_reconcile: an outside effect whose outcome is unknown and that waits for readback (v3 W4.1 "uncertain-effect
//   reconcile"). Two kinds of effect become unknown on this bridge:
//   - a delivery notice (notifications.state 'uncertain'): a send whose acceptance was not confirmed, opened in
//     Store.finishAttempt and Store.recoverSends; readback (Store.reconciled, consumption) ends it normally.
//   - a W2 owner effect (w2_effects.state 'uncertain'): a continuation or owner alert whose acceptance was not
//     confirmed, opened in the W2 ledger's transition() and w2EffectFence; readback to an accepted state ends it.
//   At the end of the uncertain-effect window (W4-41) the drain commits effect_uncertain_terminal. It never records
//   that the effect happened or did not happen: a notice becomes 'uncertain_terminal' (new claims still need positive
//   reconciliation, the existing fence), and a W2 effect stays 'uncertain' (still counted against its caps, never
//   retried: W2 has no edge from uncertain to a retry). Late readback may still move either row; the W4 receipt stays.
//
// Normal ends are written by triggers in the same transaction as the state change, like the job's settlement_terminal
// trigger, so every close site (and an older binary) settles the envelope. Opens need the envelope integrity, which
// is computed here, so each open site calls a function of this module; startup backfill covers rows opened by an
// older binary. An effect_reconcile is a transition of an effect already admitted, so its reservation is never
// refused (see reserveObligationInTransaction `transition`).
//
// Not wired as separate kinds, with the reason:
// - outbound_a2a_operations 'uncertain': an outbound A2A send made by a claimed job; it lives inside that job's claim,
//   and the job's own envelope ends it (execution_unknown at the job deadline).
// - deadman episodes 'uncertain': the operator's dead-man publisher, reconciled by the operator; not an owner effect.

/** v3-silent default (named): the W2 effect reconcile window, the same 30 minutes the bridge allows a delivery notice. */
export const W2_EFFECT_RECONCILE_WINDOW_SOURCE = 'UNCERTAIN_DELIVERY_MAX_AGE_MS';
/** v3-silent default (named): a notice's W4 deadline is its 30 minute window plus this grace. The bridge's reconcile pass
 *  (every 60 s) checks kept positive evidence before it releases an aged notice as unknown; the grace lets that
 *  readback-first release end the row in a healthy bridge, and the W4 drain ends it only when that pass did not. */
export const NOTICE_RECONCILE_GRACE_MS = 5 * 60_000;
const NOTICE_ALERT_KINDS = new Set(['t3', 'watch', 'blocker', 'event']);
const NOTICE_TERMINAL_REASON = 'delivery unknown, not proven undelivered; automatic retries ended after 30 minutes; new claims require positive reconciliation';
// rel91: the terminal reason says what the unknown notice still holds back. Store.uncertainDeliveries counts every kind but a
// wake 'event' and a 'break', so only those owner-facing kinds hold a new claim until reconciled; an event or break notice
// holds nothing back, so its reason never asks for reconciliation.
const WAKE_NOTICE_TERMINAL_REASON = 'delivery unknown, not proven undelivered; automatic retries ended after 30 minutes; a wake notice holds nothing back, so the job stays claimable';
export function noticeTerminalReason(kind) { return kind === 'event' || kind === 'break' ? WAKE_NOTICE_TERMINAL_REASON : NOTICE_TERMINAL_REASON; }
// A reason stored with the generic text (by this transition before rel91), read as the text for the notice's own kind.
export function noticeReasonForKind(kind, text) { return text === NOTICE_TERMINAL_REASON ? noticeTerminalReason(kind) : text; }

const proposalId = id => `scope:${id}`;
// The attempt count, not the attempt id (unbounded text), tells a notice's separate unknown periods apart.
const noticeId = (id, attempts) => `notice:${id}:${attempts}`;
const w2Id = key => `w2:${key}`;

const triggers = `
CREATE TRIGGER IF NOT EXISTS settlement_proposal_end AFTER UPDATE OF state ON scope_confirmations
WHEN OLD.state IN ('pending','confirmed') AND NEW.state NOT IN ('pending','confirmed')
BEGIN
  UPDATE settlement_envelopes SET state='settled', settled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    outcome=CASE NEW.state WHEN 'consumed' THEN 'completed' WHEN 'expired' THEN 'expired' ELSE 'cancelled' END
  WHERE kind='proposal' AND obligation_id='scope:'||NEW.id AND state='open';
END;
CREATE TRIGGER IF NOT EXISTS settlement_notice_reconciled AFTER UPDATE OF state ON notifications
WHEN OLD.state='uncertain' AND NEW.state<>'uncertain'
BEGIN
  UPDATE settlement_envelopes SET state='settled', settled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    outcome=CASE NEW.state WHEN 'uncertain_terminal' THEN 'effect_uncertain_terminal' WHEN 'delivered' THEN 'completed' ELSE 'cancelled' END
  WHERE kind='effect_reconcile' AND obligation_id='notice:'||OLD.id||':'||OLD.attempts AND state='open';
END;
-- R-069: held means this notice's own obligation: 'notice:<id>:<attempts>' with the attempt count as the whole final
-- segment (reconciliation parses it the same way). A longer notice id that merely shares the prefix is another notice.
DROP TRIGGER IF EXISTS settlement_notice_delete_held;
CREATE TRIGGER IF NOT EXISTS settlement_notice_delete_held BEFORE DELETE ON notifications
WHEN EXISTS (SELECT 1 FROM settlement_envelopes WHERE kind='effect_reconcile'
  AND substr(obligation_id,1,length('notice:'||OLD.id||':'))='notice:'||OLD.id||':'
  AND length(obligation_id)>length('notice:'||OLD.id||':')
  AND substr(obligation_id,length('notice:'||OLD.id||':')+1) NOT GLOB '*[^0-9]*'
  AND state<>'settled')
BEGIN
  SELECT RAISE(ABORT,'notice_reconciliation_pending');
END;
DROP TRIGGER IF EXISTS settlement_notice_deleted;
CREATE TRIGGER IF NOT EXISTS settlement_notice_deleted AFTER DELETE ON notifications BEGIN
  DELETE FROM settlement_envelopes WHERE kind='effect_reconcile'
    AND obligation_id='notice:'||OLD.id||':'||OLD.attempts AND state='settled';
END;
CREATE TRIGGER IF NOT EXISTS settlement_w2_effect_reconciled AFTER UPDATE OF state ON w2_effects
WHEN OLD.state='uncertain' AND NEW.state<>'uncertain'
BEGIN
  UPDATE settlement_envelopes SET state='settled', settled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'), outcome='completed'
  WHERE kind='effect_reconcile' AND obligation_id='w2:'||OLD.effect_key AND state='open';
END;`;

// Additive and idempotent; runs after the settlement, notifications, w2_effects and scope_confirmations tables exist.
// The DROP+CREATE pairs above must be atomic: in autocommit a crash or a concurrent delete between a DROP and
// its CREATE would delete a notice whose reconciliation is still held. A savepoint starts a transaction when
// the caller holds none and nests inside the caller's when it does, so neither case needs caller cooperation;
// on failure only this migration is rolled back, restoring any trigger it had dropped.
export function migrateObligationKinds(db) {
  db.exec('SAVEPOINT migrate_obligation_kinds');
  try {
    db.exec(triggers);
    db.exec('RELEASE migrate_obligation_kinds');
  } catch (err) {
    db.exec('ROLLBACK TO migrate_obligation_kinds');
    db.exec('RELEASE migrate_obligation_kinds');
    throw err;
  }
}

// The terminal transition of one aged unknown notice: shared by Store.releaseAgedUncertain and the W4 deadline handler,
// so both write the same state, reason and owner alert. Returns true when this call made the change.
export function terminalizeUncertainNotice(db, row, at) {
  const reason = noticeTerminalReason(row.kind);
  const changed = db.prepare("UPDATE notifications SET state='uncertain_terminal',terminal_at=?,terminal_reason=?,last_error=?,uncertain_reason=? WHERE id=? AND state='uncertain'")
    .run(at, reason, reason, reason, row.id).changes === 1;
  if (changed && NOTICE_ALERT_KINDS.has(row.kind)) {
    db.prepare('INSERT INTO uncertain_delivery_alerts(notification_id,request_id,created_at,reason) VALUES(?,?,?,?) ON CONFLICT(notification_id) DO NOTHING')
      .run(row.id, row.request_id, at, reason);
  }
  return changed ? { id: row.id, request_id: row.request_id, at, reason } : null;
}

// Stores wired to this module, by their database handle, so the W2 ledger (which only holds the handle) can reserve.
const wired = new WeakMap();

function opened(store, kind, obligationId) {
  return store.db.prepare('SELECT 1 FROM settlement_envelopes WHERE kind=? AND obligation_id=?').get(kind, obligationId) !== undefined;
}

// A notice that just became 'uncertain'. Called in the transaction that made it so.
export function openNoticeReconcile(store, id, { backfill = false } = {}) {
  const w = wired.get(store.db);
  if (!w) return null;
  const n = store.db.prepare('SELECT id,request_id,state,attempts,attempt_started_at,created_at FROM notifications WHERE id=?').get(id);
  if (n?.state !== 'uncertain' || opened(store, 'effect_reconcile', noticeId(n.id, n.attempts))) return null;
  const started = Date.parse(n.attempt_started_at || n.created_at);
  return store.settlement.reserveObligationInTransaction({ kind: 'effect_reconcile', obligationId: noticeId(n.id, n.attempts),
    requestId: n.request_id ?? null, dueMs: (Number.isFinite(started) ? started : store.nowMs()) + w.windowMs + NOTICE_RECONCILE_GRACE_MS, transition: true, backfill });
}

// A W2 effect that just became 'uncertain'. Called in the transaction that made it so; a database with no wired
// Store (a library or test ledger with no settlement service) has nothing to reserve.
export function openW2EffectReconcile(db, effectKey, { backfill = false } = {}) {
  const w = wired.get(db);
  if (!w) return null;
  const e = db.prepare('SELECT effect_key,request_id,state,updated_ms FROM w2_effects WHERE effect_key=?').get(effectKey);
  if (e?.state !== 'uncertain' || opened(w.store, 'effect_reconcile', w2Id(e.effect_key))) return null;
  const linked = e.request_id && db.prepare("SELECT 1 FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(e.request_id);
  return w.store.settlement.reserveObligationInTransaction({ kind: 'effect_reconcile', obligationId: w2Id(e.effect_key),
    requestId: linked ? e.request_id : null, dueMs: e.updated_ms + w.windowMs, transition: true, backfill });
}

// Run fn in a Store transaction unless one is already open on this database (the W2 ledger's autocommit transitions).
export function inObligationTransaction(db, fn) {
  const w = wired.get(db);
  return !w || db.isTransaction ? fn() : w.store.transaction(fn);
}

// A held scope confirmation that was just inserted 'pending'. Called in the submit transaction; a refusal (capacity
// full, drain unverified) rolls the hold back with the submit.
export function reserveProposal(db, row, { backfill = false } = {}) {
  const store = wired.get(db)?.store;
  if (!store || opened(store, 'proposal', proposalId(row.id))) return null;
  if (backfill) {
    return store.settlement.reserveObligationInTransaction({ kind: 'proposal', obligationId: proposalId(row.id), requestId: row.request_id,
      dueMs: row.expires_ms, ownerHash: row.owner_hash, transition: true, backfill: true });
  }
  return store.settlement.reserveObligationInTransaction({ kind: 'proposal', obligationId: proposalId(row.id), requestId: row.request_id,
    dueMs: row.expires_ms, ownerHash: row.owner_hash });
}

function proposalHandler(store) {
  return e => {
    const id = /^scope:(\d+)$/.exec(e.obligation_id)?.[1];
    const row = id && store.db.prepare('SELECT id,state FROM scope_confirmations WHERE id=?').get(Number(id));
    if (!row) throw new Error(`disposition refused: no scope confirmation for ${e.obligation_id}`);
    if (row.state === 'pending' || row.state === 'confirmed') {
      // Absent consent expires (v3 W4.1 R3 stop rules); a confirmation not used by its expiry admits nothing.
      store.db.prepare("UPDATE scope_confirmations SET state='expired',settled_at=? WHERE id=? AND state IN ('pending','confirmed')").run(store.stamp(), row.id);
      return { outcome: 'expired' };
    }
    return { outcome: row.state === 'consumed' ? 'completed' : row.state === 'expired' ? 'expired' : 'cancelled' };
  };
}

function effectHandler(store) {
  return e => {
    // The attempt count is the final segment; a notice id may itself contain ':'.
    const notice = /^notice:(.+):(\d+)$/.exec(e.obligation_id);
    if (notice) {
      const n = store.db.prepare('SELECT id,kind,request_id,state,attempts FROM notifications WHERE id=?').get(notice[1]);
      if (!n || String(n.attempts) !== notice[2]) throw new Error(`disposition refused: notice ${e.obligation_id} changed or missing`);
      if (n.state === 'uncertain') {
        terminalizeUncertainNotice(store.db, n, store.stamp());
        return { outcome: 'effect_uncertain_terminal' };
      }
      return { outcome: n.state === 'uncertain_terminal' ? 'effect_uncertain_terminal' : n.state === 'delivered' ? 'completed' : 'cancelled' };
    }
    const key = /^w2:(.+)$/.exec(e.obligation_id)?.[1];
    const w2 = key && store.db.prepare('SELECT state FROM w2_effects WHERE effect_key=?').get(key);
    if (!w2) throw new Error(`disposition refused: no effect for ${e.obligation_id}`);
    // The row keeps 'uncertain': W2 has no edge from uncertain except readback to an accepted state.
    return { outcome: w2.state === 'uncertain' ? 'effect_uncertain_terminal' : 'completed' };
  };
}

// Called once by the Store after its settlement service exists. Registers both handlers and reserves, from their
// original timestamps, every open proposal and unknown effect that has no envelope yet (an older binary made them).
export function wireObligationKinds(store, { noticeWindowMs }) {
  wired.set(store.db, { store, windowMs: noticeWindowMs });
  store.settlement.registerKind('proposal', proposalHandler(store));
  store.settlement.registerKind('effect_reconcile', effectHandler(store));
}

export function backfillObligationKindsInTransaction(store) {
  const db = store.db;
  let n = 0;
  for (const row of db.prepare("SELECT id,request_id,owner_hash,expires_ms FROM scope_confirmations WHERE state IN ('pending','confirmed')").all()) {
    if (reserveProposal(db, row, { backfill: true })) n++;
  }
  for (const { id } of db.prepare("SELECT id FROM notifications WHERE state='uncertain'").all()) {
    if (openNoticeReconcile(store, id, { backfill: true })) n++;
  }
  for (const { effect_key } of db.prepare("SELECT effect_key FROM w2_effects WHERE state='uncertain'").all()) {
    if (openW2EffectReconcile(db, effect_key, { backfill: true })) n++;
  }
  return n;
}
