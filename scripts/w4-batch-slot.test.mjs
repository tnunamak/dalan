// W4 batch slots on the batch claim path: the planned slots are reserved all or none (W4-08), an exact replay keeps the original
// reservation, and a slot still undecided at its deadline is fenced by sealing its plan, or ends as batch_slot_unreconciled when its
// records disagree (W4-39).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Store, loadRedeliveryLimits } from '../src/store.mjs';
import { RESERVED_TRANSITIONS_PER_JOB } from '../src/w4-settlement.mjs';
import { BATCH_SLOT_DECISION_MS, decideDueBatchSlot, reserveBatchSlotsInTransaction } from '../src/w4-batch-slot.mjs';

const subject = 'local-principal', worker = 'dot', claimant = 'batch-fixture';
const start = Date.parse('2026-11-27T00:00:00Z');
const root = mkdtempSync(path.join(os.tmpdir(), 'dalan-w4-batch-'));
test.after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
function fixture(ids, settlement = {}) {
  const file = path.join(root, `b${++n}.db`), clock = { now: start };
  const open = (more = settlement) => new Store(file, { now: () => clock.now, w1QualifiedReservationWidth: 3, settlement: { intervalMs: 0, ...more } });
  const store = open();
  // v3 W1-03: an unqualified route starts one job per poll, and with fair claim order on an owner's recorded width is only a ceiling.
  // These tests are about multi-job batches, so the fixture models a qualified route of width 3 (as src/batch-acquisition.test.mjs does) and the owner also records 3.
  store.setRouteWidth(worker, 3, { evidence: 'fixture: the batch slot tests start up to 3 jobs from one poll', expectedGeneration: 0, actor: 'operator' });
  for (const request_id of ids) {
    const args = [{ schema_version: 1, request_id, brief: 'Batch slot fixture.', inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner'];
    args[28] = 'owner-digest';
    store.submit(...args);
  }
  return { store, open, clock };
}
const batch = (acquisitionId, next = 3) => ({ next, available: next, worker, subject, claimant, connectionId: null, acquisitionId, leaseMs: 60_000 });
const take = store => (id, acquisitionId, mode) => store.claim(id, claimant, subject, 8, null, worker, acquisitionId, 60_000, undefined, null, mode);
const slots = store => store.db.prepare("SELECT seq, obligation_id, request_id, state, outcome FROM settlement_envelopes WHERE kind='batch_slot' ORDER BY seq").all();
const plans = store => store.db.prepare("SELECT key, value FROM bridge_state WHERE key LIKE 'claim_batch_v1_%'").all();
const claims = store => store.db.prepare('SELECT request_id, acquisition_id FROM claims ORDER BY request_id').all();

test('RejectedBatchLeavesNoReservations: a batch the bridge cannot hold whole is refused with no plan, slot, claim or grant', async () => {
  const ids = ['b1', 'b2', 'b3'];
  const { store } = fixture(ids, { capacity: 10 });
  try {
    // Each admitted job holds 3 units (itself plus 2 reserved transitions, M-514): 3 jobs hold
    // 9 of 10. Their batch slots are their claims, paid by each base unit, so claiming all
    // three in one batch needs no further room and succeeds whole.
    const reply = await store.claimBatch(batch('admitted-whole'), take(store));
    assert.equal(reply.claims.length, 3);
    // Slots for jobs not yet admitted follow normal admission: three such slots need 3 units
    // beyond the 9 held, so the reservation is refused whole and leaves no envelope behind.
    assert.throws(
      () => store.transaction(() => reserveBatchSlotsInTransaction(store, 'too-big',
        [0, 1, 2].map(slot => ({ slot, request_id: `unadmitted-${slot}`, status: 'pending' })))),
      error => {
        assert.equal(error.code, 'settlement_capacity_full');
        assert.equal(error.scope, 'tenant');
        assert.match(error.message, /needs 3 settlement slots.*No slot was reserved/);
        return true;
      });
    assert.equal(slots(store).filter(row => row.state === 'open').length, 0, 'no slot was left reserved');
    // One unadmitted slot fits in the one free unit.
    store.transaction(() => reserveBatchSlotsInTransaction(store, 'fits',
      [{ slot: 0, request_id: 'unadmitted-0', status: 'pending' }]));
    assert.equal(store.settlement.weightedOccupancy(), 10);
  } finally { store.db.close(); }
});

test('an admitted batch reserves one slot per planned job, an exact replay keeps them, and sealing ends each with its decision', async () => {
  const { store } = fixture(['r1', 'r2', 'r3'], { capacity: 12 });
  let reserved;
  const reply = await store.claimBatch(batch('whole'), (id, acquisitionId, mode) => {
    reserved ??= slots(store);
    return take(store)(id, acquisitionId, mode);
  });
  assert.equal(reply.claims.length, 3);
  assert.equal(reserved.length, 3, 'all three slots were reserved before the first grant');
  assert.ok(reserved.every(row => row.state === 'open'));
  const after = slots(store);
  assert.deepEqual(after.map(row => [row.request_id, row.state, row.outcome]), [['r1', 'settled', 'finished'], ['r2', 'settled', 'finished'], ['r3', 'settled', 'finished']]);
  const replay = await store.claimBatch(batch('whole'), () => assert.fail('a replay grants nothing new'));
  assert.equal(replay.retry, true);
  assert.deepEqual(slots(store), after, 'the replay reuses the original slots; no new reservation');
  store.db.close();
});

test('BatchSlotFence: a slot still undecided at its deadline is sealed by the drain, so its late grant cannot commit', async () => {
  const { store, clock } = fixture(['f1', 'f2'], { capacity: 10 });
  let lateGrant = null;
  const reply = await store.claimBatch(batch('slow', 2), async (id, acquisitionId, mode) => {
    // Preparation outlives the slot's deadline; the drain runs before the grant is attempted.
    clock.now += BATCH_SLOT_DECISION_MS + 10_000;
    const round = store.settlement.drain();
    assert.equal(round.status, 'verified');
    try { return take(store)(id, acquisitionId, mode); } catch (error) { lateGrant = error; throw error; }
  });
  assert.match(String(lateGrant?.message), /batch slot is no longer open/);
  assert.deepEqual(reply.claims, []);
  assert.deepEqual(reply.acquisition_receipt.slots.map(slot => [slot.status, slot.reason]), [['not_granted', 'settlement_deadline'], ['not_granted', 'settlement_deadline']]);
  assert.deepEqual(claims(store), [], 'nothing committed under the fenced plan');
  assert.deepEqual(slots(store).map(row => [row.state, row.outcome]), [['settled', 'cancelled'], ['settled', 'cancelled']]);
  store.db.close();
});

test('a due slot whose records disagree ends as batch_slot_unreconciled, never as not granted', async () => {
  const { store, clock } = fixture(['u1', 'u2'], { capacity: 10 });
  await store.claimBatch(batch('disagree', 2), take(store));
  assert.equal(claims(store).length, 2);
  // Rewind to a state no transaction writes: the plan says pending, yet a claim exists under the slot's token (u1),
  // and the second slot's plan entry no longer names its job (u2).
  const [{ key, value }] = plans(store), plan = JSON.parse(value);
  plan.settlement.sealed = false;
  plan.settlement.slots[0] = { slot: 0, request_id: 'u1', status: 'pending' };
  plan.settlement.slots[1] = { slot: 1, status: 'pending' };
  store.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify(plan), key);
  store.db.exec("UPDATE settlement_envelopes SET state='open', outcome=NULL, settled_at=NULL WHERE kind='batch_slot'");
  clock.now += BATCH_SLOT_DECISION_MS + 10_000;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.deepEqual(slots(store).map(row => [row.request_id, row.outcome]), [['u1', 'batch_slot_unreconciled'], ['u2', 'batch_slot_unreconciled']]);
  assert.equal(JSON.parse(store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key).value).settlement.sealed, false, 'an unreconciled slot is not fenced by guess');
  store.db.close();
});

