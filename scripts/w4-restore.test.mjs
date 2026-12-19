// W4 restore in v1 terms (v3 W4.2 "Restore must prove the latest accepted history", Amendment 2): an in-place restore goes ahead only
// when the witness checkpoint and the live history both show the copy is the latest state; otherwise `restore_unverified` and nothing
// changes. A permitted restore keeps the live sequence high-water and starts a new Store incarnation, and after any reopen the
// deadlines that came due while the bridge was stopped are settled, oldest first, before new work is admitted (W4-24).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { backupDatabase, restoreDatabase } from '../src/db-backup.mjs';
import { createRecoveryCatchup } from '../src/w4-restore.mjs';

const MIN = 60_000;
const scratch = process.env.TMPDIR ?? path.join(process.env.HOME, '.tmp');
fs.mkdirSync(scratch, { recursive: true });
const root = fs.mkdtempSync(path.join(scratch, 'w4-restore-'));
test.after(() => fs.rmSync(root, { recursive: true, force: true }));
let n = 0;
function home() {
  const dir = path.join(root, `h${++n}`), data = path.join(dir, 'data');
  fs.mkdirSync(data, { recursive: true });
  return { file: path.join(data, 'bridge.db'), witnessRoot: path.join(dir, 'witness'), backups: dir };
}
const payload = id => ({ schema_version: 1, request_id: id, brief: `restore test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' });
const submit = (s, id) => s.submit(payload(id), { mode: 'none' }, '', 'owner');
const open = (file, options = {}) => new Store(file, { elapsedNow: () => 0, bootId: 'restore-fixture', capacity: 6, ...options, settlement: { intervalMs: 0, ...options.settlement } });
const backup = (h, name) => backupDatabase(h.file, { out: path.join(h.backups, name), witnessRoot: h.witnessRoot }).path;
const restore = (h, copy) => restoreDatabase(h.file, copy, { supported: SUPPORTED_SCHEMA_VERSION, apply: true, witnessRoot: h.witnessRoot });
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read = (file, sql, ...args) => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare(sql).get(...args); } finally { db.close(); } };
const refusal = fn => { try { fn(); } catch (error) { return error; } return null; };

test('RestoreResurrectsSettledRow: a copy taken while an obligation was open cannot replace a Store that has settled it', () => {
  const h = home(), store = open(h.file);
  submit(store, 'job-1');
  store.transaction(() => store.settlement.reserveObligationInTransaction({ kind: 'proposal', obligationId: 'prop-1', dueMs: store.nowMs() + 30 * MIN }));
  const copy = backup(h, 'open.bak');
  // Only the settlement decision changes: no job, claim or report row moves.
  assert.equal(store.transaction(() => store.settlement.settleObligationInTransaction('proposal', 'prop-1', 'completed')), true);
  store.db.close();
  const before = sha(h.file);
  const error = refusal(() => restore(h, copy));
  assert.equal(error?.code, 'restore_unverified');
  assert.equal(error.reason, 'rollback_past_new_commit');
  assert.match(error.message, /^restore_unverified: rollback_past_new_commit: .*settled ones.*Nothing was changed/s);
  assert.equal(sha(h.file), before, 'the live database is untouched');
  assert.equal(read(h.file, "SELECT state FROM settlement_envelopes WHERE kind='proposal' AND obligation_id='prop-1'").state, 'settled');
});

test('RollbackPastNewCommit: a copy older than an accepted job is refused and the job stays', () => {
  const h = home(), store = open(h.file);
  submit(store, 'job-old');
  const copy = backup(h, 'older.bak');
  submit(store, 'job-new');
  store.db.close();
  const before = sha(h.file);
  const error = refusal(() => restore(h, copy));
  assert.equal(error?.code, 'restore_unverified');
  assert.equal(error.reason, 'rollback_past_new_commit');
  assert.equal(sha(h.file), before);
  assert.ok(read(h.file, "SELECT 1 x FROM assignments WHERE request_id='job-new'"));
});

// Rv3-D (v3 line 437): catch-up is per-owner monotonically sequenced and an old database misses no event. Protocol event numbers are max+1 per
// job, so a restore that brought back fewer events would hand the same numbers out again with other content. Events recorded after the copy
// are covered rows (fact_digest), so that restore is refused and the live numbering stays.
test('a copy taken before later protocol events cannot replace the Store, so no event number is issued twice', () => {
  const h = home(), store = open(h.file), id = 'protocol-events';
  const p = { ...payload(id), protocol: { profile: 'job-v0', source: 's', scope: 'scope', policy: 'p', destination: 'owner-inbox', retain_until_ms: store.nowMs() + 60 * MIN } };
  store.submit(p, { mode: 'none' }, null, 'owner', false, null, 'normal', null, p, null, 'dot', 'worker');
  for (let i = 0; i < 5; i++) store.transaction(() => store.protocolEventInTransaction(id, 'progress', { i }));
  const copy = backup(h, 'events.bak'), atCopy = store.protocolFacts(id).length;
  // Only protocol events are added: no job, claim, report or settlement row moves.
  assert.deepEqual([8, 9].map(i => store.transaction(() => store.protocolEventInTransaction(id, 'progress', { i }))), [atCopy + 1, atCopy + 2]);
  store.db.close();
  const before = sha(h.file);
  const error = refusal(() => restore(h, copy));
  assert.equal(error?.code, 'restore_unverified');
  assert.equal(error.reason, 'rollback_past_new_commit');
  assert.match(error.message, /protocol_events/);
  assert.equal(sha(h.file), before, 'the live database is untouched');
  const again = open(h.file);
  assert.equal(again.transaction(() => again.protocolEventInTransaction(id, 'progress', { i: 10 })), atCopy + 3, 'the next event follows the live high-water');
  again.db.close();
});

test('with no readable live database nothing proves the copy is latest, so it is restore_unverified', () => {
  for (const damage of ['missing', 'unreadable']) {
    const h = home(), store = open(h.file);
    submit(store, `job-${damage}`);
    const copy = backup(h, 'latest.bak');
    store.db.close();
    for (const tail of ['-wal', '-shm']) fs.rmSync(h.file + tail, { force: true });
    if (damage === 'missing') fs.rmSync(h.file);
    else fs.writeFileSync(h.file, 'not a database');
    const error = refusal(() => restore(h, copy));
    assert.equal(error?.code, 'restore_unverified', damage);
    assert.equal(error.reason, 'live_state_unreadable', damage);
    if (damage === 'missing') assert.equal(fs.existsSync(h.file), false, 'nothing was put in place');
    else assert.equal(fs.readFileSync(h.file, 'utf8'), 'not a database', 'the damaged file is untouched');
    // The plan says the same before --yes.
    const plan = restoreDatabase(h.file, copy, { supported: SUPPORTED_SCHEMA_VERSION, witnessRoot: h.witnessRoot });
    assert.equal(plan.witness.ok, false);
    assert.equal(plan.witness.code, 'restore_unverified');
  }
});

test('a permitted restore keeps the live sequence high-water and starts a new Store incarnation', () => {
  const h = home(), store = open(h.file);
  store.settlement.drain();
  submit(store, 'job-a');
  const copy = backup(h, 'same.bak');
  const oldIncarnation = store.db.prepare('SELECT incarnation FROM settlement_service WHERE id=1').get().incarnation;
  // A sequence was used and its row removed after the copy (no history row changed), so the live high-water is above the copy's.
  store.db.prepare("UPDATE sqlite_sequence SET seq=seq+7 WHERE name='settlement_envelopes'").run();
  const high = store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name='settlement_envelopes'").get().seq;
  store.db.close();
  const plan = restore(h, copy);
  assert.equal(plan.applied, true);
  assert.equal(plan.carried.sequences.settlement_envelopes, high);
  assert.equal(read(h.file, "SELECT seq FROM sqlite_sequence WHERE name='settlement_envelopes'").seq, high);
  const incarnation = read(h.file, 'SELECT incarnation FROM settlement_service WHERE id=1').incarnation;
  assert.notEqual(incarnation, oldIncarnation);
  assert.equal(incarnation, plan.carried.incarnation);
  const again = open(h.file);
  submit(again, 'job-b');
  const e = again.db.prepare("SELECT seq, incarnation FROM settlement_envelopes WHERE request_id='job-b'").get();
  assert.ok(e.seq > high, `new sequence ${e.seq} is above the protected high-water ${high}`);
  assert.equal(e.incarnation, incarnation, 'rows written after the restore carry the new incarnation');
  again.db.close();
});

test('W4-24: deadlines that came due while stopped are settled oldest first before new work is admitted', () => {
  const h = home(), c={ wall: Date.now(), mono: 1000 };
  const clock = { now: () => c.wall, elapsedNow: () => c.mono, wallNow: () => c.wall };
  const first = open(h.file, { ...clock, settlement: { horizonMs: 10 * MIN } });
  first.settlement.drain();
  const originalBoot = first.db.prepare('SELECT anchor_boot FROM settlement_clock WHERE id=1').get().anchor_boot;
  const ids = ['due-1', 'due-2', 'due-3', 'due-4', 'due-5'];
  for (const id of ids) submit(first, id);
  first.db.close();
  // Reopen 20 minutes later: every job is past its 10-minute deadline.
  c.wall += 20 * MIN; c.mono += 20 * MIN;
  const later = c.wall;
  const store = open(h.file, { ...clock, settlement: { horizonMs: 10 * MIN, budget: 2, maxOldestDueAgeMs: 1_000_000 } });
  assert.equal(store.db.prepare('SELECT anchor_boot FROM settlement_clock WHERE id=1').get().anchor_boot, originalBoot);
  assert.equal(store.settlement.readClock().status,'verified','original boot and elapsed relation still match');
  const state = id => store.db.prepare("SELECT state, outcome FROM settlement_envelopes WHERE request_id=?").get(id);
  // M-465: intake is held from open, before the first drain arms anything.
  assert.equal(refusal(() => submit(store, 'fresh-0'))?.reason, 'recovery-backlog', 'held before first drain');
  assert.deepEqual(store.settlement.status().recovery, { backlog_at_open: 5, bound_ms: 62_000, remaining: 5, elapsed_ms: 0 });
  const firstRound = store.settlement.drain();
  assert.equal(firstRound.removed, 2, JSON.stringify(firstRound));
  assert.deepEqual(ids.map(id => state(id).state), ['settled', 'settled', 'open', 'open', 'open'], 'the oldest deadlines are served first');
  const held = refusal(() => submit(store, 'fresh-1'));
  assert.equal(held?.code, 'settlement_service_unverified');
  assert.equal(held.reason, 'recovery-backlog');
  assert.match(held.message, /settling 3 deadlines that came due while it was stopped/);
  assert.equal(store.db.prepare("SELECT 1 FROM assignments WHERE request_id='fresh-1'").get(), undefined, 'a held submit leaves no job');
  const slot = refusal(() => store.transaction(() => store.settlement.reserveObligationInTransaction({ kind: 'batch_slot', obligationId: 'slot-1', dueMs: later + 5 * MIN })));
  assert.equal(slot?.reason, 'recovery-backlog', 'a new batch slot is intake too');
  assert.deepEqual(store.settlement.status().recovery, { backlog_at_open: 5, bound_ms: 62_000, remaining: 3, elapsed_ms: 0 });
  store.settlement.drain();
  assert.equal(refusal(() => submit(store, 'fresh-1'))?.reason, 'recovery-backlog');
  store.settlement.drain();
  assert.ok(ids.every(id => state(id).outcome === 'capacity_timeout'));
  submit(store, 'fresh-1');
  assert.ok(store.db.prepare("SELECT 1 FROM settlement_envelopes WHERE request_id='fresh-1' AND state='open'").get(), 'intake reopened');
  assert.equal(store.settlement.status().recovery.caught_up_ms, 0);
  store.db.close();
});

test('W4-24: a bridge that opens with nothing overdue admits at once', () => {
  const h = home(), store = open(h.file, { settlement: { horizonMs: 10 * MIN } });
  store.settlement.drain();
  submit(store, 'early');
  store.db.close();
  const again = open(h.file, { settlement: { horizonMs: 10 * MIN } });
  again.settlement.drain();
  submit(again, 'next');
  assert.equal(again.settlement.status().recovery, undefined);
  again.db.close();
});

test('M-465: bound includes clock uncertainty S and requalify time; no missed_by during requalify', () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE settlement_envelopes (tenant TEXT, state TEXT, due_ms INTEGER)");
  for (let i = 0; i < 5; i++) db.prepare("INSERT INTO settlement_envelopes VALUES ('local','open',?)").run(i);
  const r = createRecoveryCatchup({ db, tenant: 'local', openedMs: 1_000, budget: 2, intervalMs: 5_000, uncertaintyMs: 2_000 });
  // Held at construction, before any arm()/drain; bound = S 2000 + requalify 60000 + ceil(5/2)*5000.
  assert.deepEqual(r.held(1_000), { remaining: 5, oldest_due_ms: 0, bound_ms: 77_000 });
  // A no-boot-id host requalifies for 60s on every restart: that is inside the bound, not a miss.
  assert.equal(r.status(61_000).missed_by_ms, undefined);
  assert.equal(r.status(78_001).missed_by_ms, 1);
  db.close();
});

test('W4 restored authority preserves the original deadline and boot witness before opening intake', () => {
  const h=home(), clock={wall:Date.now(),mono:10000,boot:'fixture-a'};
  const start=()=>open(h.file,{elapsedNow:()=>clock.mono,wallNow:()=>clock.wall,bootId:clock.boot,
    settlement:{horizonMs:10*MIN}});
  const first=start();
  first.settlement.drain();
  submit(first,'restored-clock');
  const due=first.db.prepare("SELECT due_ms FROM settlement_envelopes WHERE request_id='restored-clock'").get().due_ms;
  const copy=backup(h,'authority.bak');
  first.db.close();
  assert.equal(restore(h,copy).applied,true);
  Object.assign(clock,{boot:'fixture-b',mono:100,wall:clock.wall+30*MIN});
  const again=start();
  try {
    assert.equal(refusal(()=>submit(again,'no-restart-grace'))?.code,'clock_unverified');
    assert.equal(again.settlement.readClock().reason,'boot_changed');
    assert.deepEqual(again.settlement.drain().ended,[]);
    const row=()=>again.db.prepare("SELECT due_ms,state FROM settlement_envelopes WHERE request_id='restored-clock'").get();
    assert.deepEqual({...row()},{due_ms:due,state:'open'});
    clock.mono+=2*MIN;clock.wall+=2*MIN;
    assert.deepEqual(again.settlement.drain().ended,[], 'boot-local stability is not time continuity');
    assert.equal(again.settlement.attestClock('test').status,'draining');
    assert.deepEqual(again.settlement.drain().ended,['restored-clock']);
    assert.deepEqual({...row()},{due_ms:due,state:'settled'});
  } finally { again.db.close(); }
});
