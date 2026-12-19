// Amendment 14 on the real Store: observations are stored per worker and connection; the one claim writer refuses a fresh
// grant before it commits anything; replay is read-only; the last seat commits once.
import assert from 'node:assert/strict';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './store.mjs';
import { LEGACY_PROFILE } from './workers.mjs';
import { parseReadinessReport } from './executor-readiness-store.mjs';
import { parseRequiredCapabilities } from './execution.mjs';
import { w1Live } from './w1-chooser.mjs';
process.env.DOT_BRIDGE_RESUME_IDLE_MS = '0';

const subject = 'local-principal', worker = 'dot', conn = 'conn-1';
const start = Date.parse('2026-12-19T00:00:00Z');
const base = path.join(os.homedir(), '.tmp');
mkdirSync(base, { recursive: true });
const report = (sequence, extra = {}) => ({ generation: 1, sequence, free_disk_bytes: 50 * 1024 ** 3, workspace_available: true, ...extra });
const code = fn => { try { fn(); return 'granted'; } catch (error) { try { return JSON.parse(error.message).error ?? error.message; } catch { return error.message; } } };

function fixture(t, { gate = { enabled: true }, ids = ['a', 'b', 'c'], more = {} } = {}) {
  const root = mkdtempSync(path.join(base, 'dalan-readiness-'));
  const file = path.join(root, 'store.db');
  let now = start;
  const stores = [];
  const open = (file2 = file) => {
    const store = new Store(file2, { w1QualifiedReservationWidth: 8, now: () => now, connectionIsLive: id => id === conn || id === 'conn-2',
      destinationProfile: () => LEGACY_PROFILE, ...(gate ? { executorReadinessGate: gate } : {}), ...more });
    stores.push(store);
    return store;
  };
  const store = open();
  t.after(() => { for (const s of stores) if (s.db.isOpen) s.db.close(); rmSync(root, { recursive: true, force: true }); });
  for (const request_id of ids) {
    store.submit({ schema_version: 1, request_id, brief: 'Readiness fixture.', inputs: [], expected_output: 'Result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
    now += 1000;
  }
  const claim = (id, acq, { connection = conn, capacity = 8, claimant = 'run' } = {}) => store.claim(id, claimant, subject, capacity, null, worker, acq, 60_000, undefined, connection);
  const queueState = id => ({ ...store.db.prepare('SELECT status,service_sequence,passed_over,listed_count,skipped_at FROM assignments WHERE request_id=?').get(id),
    claims: store.db.prepare('SELECT count(*) n FROM claims WHERE request_id=?').get(id).n,
    events: store.db.prepare('SELECT count(*) n FROM lifecycle_events WHERE request_id=?').get(id).n });
  return { store, open, file, root, claim, queueState, tick: ms => { now += ms; }, now: () => now };
}

test('migration: a database from before the table gains it on open and keeps its rows and version', t => {
  const f = fixture(t);
  f.store.recordExecutorReadiness(worker, conn, report(1));
  const version = f.store.db.prepare('PRAGMA user_version').get().user_version;
  f.store.db.close();
  // A copy of the current schema as an older binary left it: no readiness table.
  const copy = path.join(f.root, 'older.db');
  copyFileSync(f.file, copy);
  if (existsSync(`${f.file}.secrets`)) cpSync(`${f.file}.secrets`, `${copy}.secrets`, { recursive: true }); // the storage key folder the Store reads on open
  const raw = new DatabaseSync(copy);
  raw.exec('DROP TABLE executor_readiness');
  assert.equal(raw.prepare("SELECT count(*) n FROM sqlite_master WHERE name='executor_readiness'").get().n, 0);
  raw.close();
  const upgraded = f.open(copy);
  assert.deepEqual(upgraded.db.prepare("SELECT name FROM pragma_table_info('executor_readiness') ORDER BY cid").all().map(r => r.name),
    ['worker', 'connection_id', 'generation', 'sequence', 'observed_at', 'valid_through', 'state', 'free_disk_bytes', 'workspace_available', 'run_window_end', 'failure_sequence', 'pinned_checkout_prepared_dependencies']);
  assert.equal(upgraded.db.prepare('PRAGMA user_version').get().user_version, version, 'the additive table needs no schema step');
  assert.equal(upgraded.db.prepare('SELECT count(*) n FROM assignments').get().n, 3, 'existing rows survive');
  assert.equal(upgraded.recordExecutorReadiness(worker, conn, report(1)).accepted, true);
  // Reopening a current database is a no-op.
  upgraded.db.close();
  assert.equal(f.open(copy).db.prepare('SELECT count(*) n FROM executor_readiness').get().n, 1);
});

test('off by default: no report is stored and claims never consult readiness', t => {
  const f = fixture(t, { gate: null });
  assert.equal(f.store.recordExecutorReadiness(worker, conn, report(1, { workspace_available: false })), null);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM executor_readiness').get().n, 0);
  assert.ok(f.claim('a', 'acq-a').claim_id, 'a legacy claim needs no observation');
  const second = fixture(t, { gate: { enabled: false } });
  assert.equal(second.store.recordExecutorReadiness(worker, conn, report(1)), null);
  assert.ok(second.claim('a', 'acq-a').claim_id);
});

test('ingestion: per worker and connection, newest generation then newest sequence wins, and failures stay recorded', t => {
  const f = fixture(t);
  const row = (w = worker, c = conn) => f.store.db.prepare('SELECT * FROM executor_readiness WHERE worker=? AND connection_id=?').get(w, c);
  assert.deepEqual(f.store.recordExecutorReadiness(worker, conn, report(5)), { accepted: true, state: 'ready' });
  assert.deepEqual(f.store.recordExecutorReadiness(worker, conn, report(5)), { accepted: false, reason: 'stale_sequence' });
  assert.deepEqual(f.store.recordExecutorReadiness(worker, conn, report(4)), { accepted: false, reason: 'stale_sequence' });
  assert.equal(f.store.recordExecutorReadiness(worker, conn, report(6, { free_disk_bytes: 10 })).state, 'disk_full');
  assert.equal(row().failure_sequence, 6);
  assert.equal(f.store.recordExecutorReadiness(worker, conn, report(7, { workspace_available: false })).state, 'unavailable');
  assert.equal(f.store.recordExecutorReadiness(worker, conn, report(8, { state: 'draining' })).state, 'draining');
  assert.equal(row().failure_sequence, 8);
  assert.equal(f.store.recordExecutorReadiness(worker, conn, report(9)).state, 'ready');
  assert.equal(row().failure_sequence, 8, 'a ready report does not erase the failure it follows');
  // A late generation cannot revive a replaced executor; a newer generation replaces it and starts clean.
  assert.deepEqual(f.store.recordExecutorReadiness(worker, conn, report(1, { generation: 0 })), { accepted: false, reason: 'stale_generation' });
  assert.equal(f.store.recordExecutorReadiness(worker, conn, report(1, { generation: 2 })).accepted, true);
  assert.deepEqual({ g: row().generation, s: row().sequence, f: row().failure_sequence }, { g: 2, s: 1, f: 0 });
  // Another connection of the same worker is a separate record.
  f.store.recordExecutorReadiness(worker, 'conn-2', report(1, { workspace_available: false }));
  assert.equal(row(worker, conn).state, 'ready');
  assert.equal(row(worker, 'conn-2').state, 'unavailable');
  // The worker cannot lengthen its own validity, and times come from the bridge clock.
  f.store.recordExecutorReadiness(worker, conn, report(2, { generation: 2, valid_for_ms: 10 ** 9, run_window_ms: 5000 }));
  assert.equal(row().valid_through - row().observed_at, f.store.executorReadinessConfig.maxValidityMs);
  assert.equal(row().run_window_end - row().observed_at, 5000);
});

test('ingestion refuses a report with no built-in connection and any malformed report', t => {
  const f = fixture(t);
  for (const bad of [null, [], {}, report(1, { extra: 1 }), report(0), report(1, { generation: -1 }), report(1, { free_disk_bytes: 1.5 }),
    report(1, { workspace_available: 'yes' }), report(1, { state: 'disk_full' }), report(1, { valid_for_ms: 0 })]) {
    assert.throws(() => parseReadinessReport(bad), error => error.code === 'invalid_readiness', JSON.stringify(bad));
    assert.throws(() => f.store.recordExecutorReadiness(worker, conn, bad), error => error.code === 'invalid_readiness');
  }
  for (const missing of [null, undefined, '']) {
    assert.throws(() => f.store.recordExecutorReadiness(worker, missing, report(1)), error => error.code === 'readiness_requires_connection');
  }
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM executor_readiness').get().n, 0);
});

test('exact claim: refused before any grant with a typed reason, queue position kept, until a newer ready report', t => {
  const f = fixture(t);
  const before = f.queueState('a');
  // Never reported, or reported by another connection: the writer cannot bind the claim to an observation.
  assert.equal(code(() => f.claim('a', 'acq-1')), 'workspace_unavailable');
  f.store.recordExecutorReadiness(worker, 'conn-2', report(1));
  assert.equal(code(() => f.claim('a', 'acq-1')), 'workspace_unavailable');
  f.store.recordExecutorReadiness(worker, conn, report(1, { free_disk_bytes: 1024 }));
  assert.equal(code(() => f.claim('a', 'acq-1')), 'worker_disk_full');
  f.store.recordExecutorReadiness(worker, conn, report(2, { workspace_available: false }));
  assert.equal(code(() => f.claim('a', 'acq-1')), 'workspace_unavailable');
  f.store.recordExecutorReadiness(worker, conn, report(3, { state: 'draining' }));
  assert.equal(code(() => f.claim('a', 'acq-1')), 'workspace_unavailable');
  f.store.recordExecutorReadiness(worker, conn, report(4, { run_window_ms: 30_000 }));
  assert.equal(code(() => f.claim('a', 'acq-1')), 'no_compatible_run_window', 'the executor stops sooner than the class-default run plus return reserve');
  assert.deepEqual(f.queueState('a'), before, 'refusals charge nothing, add no claim and no event');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM claims').get().n, 0);
  // A newer ready report with room is eligible, and the refused job kept its place.
  f.store.recordExecutorReadiness(worker, conn, report(5, { run_window_ms: 3_600_000 }));
  assert.ok(f.claim('a', 'acq-1').claim_id);
});

test('exact claim: a stale observation, a bad clock and a short job deadline refuse', t => {
  const f = fixture(t);
  f.store.recordExecutorReadiness(worker, conn, report(1, { valid_for_ms: 5000 }));
  assert.equal(code(() => f.claim('a', 'acq-1')), 'granted');
  f.store.abandon('a');
  f.tick(5001);
  assert.equal(code(() => f.claim('b', 'acq-2')), 'workspace_unavailable', 'an expired observation is not ready');
  f.store.recordExecutorReadiness(worker, conn, report(2));
  assert.equal(code(() => f.claim('b', 'acq-2')), 'granted');
  // A job whose own deadline is closer than duration plus reserve fits no window.
  f.store.db.prepare("UPDATE assignments SET valid_until=?,valid_until_source='owner' WHERE request_id='c'").run(new Date(f.now() + 5 * 60_000).toISOString());
  assert.equal(code(() => f.claim('c', 'acq-3', { capacity: 8 })), 'no_compatible_run_window');
});

test('replay of a granted exact claim is read-only even after the executor reports not ready', t => {
  const f = fixture(t);
  f.store.recordExecutorReadiness(worker, conn, report(1));
  const first = f.claim('a', 'acq-1');
  f.store.recordExecutorReadiness(worker, conn, report(2, { free_disk_bytes: 1 }));
  const before = f.store.db.prepare('SELECT * FROM claims').all();
  const replay = f.claim('a', 'acq-1');
  assert.equal(replay.duplicate, true);
  assert.equal(replay.claim_id, first.claim_id);
  assert.equal(replay.epoch, first.epoch);
  assert.deepEqual(f.store.db.prepare('SELECT * FROM claims').all(), before, 'no touch, no new epoch, no new grant');
  // A different acquisition on the held job is not a replay and is refused by readiness (nothing new can be granted).
  assert.equal(code(() => f.claim('a', 'acq-other')), 'worker_disk_full');
});

test('batch claim: each slot is refused with the readiness reason; a fresh acquisition after a newer ready report is granted', async t => {
  const f = fixture(t);
  const batch = (acquisitionId, next = 2) => f.store.claimBatch({ next, available: next, worker, subject, connectionId: conn, claimant: 'batch', acquisitionId, leaseMs: 60_000 },
    (id, acq, mode, cap) => f.store.claim(id, 'batch', subject, 8, null, worker, acq, 60_000, undefined, conn, mode, null, null, cap));
  const before = ['a', 'b'].map(f.queueState);
  f.store.recordExecutorReadiness(worker, conn, report(1, { free_disk_bytes: 5 }));
  const refused = await batch('acq-batch-1');
  assert.deepEqual(refused.claims, []);
  assert.deepEqual(refused.acquisition_receipt.slots.map(s => [s.status, s.reason]), [['not_granted', 'worker_disk_full'], ['not_granted', 'worker_disk_full']]);
  assert.deepEqual(['a', 'b'].map(f.queueState), before, 'queue position and credit are kept');
  // The refused plan is not reused: the same acquisition replays its refusal even once ready, a new one plans afresh.
  f.store.recordExecutorReadiness(worker, conn, report(2));
  assert.deepEqual((await batch('acq-batch-1')).claims, []);
  const granted = await batch('acq-batch-2');
  assert.deepEqual(granted.claims.map(c => c.request_id), ['a', 'b']);
});

test('last seat: an exact and a batch claim race for one released seat and exactly one commits; replay of either is stable', async t => {
  for (const order of ['exact-first', 'batch-first', 'unordered']) {
    const f = fixture(t, { ids: ['held', 'b', 'c'] });
    f.store.recordExecutorReadiness(worker, conn, report(1));
    const held = f.claim('held', 'acq-held', { capacity: 1 });
    assert.equal(code(() => f.claim('c', 'acq-full', { capacity: 1 })), 'capacity_full', 'the only seat is taken');
    f.store.finish('held', held.claim_id, 'completed', 'done', 'The fixture finished and reports a concrete result.', subject, null, worker, null, null, conn);
    const seat = () => f.store.db.prepare("SELECT c.request_id FROM claims c JOIN assignments a USING(request_id) WHERE c.state='active' AND a.status='claimed' AND c.worker=?").all(worker).map(r => r.request_id);
    assert.deepEqual(seat(), [], 'the seat is released');
    let exactRun;
    const exact = async () => { try { return { ok: f.claim('c', 'acq-exact', { capacity: 1, claimant: 'exact' }) }; } catch (error) { return { refused: error.code ?? error.message }; } };
    const batchOpts = { next: 1, available: 1, worker, subject, connectionId: conn, claimant: 'batch', acquisitionId: 'acq-batch', leaseMs: 60_000 };
    const grant = async (id, acq, mode, cap) => {
      if (order === 'exact-first') exactRun = await exact();
      return f.store.claim(id, 'batch', subject, 1, null, worker, acq, 60_000, undefined, conn, mode, null, null, cap);
    };
    const batchRun = f.store.claimBatch(batchOpts, grant);
    if (order === 'batch-first') { const batch = await batchRun; exactRun = await exact(); assert.equal(batch.claims.length, 1); }
    else if (order === 'unordered') exactRun = await exact();
    const batch = await batchRun;
    assert.equal(seat().length, 1, `${order}: exactly one grant commits for one seat`);
    assert.equal(f.store.db.prepare("SELECT count(*) n FROM claims WHERE request_id IN ('b','c')").get().n, 1);
    const exactWon = !!exactRun.ok;
    assert.equal(exactWon, seat()[0] === 'c');
    // With W1 live the chooser also refuses a claim of any job but the queue head, so the exact claim of 'c' loses at once; without it the first writer wins.
    if (!w1Live() && order === 'exact-first') assert.equal(exactWon, true);
    if (order === 'batch-first') assert.equal(exactWon, false);
    assert.equal(batch.claims.length, exactWon ? 0 : 1);
    // Replay of either returns the same stable receipt and spends nothing.
    f.store.recordExecutorReadiness(worker, conn, report(2, { workspace_available: false }));
    const rows = f.store.db.prepare('SELECT * FROM claims ORDER BY request_id').all();
    if (exactWon) {
      const again = f.claim('c', 'acq-exact', { capacity: 1, claimant: 'exact' });
      assert.deepEqual([again.claim_id, again.epoch, again.duplicate], [exactRun.ok.claim_id, exactRun.ok.epoch, true]);
    } else {
      assert.equal(exactRun.refused === 'capacity_full' || (w1Live() && exactRun.refused === 'allocation_order'), true, JSON.stringify(exactRun));
      assert.equal(batch.claims[0].request_id, 'b');
    }
    // The replay may only re-read the grant it already holds ('retry'); a fresh grant here would be refused by the guard anyway.
    const batchAgain = await f.store.claimBatch(batchOpts, (id, acq, mode, cap) => {
      assert.equal(mode, 'retry', 'a replay creates no grant');
      return f.store.claim(id, 'batch', subject, 1, null, worker, acq, 60_000, undefined, conn, mode, null, null, cap);
    });
    assert.deepEqual(batchAgain.acquisition_receipt, batch.acquisition_receipt);
    assert.deepEqual(batchAgain.claims.map(c => [c.claim_id, c.epoch]), batch.claims.map(c => [c.claim_id, c.epoch]));
    assert.deepEqual(f.store.db.prepare('SELECT * FROM claims ORDER BY request_id').all(), rows, `${order}: replay changes nothing`);
  }
});

test('expired resume is a fresh grant and passes readiness like a claim', t => {
  const f = fixture(t, { ids: ['job-1'], more: { resumeIdleMs: 1, capacity: 8, limits: { leaseMs: 3_600_000, laneCapacity: 8 } } });
  f.store.recordExecutorReadiness(worker, conn, report(1, { valid_for_ms: 120_000 }));
  f.claim('job-1', 'acq-held');
  f.tick(60_000 + 1000);
  f.store.recordExecutorReadiness(worker, conn, report(2, { free_disk_bytes: 1 }));
  const resume = () => f.store.resume('job-1', subject, conn);
  assert.equal(code(resume), 'worker_disk_full', 'an expired resume grants a new epoch, so it cannot skip the guard');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='job-1'").get().epoch, 1, 'a refused resume changes nothing');
  f.store.recordExecutorReadiness(worker, conn, report(3));
  assert.equal(code(resume), 'granted');
  assert.equal(f.store.db.prepare("SELECT epoch FROM claims WHERE request_id='job-1'").get().epoch, 2);
});

test('pinned checkout with prepared dependencies is an immutable requirement and needs exact trusted proof',async t=>{
  const cap='pinned_checkout_prepared_dependencies';
  assert.deepEqual(parseRequiredCapabilities([cap,cap]),[cap]);
  assert.throws(()=>parseReadinessReport(report(1,{[cap]:'verified'})),/unknown field/);
  const configure=(gate)=>{
    const f=fixture(t,{ids:[],gate});
    const payload={schema_version:1,request_id:'pinned',brief:'Inert checkout contract.',inputs:[],expected_output:'Result',execution_scope:'read-only'};
    const submit=required=>f.store.submit(payload,{mode:'none'},null,'owner',false,null,'normal',null,payload,null,'dot','worker','worker',required);
    submit([cap]);
    assert.deepEqual(f.store.get('pinned').required_capabilities,[cap]);
    assert.equal(submit(null).duplicate,true,'legacy omitted retry does not change the existing requirement');
    assert.throws(()=>submit(['identified_questions']),/already exists|not identical|conflict|different/);
    assert.deepEqual(f.store.get('pinned').required_capabilities,[cap]);
    return f;
  };
  const unavailable='pinned_checkout_prepared_dependencies_unavailable';
  for(const gate of [null,{enabled:true},{enabled:true,verifyPinnedCheckoutPreparedDependencies:()=>Promise.resolve(true)}]){
    const f=configure(gate);
    f.store.recordExecutorReadiness(worker,conn,report(1));
    assert.equal(code(()=>f.claim('pinned','attempt')),unavailable);
    assert.equal(f.queueState('pinned').claims,0);
  }
  const noProof=configure({enabled:true});
  const batch=await noProof.store.claimBatch({next:1,available:1,worker,subject,connectionId:conn,claimant:'batch',acquisitionId:'batch-pinned',leaseMs:60_000},
    (id,acq,mode,cap)=>noProof.store.claim(id,'batch',subject,8,null,worker,acq,60_000,undefined,conn,mode,null,null,cap));
  assert.deepEqual(batch.claims,[]);
  assert.deepEqual(batch.acquisition_receipt.slots.map(s=>s.reason),[unavailable]);
  const gate={enabled:true,verifyPinnedCheckoutPreparedDependencies:proof=>proof.worker===worker&&proof.connectionId===conn&&proof.generation===1&&proof.sequence===2};
  const f=configure(gate), before=f.queueState('pinned');
  f.store.recordExecutorReadiness(worker,conn,report(2));
  f.store.recordExecutorReadiness(worker,'conn-2',report(2));
  assert.equal(code(()=>f.claim('pinned','wrong',{connection:'conn-2'})),unavailable);
  f.store.recordExecutorReadiness(worker,conn,report(3));
  assert.equal(code(()=>f.claim('pinned','revoked')),unavailable);
  assert.deepEqual(f.queueState('pinned'),before,'refusal creates no claim or event and leaves queue position');
  const aged=configure(gate);
  aged.store.recordExecutorReadiness(worker,conn,report(2,{valid_for_ms:100}));
  aged.tick(101);
  assert.equal(code(()=>aged.claim('pinned','stale')),'workspace_unavailable');
  assert.equal(aged.queueState('pinned').claims,0);
  const retained=configure(gate);
  retained.store.recordExecutorReadiness(worker,conn,report(2));
  // A write by an old binary did not know the proof column; the exact stamp still fences it.
  retained.store.db.prepare('UPDATE executor_readiness SET generation=2,sequence=1 WHERE worker=? AND connection_id=?').run(worker,conn);
  assert.equal(code(()=>retained.claim('pinned','old-proof')),unavailable);
  const fresh=configure(gate);
  fresh.store.recordExecutorReadiness(worker,conn,report(2));
  assert.ok(fresh.claim('pinned','approved').claim_id);
});