test('M-379: sealing for one due slot does not cancel a pending sibling that has a claim', async () => {
  const { store, clock } = fixture(['u1', 'u2'], { capacity: 10 });
  await store.claimBatch(batch('sibling', 2), take(store));
  const [{ key, value }] = plans(store), plan = JSON.parse(value);
  plan.settlement.sealed = false;
  plan.settlement.slots = [{ slot: 0, request_id: 'u1', status: 'pending' }, { slot: 1, request_id: 'u2', status: 'pending' }];
  store.db.prepare('UPDATE bridge_state SET value=? WHERE key=?').run(JSON.stringify(plan), key);
  store.db.exec("UPDATE settlement_envelopes SET state='open', outcome=NULL, settled_at=NULL WHERE kind='batch_slot'");
  store.db.prepare("UPDATE claims SET acquisition_id='not-the-slot-token' WHERE request_id='u1'").run();
  clock.now += BATCH_SLOT_DECISION_MS + 10_000;
  assert.equal(store.settlement.drain().status, 'verified');
  assert.deepEqual(slots(store).map(row => [row.request_id, row.outcome]), [['u1', 'cancelled'], ['u2', 'batch_slot_unreconciled']]);
  assert.equal(JSON.parse(store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key).value).settlement.sealed, true);
  store.db.close();
});

