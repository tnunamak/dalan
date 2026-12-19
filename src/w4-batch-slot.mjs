// W4 batch slots on the batch claim path (docs/design/target-architecture-v3.md W4.1 "Batch slot reservation is atomic", W4.2 "a batch
// slot is proved uncommitted only with its actual fence, otherwise batch_slot_unreconciled").
//
// A batch claim writes its slot plan (bridge_state claim_batch_v1_<digest>) in one transaction, then grants the planned jobs one by one
// and seals the plan. Each planned (pending) slot is an undecided obligation, at most one exempt slot per admitted job, so:
//   - reserveBatchSlotsInTransaction, in the planning transaction, checks that the bridge and each worker relationship have room for the
//     whole count, then reserves one 'batch_slot' envelope per pending slot. A refusal throws out of that transaction, so no plan, slot,
//     envelope or grant is left behind.
//   - settleBatchSlotsInTransaction, wherever the plan is sealed, ends each slot's envelope with the slot's recorded decision.
//   - the drain handler ends a slot still pending at its deadline. Sealing the plan in the drain's transaction is the fence: a grant that
//     has not committed can no longer commit (markBatchGrant refuses a sealed plan), so the slot is proved uncommitted. A slot whose
//     plan or claim record does not agree is not guessed at: it ends as batch_slot_unreconciled.
// An exact replay of the same batch returns the original plan and reuses its envelopes (the original token); a fresh acquisition is a
// distinct operation and needs its own reservation.

// How long a planned slot may stay undecided. The plan is normally sealed within the same claim call; the bound covers a bridge that
// stopped between planning and sealing. Clamped to the job's own deadline by the settlement module.
import { refusalText } from './requester-advice.mjs';

export const BATCH_SLOT_DECISION_MS = 30 * 60_000;
const PLAN_PREFIX = 'claim_batch_v1_';
const slotObligation = (digest, slot) => `${digest}_${slot}`;
const slotAcquisition = (digest, slot) => `batch_${digest}_${slot}`;

const refuseFull = (detail, extra) => Object.assign(new Error(refusalText('settlement_capacity_full', detail)), { code: 'settlement_capacity_full', ...extra });

