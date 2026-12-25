// rel91 (0.9.91 row 1): a job that is offered must be claimable. Every surface that offers or counts queued work for a worker
// (list_pending in its plain, batch, stream and signal-count forms, the ready_queued count of a batch claim, pickup
// obligations) agrees with the claim check (Store.offerRefusals), with fair claim order (W1) off and on; `get` states the
// real refusal; and a wake 'event' notice whose delivery stayed unknown neither hides a job nor asks for reconciliation.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

// The release suite runs these with this preload and consumer (the brief's NODE_OPTIONS and DALAN_CONSUMER); a plain
// `node --test` run sets them here, before the Store loads.
process.env.DALAN_CONSUMER ??= 'owner-digest';
await import('./test-support/fixture-consumer-preload.mjs');
const { Store } = await import('./store.mjs');
const { noticeTerminalReason } = await import('./w4-obligation-kinds.mjs');

process.env.DOT_BRIDGE_RESUME_IDLE_MS = '0';
const subject = 'local-principal';
const start = Date.parse('2026-12-14T00:00:00Z');
const limits = { intervalMs: 600000, maxCount: 3, silenceMs: 1200000, leaseMs: 3600000, laneCapacity: 10 };
const MIN = 60_000;

// The W1 go-live switch the W1 tests use (src/w1-chooser.mjs w1Live), set for one test and restored after it.
function w1(t, on) {
  const before = process.env.DALAN_W1_LIVE;
  process.env.DALAN_W1_LIVE = on ? '1' : '0';
  t.after(() => { if (before === undefined) delete process.env.DALAN_W1_LIVE; else process.env.DALAN_W1_LIVE = before; });
}

function fixture(t) {
  const root = mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP ?? path.join(os.homedir(), '.tmp'), 'dalan-offer-claim-'));
  let now = start;
  const store = new Store(path.join(root, 'store.db'), { now: () => now, random: () => 0.5, capacity: 10, limits });
  t.after(() => { if (store.db.isOpen) store.db.close(); rmSync(root, { recursive: true, force: true }); });
  const submit = (id, worker = 'dot', execution = 'none') => {
    const assignment = { schema_version: 1, request_id: id, brief: `job ${id}`, inputs: [], expected_output: 'Result', execution_scope: 'read-only' };
    store.submit(assignment, { mode: 'none' }, null, 'owner', false, null, 'normal', null, assignment, null, worker, null, execution);
    now += 1000;
  };
  const claim = (id, claimant = `run-${id}`) => store.claim(id, claimant, subject, store.capacity, null, 'dot', null);
  const code = fn => { try { fn(); return 'granted'; } catch (error) { if (error.code) return error.code; try { return JSON.parse(error.message).error; } catch { return String(error.message); } } };
  // A delivery attempt that ended unknown, as the delivery driver records it.
  const unknownNotice = (id, requestId, kind) => {
    store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state,attempts,attempt_id,attempt_started_at) VALUES(?,?,?,?,'sending',1,?,?)")
      .run(id, kind, requestId, store.stamp(), `attempt-${id}`, new Date(now).toISOString());
    store.finishAttempt(id, `attempt-${id}`, 'uncertain', 'no acknowledgement');
  };
  return { store, submit, claim, code, unknownNotice, tick: ms => { now += ms; } };
}

// A requeued job (its earlier claim ended, so it has a claims row) whose owner result notice is still unknown: claim()
// refuses its new epoch with uncertain_delivery until the notice is reconciled. Two later jobs of the same kind wait behind it.
function heldScenario(t, on) {
  w1(t, on);
  const f = fixture(t);
  f.submit('held');
  const granted = f.claim('held', 'first-run');
  f.store.db.prepare("UPDATE claims SET state='abandoned',abandoned_at=?,abandon_reason='fixture: run ended' WHERE request_id='held'").run(f.store.stamp());
  f.store.db.prepare("UPDATE assignments SET status='queued' WHERE request_id='held'").run();
  assert.ok(granted.claim_id);
  f.tick(2 * 3600000);
  f.unknownNotice('t3-held', 'held', 't3');
  f.submit('next-1');
  f.submit('next-2');
  return f;
}