test('M-381b: slot numbers above 7 / not equal to array position still resolve from the stored plan', async () => {
  const { store } = fixture(['u1', 'u2'], { capacity: 10 });
  const digest = 'a'.repeat(64), key = `claim_batch_v1_${digest}`;
  const plan = { settlement: { sealed: false, slots: [{ slot: 10, request_id: 'u2', status: 'pending' }, { slot: 9, request_id: 'u1', status: 'pending' }] } };
  store.transaction(()=>{
    reserveBatchSlotsInTransaction(store,digest,plan.settlement.slots);
    store.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(key, JSON.stringify(plan));
  });
  const due=slots(store).find(row=>row.obligation_id===`${digest}_9`);
  assert.deepEqual(store.transaction(()=>decideDueBatchSlot(store,due)),{outcome:'cancelled'});
  const after = JSON.parse(store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key).value);
  assert.equal(after.settlement.sealed, true);
  assert.deepEqual(after.settlement.slots.map(slot => slot.status), ['not_granted', 'not_granted']);
  store.db.close();
});

test('M-381a: batch slot due uses the authority wall sample, not the elapsed record clock', async () => {
  const { store } = fixture(['w1'], { capacity: 10 });
  store.settlement.admissionWall = () => start + 123_456;
  let due;
  await store.claimBatch(batch('wall', 1), (id, acquisitionId, mode) => {
    due = store.db.prepare("SELECT due_ms FROM settlement_envelopes WHERE kind='batch_slot'").get().due_ms;
    return take(store)(id, acquisitionId, mode);
  });
  assert.equal(due, start + 123_456 + BATCH_SLOT_DECISION_MS);
  store.db.close();
});