export function reserveBatchSlotsInTransaction(store, digest, slots) {
  if (!store.db.isTransaction) throw new Error('transaction_required');
  const pending = slots.filter(slot => slot.status === 'pending');
  if (!pending.length) return [];
  const db = store.db, cfg = store.settlement.config;
  const capR = store.settlement.relationshipCapacity(), wanted = new Map();
  const relationships = new Map();
  let admitted = 0;
  const exemptJobs = new Set();
  for (const slot of pending) {
    const job = db.prepare("SELECT relationship,state FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(slot.request_id);
    const relationship = job?.relationship
      ?? db.prepare('SELECT relationship_id FROM assignments WHERE request_id=?').get(slot.request_id)?.relationship_id ?? 'direct';
    relationships.set(slot.slot, relationship);
    const isAdmitted = job?.state === 'open' || job?.state === 'isolated';
    if (isAdmitted) {
      admitted++;
      // At most one exempt slot per admitted job (a job can be claimed once): a second slot
      // in this plan, or one still open from an earlier plan, refuses the whole batch in this
      // transaction, so no plan, slot, claim or grant is left behind.
      const open = db.prepare("SELECT 1 FROM settlement_envelopes WHERE kind='batch_slot' AND request_id=? AND state IN ('open','isolated')").get(slot.request_id);
      if (exemptJobs.has(slot.request_id) || open) {
        throw refuseFull(`Job ${slot.request_id} already has an open batch slot, so this batch reserved no slot.`, { scope: 'tenant', subreason: 'batch_slot_already_open' });
      }
      exemptJobs.add(slot.request_id);
    }
    // An admitted job's slot is its claim, paid by its base unit; a slot for a job not yet
    // admitted (legacy row without an open envelope) still pays the relationship charge.
    if (relationship !== 'direct' && !isAdmitted) wanted.set(relationship, (wanted.get(relationship) ?? 0) + 1);
  }
  // Each admitted job's slot is its claim, paid by its base unit, so it needs no tenant room
  // beyond what admission already charged (at capacity 3 one job's weighted occupancy is the
  // whole capacity and its batch claim still succeeds). Only slots for jobs not yet admitted
  // need a tenant unit each.
  const needed = pending.length - admitted;
  const own = store.settlement.weightedOccupancy();
  if (own + needed > cfg.capacity) {
    throw refuseFull(`This batch needs ${needed} settlement slots, and the bridge has ${Math.max(0, cfg.capacity - own)} of ${cfg.capacity} free. No slot was reserved.`, { scope: 'tenant' });
  }
  for (const [relationship, count] of wanted) {
    const held = store.settlement.weightedOccupancy(relationship);
    if (held + count > capR) throw refuseFull(`This batch needs ${count} settlement slots in one worker relationship, which has ${Math.max(0, capR - held)} of ${capR} free. No slot was reserved.`, { scope: 'relationship' });
  }
  const due = (store.settlement.admissionWall ? store.settlement.admissionWall('admits no new batch slot until it is') : store.nowMs()) + BATCH_SLOT_DECISION_MS;
  return pending.map(slot => store.settlement.reserveObligationInTransaction({
    kind: 'batch_slot', obligationId: slotObligation(digest, slot.slot), requestId: slot.request_id, dueMs: due, relationship: relationships.get(slot.slot) }));
}

const outcomeOf = slot => slot?.status === 'granted' ? 'finished' : 'cancelled';

// Called in the transaction that seals the plan. Envelopes that were never reserved (a plan made before this module) are skipped.
export function settleBatchSlotsInTransaction(store, key, plan) {
  if (!plan?.settlement?.sealed || !key.startsWith(PLAN_PREFIX)) return;
  const digest = key.slice(PLAN_PREFIX.length);
  for (const slot of plan.settlement.slots) if (slot.status !== 'pending') store.settlement.settleObligationInTransaction('batch_slot', slotObligation(digest, slot.slot), outcomeOf(slot));
}

// The drain's decision for a due slot, inside the drain's per-row savepoint.
export function decideDueBatchSlot(store, envelope) {
  const db = store.db;
  const match = /^([0-9a-f]{64})_(\d+)$/.exec(envelope.obligation_id);
  if (!match) return { outcome: 'batch_slot_unreconciled' };
  const [, digest, index] = match, key = PLAN_PREFIX + digest;
  let plan;
  try { plan = JSON.parse(db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key)?.value ?? 'null'); } catch { plan = null; }
  const matches = (plan?.settlement?.slots ?? []).filter(item => item.slot === Number(index));
  const slot = matches.length === 1 ? matches[0] : null;
  if (!slot || (slot.request_id ?? null) !== envelope.request_id) return { outcome: 'batch_slot_unreconciled' };
  const claimed = !!db.prepare('SELECT 1 FROM claims WHERE request_id=? AND acquisition_id=?').get(envelope.request_id, slotAcquisition(digest, slot.slot));
  if (slot.status === 'granted') return { outcome: 'finished' };
  // A claim made under this slot's token that the plan does not record as granted: the record cannot prove either way.
  if (claimed) return { outcome: 'batch_slot_unreconciled' };
  if (slot.status === 'not_granted') return { outcome: 'cancelled' };
  if (plan.settlement.sealed) return { outcome: 'batch_slot_unreconciled' };
  // Pending, unsealed, and no claim under its token: seal the plan here. From this commit on no grant of this plan can commit.
  plan.settlement.slots = plan.settlement.slots.map(item => {
    if (item.status !== 'pending') return item;
    // A pending sibling with a claim under its own token is not proved uncommitted by sealing: leave it
    // pending (and its envelope open) so its own drain ends it batch_slot_unreconciled, not cancelled.
    const siblingClaimed = !!db.prepare('SELECT 1 FROM claims WHERE request_id=? AND acquisition_id=?').get(item.request_id, slotAcquisition(digest, item.slot));
    return siblingClaimed ? item : { ...item, status: 'not_granted', reason: 'settlement_deadline' };
  });
  plan.settlement.sealed = true;
  db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify(plan), key);
  settleBatchSlotsInTransaction(store, key, plan);
  return { outcome: 'cancelled' };
}

export function registerBatchSlots(store) {
  store.settlement.registerKind('batch_slot', envelope => decideDueBatchSlot(store, envelope));
}