const expectedSuccessors = ['next-1', 'next-2'];
const listedIds = items => items.filter(item => item.kind === 'assignment' && !item.blocked).map(item => item.request_id);
// Offered means claimable: each offered job, claimed in the order offered, is granted.
function assertClaimableInOrder(f, ids, surface) {
  assert.deepEqual(ids, expectedSuccessors, surface + ' must expose both eligible successors behind the hold');
  for (const id of ids) assert.equal(f.code(() => f.claim(id)), 'granted', `${surface} offered ${id}, but its claim was refused`);
}
// How many queued jobs a worker that claims in listing order would actually get now.
function grantable(f) {
  let n = 0;
  for (const id of ['held', 'next-1', 'next-2']) if (f.code(() => f.claim(id)) === 'granted') n++;
  return n;
}

const surfaces = {
  'list_pending': f => listedIds(f.store.listPending('dot')),
  'the batch listing': f => listedIds(f.store.listPending('dot', { batch: true })),
  'the batch ready prefix (status ready_queued)': f => f.store.ordinaryBatchReady('dot').map(item => item.request_id),
  'pickup obligations': f => f.store.deadlineEligibleJobs('dot').map(row => row.request_id),
};

for (const on of [false, true]) {
  const mode = on ? 'W1 on' : 'W1 off';
  for (const [surface, offered] of Object.entries(surfaces)) {
    test(`${surface} never offers a job the claim refuses (${mode})`, t => {
      const f = heldScenario(t, on);
      assert.match(f.code(() => f.claim('held')), /uncertain_delivery/, 'the held job is refused by the claim');
      const ids = offered(f);
      assertClaimableInOrder(f, ids, surface);
    });
  }

  test(`the signal count and ready_queued count only jobs a claim grants (${mode})`, t => {
    const f = heldScenario(t, on);
    const signal = f.store.listPending('dot', { signalCount: true });
    const batchSignal = f.store.listPending('dot', { batch: true, signalCount: true });
    const room = f.store.batchClaimRoom(subject, 'dot', 10, 10).ready_queued;
    const listed = listedIds(f.store.listPending('dot')).length;
    const real = grantable(f);
    assert.equal(real, expectedSuccessors.length, 'a blocked head cannot pin eligible successors');
    assert.equal(signal, real, 'signal count');
    assert.equal(batchSignal, real, 'batch signal count');
    assert.equal(room, real, 'ready_queued');
    assert.equal(listed, real, 'list_pending');
  });

  test(`get states the claim refusal of a job it does not offer (${mode})`, t => {
    const f = heldScenario(t, on);
    const facts = f.store.workerSlotFacts({ request_id: 'held', status: 'queued' }, 'dot', subject);
    assert.equal(facts.claim_refusal, 'uncertain_delivery');
    assert.match(facts.slot_note, /uncertain_delivery/);
    assert.doesNotMatch(facts.slot_note, /Claim it to work on it/, 'get does not tell the worker to claim a job the claim refuses');
    const open = f.store.workerSlotFacts({ request_id: 'next-1', status: 'queued' }, 'dot', subject);
    const offered = listedIds(f.store.listPending('dot')).includes('next-1');
    assert.equal(offered, true, 'list_pending offers an eligible successor behind the hold');
    assert.equal(open.claim_refusal, undefined, 'get agrees the successor can be claimed');
    assert.match(open.slot_note, /Claim it to work on it/);
  });
}