test('limits.json refuses a settlement_capacity too small to admit one job, naming the minimum', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dalan-limits-'));
  try {
    const file = path.join(dir, 'limits.json'), minimum = 1 + RESERVED_TRANSITIONS_PER_JOB;
    const load = value => { writeFileSync(file, JSON.stringify({ settlement_capacity: value }), { mode: 0o600 }); return loadRedeliveryLimits(file); };
    for (const small of [1, minimum - 1]) assert.throws(() => load(small), new RegExp(`invalid settlement_capacity: ${small} is below the minimum of ${minimum}.*reserved`));
    assert.equal(load(minimum).settlementCapacity, minimum, 'the smallest capacity that admits a job loads');
    // That capacity admits exactly one job on an empty bridge.
    const { store } = fixture(['only'], { capacity: minimum });
    assert.ok(store.get('only'));
    store.db.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('owner limits reserve room for a second relationship across ordinary and batch intake',async()=>{
  const file=path.join(root,'relationship-limits.json');
  const load = cap => {
    writeFileSync(file,JSON.stringify({settlement_capacity:20,settlement_relationship_capacity:cap}),{mode:0o600});
    return loadRedeliveryLimits(file);
  };
  const store=new Store(path.join(root,`rel${++n}.db`),{now:()=>start,limits:load(10)});
  try{
    store.setRouteWidth(worker,3,{evidence:'fixture: batch relationship capacity',expectedGeneration:0,actor:'operator'});
    const relation=store.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,'[]',?,'service_native','new_work','none',?)");
    relation.run('relation_a','dot',new Date(start).toISOString());
    relation.run('relation_b','bee',new Date(start).toISOString());
    const admit=(id,relationship)=>admitRelationship(store,id,relationship);
    for(const id of ['rela01','rela02','rela03']) admit(id,'relation_a');
    const refused=e=>e.code==='settlement_capacity_full'&&e.scope==='relationship';
    assert.throws(()=>admit('rela04','relation_a'),refused);
    assert.equal(store.hasAssignment('rela04'),false);
    const claimed=await store.claimBatch(batch('relation-a-already-charged',2),take(store));
    assert.equal(claimed.claims.length,2,'slots for admitted work use tenant room even with an explicit relationship cap');
    assert.equal(slots(store).filter(row=>row.state==='settled').length,2);
    assert.equal(claims(store).length,2);
    admit('relb01','relation_b');
    assert.equal(store.hasAssignment('relb01'),true);
    for (const cap of [18, 19, 20]) assert.throws(()=>load(cap),{code:'invalid_settlement_relationship_capacity'});
    assert.equal(load(17).settlementRelationshipCapacity,17);
    const boundary = new Store(path.join(root,'boundary.db'),{now:()=>start,limits:load(17)});
    try {
      for (const r of store.db.prepare('SELECT * FROM relationships').all()) {
        boundary.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,'[]',?,'service_native','new_work','none',?)")
          .run(r.relationship_id,r.counterpart_ref,r.created_at);
      }
      for (let i=0;i<5;i++) admitRelationship(boundary,'near'+i,'relation_a');
      assert.throws(()=>admitRelationship(boundary,'excess','relation_a'),refused);
      admitRelationship(boundary,'other','relation_b');
    } finally {boundary.db.close();}
  } finally { store.db.close(); }
});

