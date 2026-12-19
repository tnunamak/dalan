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

// Authoritative facts come from the exact slot receipt inside the plan that
// markBatchGrant writes in the claim transaction. The current claims row
// can rotate; its token can flag contradictory evidence, never prove a grant.
export function batchSlotDecisionSql(obligation, request) {
  const index=`substr(${obligation},66)`;
  const currentContradiction=`EXISTS(SELECT 1 FROM claims WHERE request_id=${request}
    AND acquisition_id='batch_'||${obligation})`;
  return `(SELECT CASE WHEN count(*)<>1 OR max(json_extract(receipt,'$.request_id')) IS NOT ${request}
    THEN 'unreconciled'
    WHEN max(json_extract(receipt,'$.status'))='granted'
      THEN CASE WHEN max(json_type(receipt,'$.claim_id'))='text' AND length(max(json_extract(receipt,'$.claim_id')))>0
        AND max(json_type(receipt,'$.epoch'))='integer' AND max(json_extract(receipt,'$.epoch'))>0 THEN 'granted' ELSE 'unreconciled' END
    WHEN ${currentContradiction} THEN 'unreconciled'
    WHEN max(json_extract(receipt,'$.status'))='not_granted' THEN 'not_granted'
    WHEN max(json_extract(receipt,'$.status'))='pending' AND max(sealed)='false' THEN 'pending'
    ELSE 'unreconciled' END
    FROM (SELECT CASE WHEN entry.type='object' THEN entry.value ELSE '{}' END receipt,
        json_type(plan.body,'$.settlement.sealed') sealed
      FROM (SELECT CASE WHEN json_valid(value) THEN value ELSE '{}' END body FROM bridge_state
        WHERE key='claim_batch_v1_'||substr(${obligation},1,64) AND substr(${obligation},65,1)='_'
        AND length(substr(${obligation},1,64))=64 AND substr(${obligation},1,64) NOT GLOB '*[^0-9a-f]*'
        AND length(${index}) BETWEEN 1 AND 16 AND ${index} NOT GLOB '*[^0-9]*'
        AND ${index}=printf('%d',CAST(${index} AS INTEGER))) plan
      JOIN json_each(CASE WHEN json_type(plan.body,'$.settlement.slots')='array' THEN json_extract(plan.body,'$.settlement.slots') ELSE '[]' END) entry
      WHERE json_type(CASE WHEN entry.type='object' THEN entry.value ELSE '{}' END,'$.slot')='integer'
        AND json_extract(CASE WHEN entry.type='object' THEN entry.value ELSE '{}' END,'$.slot')=CAST(${index} AS INTEGER)))`;
}

export function terminalBatchSlotOutcomeSql(obligation, request) {
  // A terminal job itself fences any still-pending slot. A deadline for a
  // live job must first seal its plan instead (decideDueBatchSlot below).
  return `CASE ${batchSlotDecisionSql(obligation,request)}
    WHEN 'granted' THEN 'finished' WHEN 'not_granted' THEN 'cancelled' WHEN 'pending' THEN 'cancelled'
    ELSE 'batch_slot_unreconciled' END`;
}

const decisionOf = (db,obligationId,requestId) => db.prepare(
  `SELECT ${batchSlotDecisionSql('wanted.slot_id','wanted.job_id')} decision FROM (SELECT ? slot_id,? job_id) wanted`)
  .get(obligationId,requestId)?.decision;
const outcomeOf = decision => decision==='granted'?'finished':decision==='not_granted'?'cancelled':'batch_slot_unreconciled';

// The envelope, not the plan slot being judged, supplies the expected request.
const openBatchEnvelopes = (db,digest) => db.prepare(
  "SELECT obligation_id,request_id FROM settlement_envelopes WHERE kind='batch_slot' AND state='open' AND obligation_id GLOB ?")
  .all(digest+'_*');

// Called in the transaction that seals the plan. An envelope missing its
// exact receipt is unreconciled; a receipt without an envelope has nothing to settle.
export function settleBatchSlotsInTransaction(store, key, plan) {
  if (!plan?.settlement?.sealed || !key.startsWith(PLAN_PREFIX)) return;
  const digest = key.slice(PLAN_PREFIX.length);
  if (!/^[0-9a-f]{64}$/.test(digest)) return;
  for (const {obligation_id,request_id} of openBatchEnvelopes(store.db,digest)) {
    const outcome=outcomeOf(decisionOf(store.db,obligation_id,request_id));
    store.settlement.settleObligationInTransaction('batch_slot',obligation_id,outcome);
  }
}

// The drain's decision for a due slot, inside the drain's per-row savepoint.
export function decideDueBatchSlot(store, envelope) {
  const db = store.db;
  const decision=decisionOf(db,envelope.obligation_id,envelope.request_id);
  if(decision!=='pending')return {outcome:outcomeOf(decision)};
  const [,digest] = /^([0-9a-f]{64})_(\d+)$/.exec(envelope.obligation_id), key=PLAN_PREFIX+digest;
  const plan=JSON.parse(db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key).value);
  // Seal inside the drain transaction before marking a pending slot cancelled.
  // Contradictory sibling evidence stays pending and drains as unreconciled.
  const requests=new Map(openBatchEnvelopes(db,digest).map(row=>[row.obligation_id,row.request_id]));
  plan.settlement.slots=plan.settlement.slots.map(item=>{
    if(item?.status!=='pending')return item;
    const obligation=slotObligation(digest,item.slot);
    return requests.has(obligation)&&decisionOf(db,obligation,requests.get(obligation))==='pending'
      ? {...item,status:'not_granted',reason:'settlement_deadline'}:item;
  });
  plan.settlement.sealed=true;
  db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify(plan),key);
  settleBatchSlotsInTransaction(store,key,plan);
  return {outcome:'cancelled'};
}

export function registerBatchSlots(store) {
  store.settlement.registerKind('batch_slot', envelope => decideDueBatchSlot(store, envelope));
}