for (const on of [false, true]) {
  test(`a job with an unknown wake event notice is offered, claimable and never asks for reconciliation (W1 ${on ? 'on' : 'off'})`, t => {
    w1(t, on);
    const f = fixture(t);
    f.submit('woken');
    f.unknownNotice('evt-woken', 'woken', 'event');
    f.tick(36 * MIN);
    f.store.releaseAgedUncertain();
    const row = f.store.db.prepare('SELECT state,terminal_reason,last_error,uncertain_reason FROM notifications WHERE id=?').get('evt-woken');
    assert.equal(row.state, 'uncertain_terminal');
    for (const text of [row.terminal_reason, row.last_error, row.uncertain_reason]) {
      assert.match(text, /not proven undelivered/);
      assert.doesNotMatch(text, /reconcil/i, 'a wake notice holds nothing back');
    }
    const reasons = () => { const n = f.store.get('woken').delivery.find(x => x.id === 'evt-woken'); return [n.terminal_reason, n.last_error, n.uncertain_reason].join(' | '); };
    assert.doesNotMatch(reasons(), /reconcil/i, 'get shows the wake text');
    // A row an older binary terminalized with the generic text is shown with the wake text too.
    f.store.db.prepare('UPDATE notifications SET terminal_reason=?,last_error=?,uncertain_reason=? WHERE id=?')
      .run(noticeTerminalReason('t3'), noticeTerminalReason('t3'), noticeTerminalReason('t3'), 'evt-woken');
    assert.doesNotMatch(reasons(), /reconcil/i, 'old generic text is shown per kind');
    assert.match(reasons(), /a wake notice holds nothing back/);
    for (const [surface, offered] of Object.entries(surfaces)) assert.ok(offered(f).includes('woken'), `${surface} offers the job`);
    assert.equal(f.store.workerSlotFacts({ request_id: 'woken', status: 'queued' }, 'dot', subject).claim_refusal, undefined);
    assert.equal(f.code(() => f.claim('woken')), 'granted', 'the claim succeeds');
  });
}

test('an owner result notice keeps the reconciliation text', () => {
  assert.match(noticeTerminalReason('t3'), /positive reconciliation/);
  assert.match(noticeTerminalReason('blocker'), /positive reconciliation/);
  assert.doesNotMatch(noticeTerminalReason('event'), /reconcil/i);
});

test('a page of earlier held requeues cannot hide a later eligible assignment',t=>{
  w1(t,false);
  const f=fixture(t);
  for(let i=0;i<51;i++) {
    const id='held-'+i;
    f.submit(id);
    f.claim(id);
    f.store.db.prepare("UPDATE claims SET state='abandoned',abandoned_at=?,abandon_reason='fixture run ended' WHERE request_id=?").run(f.store.stamp(),id);
    f.store.db.prepare("UPDATE assignments SET status='queued' WHERE request_id=?").run(id);
    f.unknownNotice('result-held-'+i,id,'t3');
  }
  f.submit('behind-all-holds');
  for(const mode of [{},{batch:true},{batchReadyLimit:1}]) {
     assert.equal(f.store.listPending('dot',mode).find(item=>item.kind==='assignment'&&!item.blocked)?.request_id,'behind-all-holds');
  }
  assert.equal(f.code(()=>f.claim('behind-all-holds')),'granted');
});

// Another process (a second command, the backup) may write at any moment. The listing reads first and then writes what it takes
// back again; SQLite answers such a late write at once with "database is locked", however long it was told to wait.
test('a write from another process in the middle of the job list does not fail it',t=>{
  w1(t,true);
  const f=fixture(t);
  f.submit('first'); f.submit('second');
  const other=new DatabaseSync(f.store.db.location());
  t.after(()=>other.close());
  other.exec('PRAGMA busy_timeout=0');
  const gate=f.store.w1GateInTransaction;
  let tries=0;
  f.store.w1GateInTransaction=function(...args) {
    const choice=gate.apply(this,args);
    tries++;
    try { other.exec("INSERT INTO bridge_state(key,value) VALUES('fixture_other_writer','1') ON CONFLICT(key) DO UPDATE SET value=value||'1'"); }
    catch(error) { assert.match(error.message,/locked/); }
    return choice;
  };
  assert.deepEqual([...f.store.offerRefusals([{kind:'assignment',request_id:'first'},{kind:'assignment',request_id:'second'}],'dot')],[]);
  assert.ok(tries>0,'the other process never tried to write');
  assert.equal(f.store.db.isTransaction,false);
  assert.deepEqual(f.store.db.prepare('SELECT status FROM assignments ORDER BY request_id').all().map(row=>row.status),['queued','queued'],'nothing of the simulation stays');
  other.exec("INSERT INTO bridge_state(key,value) VALUES('fixture_after','1')"); // the lock is free again
});