function admitRelationship(store,id,relationship) {
  const args=[{schema_version:1,request_id:id,brief:'Relationship capacity fixture.',inputs:[],expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner'];
  args[10]=relationship==='relation_a'?'dot':'bee';
  args[20]=relationship;
  args[28]='owner-digest';
  return store.submit(...args);
}

test('default leaves one weighted job for a second enrolled relationship without cutting existing work',()=>{
  for(const multi of [false,true]){
    const store=new Store(path.join(root,`default-${multi}.db`),{now:()=>start,settlement:{capacity:12}});
    try {
      const relation=store.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES(?,'[]',?,'service_native','new_work','none',?)");
      relation.run('relation_a','dot',new Date(start).toISOString());
      if(multi) relation.run('relation_b','bee',new Date(start).toISOString());
      for(let i=0;i<3;i++) admitRelationship(store,'defaulta'+i,'relation_a');
      if(multi){
        assert.throws(()=>admitRelationship(store,'defaulta3','relation_a'),e=>e.code==='settlement_capacity_full'&&e.scope==='relationship');
        assert.equal(store.hasAssignment('defaulta3'),false);
        admitRelationship(store,'defaultb','relation_b');
        assert.equal(store.settlement.weightedOccupancy('relation_b'),3);
      } else {
        admitRelationship(store,'defaulta3','relation_a');
        relation.run('relation_b','bee',new Date(start).toISOString());
        assert.equal(store.settlement.weightedOccupancy('relation_a'),12,'enrollment does not retire existing work');
        assert.throws(()=>admitRelationship(store,'defaultb','relation_b'),{code:'settlement_capacity_full'});
      }
    } finally {store.db.close();}
  }
});

const enrollForCapacity = (store,{ended=false}={}) => {
  const q=store.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at,ended_at) VALUES(?,'[]',?,'service_native','new_work','none',?,?)");
  const stamp=new Date(start).toISOString();
  q.run('relation_a','dot',stamp,null);
  q.run('relation_b','bee',stamp,ended?stamp:null);
};

test('a small tenant keeps one admission even with two relationships',()=>{
  for(const capacity of [3,4,5,6]){
    const {store}=fixture([],{capacity});
    try{
      enrollForCapacity(store);
      admitRelationship(store,'small-capacity-job','relation_a');
      assert.equal(store.hasAssignment('small-capacity-job'),true);
      assert.equal(store.settlement.relationshipCapacity(),capacity<6?capacity:3);
    }finally{store.db.close();}
  }
});

test('a direct job does not consume a relationship ceiling',async()=>{
  const {store}=fixture([],{capacity:15,relationshipCapacity:3});
  try{
    enrollForCapacity(store);
    store.db.prepare("UPDATE relationships SET counterpart_ref='muse' WHERE relationship_id='relation_a'").run();
    for(let i=0;i<3;i++){
      const args=[{schema_version:1,request_id:'direct-job-'+i,brief:'Direct capacity fixture.',inputs:[],expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner'];
      args[28]='owner-digest';
      store.submit(...args);
    }
    assert.equal(store.settlement.weightedOccupancy('direct'),9);
    const result=await store.claimBatch(batch('direct-at-ceiling',3),take(store));
    assert.equal(result.claims.length,3);
  }finally{store.db.close();}
});

test('an already-charged relationship can batch claim at its ceiling',async()=>{
  const {store}=fixture([],{capacity:12});
  try{
    enrollForCapacity(store);
    for(let i=0;i<3;i++)admitRelationship(store,'batch-at-threshold-'+i,'relation_a');
    assert.equal(store.settlement.weightedOccupancy('relation_a'),9);
    const result=await store.claimBatch(batch('relationship-at-ceiling',3),take(store));
    assert.equal(result.claims.length,3);
    assert.equal(slots(store).filter(slot=>slot.state==='settled').length,3);
  }finally{store.db.close();}
});

test('an ended relationship does not reduce the surviving relationship ceiling',()=>{
  const {store}=fixture([],{capacity:12});
  try{
    enrollForCapacity(store,{ended:true});
    for(let i=0;i<4;i++)admitRelationship(store,'only-active-'+i,'relation_a');
    assert.equal(store.settlement.weightedOccupancy('relation_a'),12);
  }finally{store.db.close();}
});

test('a legacy batch slot without a job envelope is charged to the recorded relationship',()=>{
  const store=new Store(path.join(root,'legacy-slot.db'),{now:()=>start});
  try {
    store.db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES('relation_a','[]','dot','service_native','new_work','none',?)").run(new Date(start).toISOString());
    admitRelationship(store,'legacy-a','relation_a');
    store.db.prepare("DELETE FROM settlement_envelopes WHERE kind='job' AND request_id='legacy-a'").run();
    const [row]=store.transaction(()=>reserveBatchSlotsInTransaction(store,'legacy-fixture',
      [{slot:0,request_id:'legacy-a',status:'pending'}]));
    assert.equal(row.relationship,'relation_a');
    assert.equal(store.settlement.weightedOccupancy('relation_a'),1);
    assert.equal(store.settlement.weightedOccupancy('direct'),0);
  } finally {store.db.close();}
});

test('a batch claim of the one admitted job succeeds at settlement_capacity 3', async () => {
  // Capacity 3 is exactly one weighted job (itself plus 2 reserved transitions), so the batch
  // slot must not need a fourth unit: claiming the job in a batch of one succeeds whenever
  // claiming it singly would.
  const { store } = fixture(['only-batch'], { capacity: 3 });
  try {
    assert.equal(store.settlement.weightedOccupancy(), 3);
    let during;
    const result = await store.claimBatch(batch('only-at-capacity', 1), (id, acquisitionId, mode) => {
      during = { weighted: store.settlement.weightedOccupancy(), open: slots(store).filter(slot => slot.state === 'open').length };
      return take(store)(id, acquisitionId, mode);
    });
    assert.equal(during.open, 1, 'the slot is open while the grant is prepared');
    assert.ok(during.weighted <= 3, `the open slot counts against the job's existing envelope, not on top of it (weighted ${during.weighted} of 3)`);
    assert.equal(result.claims.length, 1);
    assert.deepEqual(slots(store).map(row => [row.request_id, row.state, row.outcome]), [['only-batch', 'settled', 'finished']]);
  } finally { store.db.close(); }
});

test('batch slots for an admitted job take neither occupancy nor reserved room at capacity 3', () => {
  // Rule: an admitted job weighs 1 base unit plus 2 reserved for its clarification and
  // effect-reconcile transitions. Its one batch slot is its claim, paid by the base
  // unit, so the open slot leaves both reserved units for the transitions.
  const { store } = fixture(['only-concurrent'], { capacity: 3 });
  try {
    store.transaction(() => reserveBatchSlotsInTransaction(store, 'concurrent-a', [{ slot: 0, request_id: 'only-concurrent', status: 'pending' }]));
    assert.equal(store.settlement.weightedOccupancy(), 3, 'the open slot is paid by the base unit');
    const dueMs = store.nowMs() + 30 * 60_000;
    const clarification = store.transaction(() => store.settlement.reserveObligationInTransaction(
      { kind: 'clarification', obligationId: 'only-concurrent:q1', requestId: 'only-concurrent', dueMs }));
    assert.equal(clarification.state, 'open', 'clarification still has its reserved unit with slots open');
    const reconcile = store.transaction(() => store.settlement.reserveObligationInTransaction(
      { kind: 'effect_reconcile', obligationId: 'only-concurrent:r1', requestId: 'only-concurrent', dueMs }));
    assert.equal(reconcile.state, 'open', 'effect reconcile still has its reserved unit with slots open');
    assert.equal(store.settlement.weightedOccupancy(), 3, 'occupancy never exceeds capacity');
    assert.equal(Object.hasOwn(store.settlement.status(), 'over_capacity'), false);
  } finally { store.db.close(); }
});

test('batch slots for one relationship do not use another relationship reserve', () => {
  const { store } = fixture([], { capacity: 6, relationshipCapacity: 3 });
  try {
    enrollForCapacity(store);
    admitRelationship(store, 'rel-a-job', 'relation_a');
    admitRelationship(store, 'rel-b-job', 'relation_b');
    assert.equal(store.settlement.weightedOccupancy('relation_a'), 3);
    assert.equal(store.settlement.weightedOccupancy('relation_b'), 3);
    store.transaction(() => reserveBatchSlotsInTransaction(store, 'rel-a-slot-1', [{ slot: 0, request_id: 'rel-a-job', status: 'pending' }]));
    assert.equal(store.settlement.weightedOccupancy('relation_a'), 3, 'the slot is paid by the base unit');
    assert.equal(store.settlement.weightedOccupancy('relation_b'), 3, "the other relationship's reserve is untouched");
    assert.equal(store.settlement.weightedOccupancy(), 6);
    const dueMs = store.nowMs() + 30 * 60_000;
    for (const [kind, obligationId] of [['clarification', 'rel-b-job:q1'], ['effect_reconcile', 'rel-b-job:r1']])
      assert.equal(store.transaction(() => store.settlement.reserveObligationInTransaction(
        { kind, obligationId, requestId: 'rel-b-job', dueMs })).state, 'open');
    assert.equal(store.settlement.weightedOccupancy(), 6);
  } finally { store.db.close(); }
});

test('an orphaned slot at capacity 3 settles unreconciled without overshoot', () => {
  const { store } = fixture(['crash-finish'], { capacity: 3 });
  try {
    // An envelope with no matching plan is not evidence of a failed grant.
    store.transaction(() => reserveBatchSlotsInTransaction(store, 'crash-plan', [{ slot: 0, request_id: 'crash-finish', status: 'pending' }]));
    const dueMs = store.nowMs() + 30 * 60_000;
    for (const [kind, obligationId] of [['clarification', 'crash-finish:q1'], ['effect_reconcile', 'crash-finish:r1']])
      store.transaction(() => store.settlement.reserveObligationInTransaction({ kind, obligationId, requestId: 'crash-finish', dueMs }));
    assert.equal(store.settlement.weightedOccupancy(), 3);
    // The job finishes (terminal write settles its envelope) while the slot is still undecided.
    store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id='crash-finish'").run();
    assert.deepEqual(slots(store).map(row => [row.state, row.outcome]), [['settled', 'batch_slot_unreconciled']],
      'the orphaned slot ends in the same transaction without guessing whether it granted');
    assert.ok(store.settlement.weightedOccupancy() <= 3, `weighted ${store.settlement.weightedOccupancy()} of 3`);
    assert.equal(Object.hasOwn(store.settlement.status(), 'over_capacity'), false);
  } finally { store.db.close(); }
});

test('at most one exempt slot per admitted job: a second slot is refused and leaves nothing', () => {
  const { store } = fixture(['one-slot'], { capacity: 3 });
  try {
    store.transaction(() => reserveBatchSlotsInTransaction(store, 'first-plan', [{ slot: 0, request_id: 'one-slot', status: 'pending' }]));
    assert.throws(
      () => store.transaction(() => reserveBatchSlotsInTransaction(store, 'second-plan', [{ slot: 0, request_id: 'one-slot', status: 'pending' }])),
      error => error.code === 'settlement_capacity_full' && error.subreason === 'batch_slot_already_open');
    assert.throws(
      () => store.transaction(() => reserveBatchSlotsInTransaction(store, 'dup-plan',
        [{ slot: 0, request_id: 'one-slot', status: 'pending' }, { slot: 1, request_id: 'one-slot', status: 'pending' }])),
      error => error.code === 'settlement_capacity_full' && error.subreason === 'batch_slot_already_open');
    assert.deepEqual(slots(store).map(row => [row.state, row.outcome]), [['open', null]], 'only the first slot exists');
    assert.equal(store.settlement.weightedOccupancy(), 3);
  } finally { store.db.close(); }
});

test('a refused claimBatch for unadmitted/legacy slots leaves no plan, slot, claim or grant', async () => {
  const { store } = fixture(['legacy-1', 'legacy-2', 'legacy-3'], { capacity: 9 });
  try {
    // Legacy rows: queued assignments with no job envelope, so their slots pay full units.
    store.db.exec("DELETE FROM settlement_envelopes WHERE kind='job'");
    // Three admitted jobs then fill the whole capacity (3 weighted units each).
    for (const request_id of ['filler-1', 'filler-2', 'filler-3']) {
      const args = [{ schema_version: 1, request_id, brief: 'Batch slot fixture.', inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner'];
      args[28] = 'owner-digest';
      store.submit(...args);
    }
    assert.equal(store.settlement.weightedOccupancy(), 9);
    let grants = 0;
    await assert.rejects(store.claimBatch(batch('legacy-refused'), () => { grants++; }),
      error => error.code === 'settlement_capacity_full');
    assert.equal(grants, 0, 'no grant was attempted');
    assert.deepEqual(plans(store), [], 'no plan left behind');
    assert.deepEqual(slots(store), [], 'no slot left behind');
    assert.deepEqual(claims(store), [], 'no claim left behind');
  } finally { store.db.close(); }
});

for(const settleBy of ['finish','deadline']) test('durable batch grant survives restart and regrant before '+settleBy, async () => {
  const {store:initial,open,clock}=fixture(['durable-slot-job'],{capacity:3,horizonMs:10*60_000});
  const id='durable-slot-job';
  const acquired=Promise.withResolvers();
  // Stop before returning from the grant callback, i.e. after the real grant
  // transaction committed but before the batch coordinator can seal its plan.
  // The old database handle closes and this coordinator is never resumed.
  initial.claimBatch(batch('before-restart',1),(rid,acquisition,mode)=>{
    try {
      const receipt=take(initial)(rid,acquisition,mode);
      acquired.resolve({receipt,acquisition});
      return new Promise(()=>{});
    }catch(error){acquired.reject(error);throw error;}
  }).catch(acquired.reject);
  const {receipt,acquisition}=await acquired.promise;
  assert.equal(JSON.parse(plans(initial)[0].value).settlement.sealed,false);
  assert.equal(slots(initial)[0].state,'open');
  assert.equal(initial.settlement.weightedOccupancy(),3);
  initial.db.close();
  clock.now+=61_000;
  const s=open();
  try {
    const next=s.claim(id,'restart-grant',subject,8,null,worker,'after-restart',60_000);
    assert.equal(next.epoch,receipt.epoch+1);
    assert.notEqual(next.claim_id,receipt.claim_id);
    assert.equal(claims(s)[0].acquisition_id,'after-restart');
    assert.notEqual(claims(s)[0].acquisition_id,acquisition);
    assert.equal(s.settlement.weightedOccupancy(),3);
    if(settleBy==='finish') s.finish(id,next.claim_id,'completed','synthetic done','inert report');
    else {
      clock.now=start+10*60_000+10_000;
      const result=s.settlement.drain();
      assert.equal(result.status,'verified');
    }
    assert.deepEqual(slots(s).map(x=>[x.state,x.outcome]),[['settled','finished']]);
    assert.ok(s.settlement.weightedOccupancy()<=3);
    assert.equal(Object.hasOwn(s.settlement.status(),'over_capacity'),false);
    const replay=await s.claimBatch(batch('before-restart',1),()=>assert.fail('historical replay must not grant again'));
    assert.deepEqual(replay.claims,[]);
    assert.equal(replay.acquisition_receipt.slots[0].claim_id,receipt.claim_id);
    assert.equal(replay.acquisition_receipt.slots[0].epoch,receipt.epoch);
    assert.equal(slots(s)[0].outcome,'finished');
  } finally {s.db.close();}
});

test('seal, terminal and drain classify a receipt for the wrong persisted request without transferring capacity', () => {
  for (const route of ['seal', 'terminal', 'drain']) {
    const a='persisted-a', b='unrelated-b';
    const {store,clock}=fixture([a,b],{capacity:6,horizonMs:60*60_000});
    try {
      const digest='f'.repeat(64), key='claim_batch_v1_'+digest;
      const registered={slot:0,status:'pending',request_id:a};
      store.transaction(()=>{
        reserveBatchSlotsInTransaction(store,digest,[registered]);
        const plan={settlement:{sealed:route!=='seal',slots:[
          {slot:0,status:'granted',request_id:b,epoch:1,claim_id:'synthetic-unrelated-receipt'},
        ]}};
        store.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(key,JSON.stringify(plan));
      });
      const before=slots(store)[0];
      assert.equal(before.request_id,a);
      assert.equal(before.state,'open');
      assert.equal(store.settlement.weightedOccupancy(),6);
      if(route==='seal') store.sealBatchPlan(key);
      if(route==='terminal') store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(a);
      if(route==='drain') {
        clock.now+=BATCH_SLOT_DECISION_MS+10_000;
        assert.equal(store.settlement.drain().status,'verified');
      }
      assert.deepEqual({...slots(store)[0]},{...before,state:'settled',outcome:'batch_slot_unreconciled'},route);
      assert.deepEqual(claims(store),[],'no receipt was turned into a claim for either job');
      assert.equal(store.get(b).status,'queued','the unrelated job does not acquire or lose a claim');
      assert.equal(store.settlement.weightedOccupancy(),route==='terminal'?3:6,'only terminal job closure may free the job base');
      assert.equal(Object.hasOwn(store.settlement.status(),'over_capacity'),false);
    } finally {store.db.close();}
  }
});

test('drain fences the exact pending sibling, but not one naming an unrelated request',()=>{
  const {store}=fixture(['slot-a','slot-b','unrelated'],{capacity:9});
  try {
    const digest='b'.repeat(64), key='claim_batch_v1_'+digest;
    store.transaction(()=>{
      reserveBatchSlotsInTransaction(store,digest,[
        {slot:0,status:'pending',request_id:'slot-a'},
        {slot:1,status:'pending',request_id:'slot-b'},
      ]);
      const plan={settlement:{sealed:false,slots:[
        {slot:0,status:'pending',request_id:'slot-a'},
        {slot:1,status:'pending',request_id:'unrelated'},
      ]}};
      store.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(key,JSON.stringify(plan));
    });
    assert.deepEqual(store.transaction(()=>decideDueBatchSlot(store,slots(store)[0])),{outcome:'cancelled'});
    assert.deepEqual(slots(store).map(row=>row.outcome),['cancelled','batch_slot_unreconciled']);
    assert.deepEqual(store.batchPlan(key).settlement.slots.map(row=>row.status),['not_granted','pending']);
    assert.deepEqual(claims(store),[]);
    assert.equal(store.settlement.weightedOccupancy(),9);
  } finally {store.db.close();}
});
