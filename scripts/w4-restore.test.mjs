// W4 restore in v1 terms (v3 W4.2 "Restore must prove the latest accepted history", Amendment 2): an in-place restore goes ahead only
// when the witness checkpoint and the live history both show the copy is the latest state; otherwise `restore_unverified` and nothing
// changes. A permitted restore keeps the live sequence high-water and starts a new Store incarnation, and after any reopen the
// deadlines that came due while the bridge was stopped are settled, oldest first, before new work is admitted (W4-24).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Store, SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { backupDatabase, inspectDatabase, restoreDatabase } from '../src/db-backup.mjs';
import { createRecoveryCatchup } from '../src/w4-restore.mjs';
import { checkRestore, compareRetainedEffects, historyState, homeIdOf, latestWitness, writeWitness } from '../src/restore-witness.mjs';

const MIN = 60_000;
const scratch = process.env.TMPDIR ?? path.join(process.env.HOME, '.tmp');
fs.mkdirSync(scratch, { recursive: true });
const root = fs.mkdtempSync(path.join(scratch, 'w4-restore-'));
// Keep the CLI fixture's Unix socket path short even when CI gives a long TMPDIR, but only
// create that directory when a CLI fixture actually runs: importing this file must not fail
// (or leave a directory) on a host without a usable POSIX temp directory. Prefer the short
// POSIX path, then the platform temp directory, then the scratch root above.
let cliRoot = null;
function cliFixtureRoot() {
  if (cliRoot) return cliRoot;
  const candidates = [...new Set([...(process.platform === 'win32' ? [] : ['/tmp']), os.tmpdir(), scratch])];
  let lastError;
  for (const candidate of candidates) {
    try { return cliRoot = fs.mkdtempSync(path.join(candidate, 'w4-cli-')); } catch (error) { lastError = error; }
  }
  throw lastError;
}
test.after(() => { for (const dir of [root, cliRoot]) if (dir) fs.rmSync(dir, { recursive: true, force: true }); });
let n = 0;
function home() {
  const dir = path.join(root, `h${++n}`), data = path.join(dir, 'data');
  fs.mkdirSync(data, { recursive: true });
  return { file: path.join(data, 'bridge.db'), witnessRoot: path.join(dir, 'witness'), backups: dir };
}
const payload = id => ({ schema_version: 1, request_id: id, brief: `restore test ${id}`, inputs: [], expected_output: 'findings', execution_scope: 'read-only' });
const submit = (s, id) => s.submit(payload(id), { mode: 'none' }, '', 'owner');
// Pin one boot and a monotonic source that moves with the fixture wall clock, so a reopen
// (including after a restore) is the same boot the clock anchor was written under, never a
// boot_changed freeze the drain would have to requalify or attest its way out of.
const FIXTURE_BOOT = 'w4-restore-fixture-boot';
const open = (file, options = {}) => new Store(file, { bootId: FIXTURE_BOOT, elapsedNow: () => (options.now ? options.now() : Date.now()), capacity: 6, ...options, settlement: { intervalMs: 0, maxOldestDueAgeMs: 1_000_000, ...options.settlement } });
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
    // Row r091-restore-fail-closed-start: a missing live database may be the mark of an interrupted restore, so it refuses
    // as restore_recovery_required before any copy is put in place; a damaged file still reports restore_unverified.
    if (damage === 'missing') {
      assert.equal(error?.code, 'restore_recovery_required', damage);
      assert.equal(fs.existsSync(h.file), false, 'nothing was put in place');
      continue;
    }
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

// The schedule is an inert sequence of fixture times, not an installed timer.
// Run the distributed entrypoint with only synthetic data/config/witness paths;
// no server listens on this home's private administrative socket.
function scheduledHome() {
  const outer = path.join(cliFixtureRoot(), `scheduled-${++n}`), bridge = path.join(outer, 'bridge');
  const data = path.join(bridge, '.local/share/dalan'), configRoot = path.join(bridge, '.config/dalan');
  const witnessRoot = path.join(outer, 'witness'), file = path.join(data, 'bridge.db');
  for (const dir of [data, configRoot]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const userProbeHome = path.join(outer, 'operator');
  fs.mkdirSync(userProbeHome, { mode: 0o700 });
  // Redirect the optional systemd hint to the empty operator home. Allow
  // only the real stopped-service check at this fixture's absent Unix socket.
  const socket = path.join(data, 'admin.sock'), guard = path.join(outer, 'fixture-user.mjs');
  assert.equal(fs.existsSync(socket), false);
  fs.writeFileSync(guard, `import os from 'node:os'; import net from 'node:net'; import { syncBuiltinESMExports } from 'node:module';
os.userInfo = () => Object.freeze({ homedir: ${JSON.stringify(userProbeHome)} });
const connect = net.connect;
net.connect = net.createConnection = (target, ...args) => {
  if (target !== ${JSON.stringify(socket)}) throw new Error('unexpected connection outside the restore fixture');
  return connect(target, ...args);
};
syncBuiltinESMExports();\n`, { mode: 0o600 });
  const env = {
    HOME: userProbeHome, TMPDIR: outer, PATH: path.dirname(process.execPath),
    DALAN_HOME: bridge, DALAN_NO_FOLLOW: '1', DALAN_CONSUMER: 'owner-digest', DALAN_WITNESS_DIR: witnessRoot,
    XDG_CONFIG_HOME: path.join(outer, 'xdg-config'), XDG_DATA_HOME: path.join(outer, 'xdg-data'),
    XDG_STATE_HOME: path.join(outer, 'xdg-state'), XDG_RUNTIME_DIR: outer,
  };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', guard,
      fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url)), ...args, '--json'],
    { env, cwd: outer, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(r.error);
    assert.equal(r.signal, null, r.stderr);
    return r;
  };
  const json = (...args) => {
    const r = cli(...args);
    assert.equal(r.status, 0, r.stderr || r.stdout);
    return JSON.parse(r.stdout);
  };
  return { outer, data, file, socket, cli, json, witnessRoot,
    checkpoint: now => backupDatabase(file, { now, witnessRoot, configRoot }),
    latest: () => latestWitness(witnessRoot, homeIdOf(file)),
  };
}

test('the installed restore verifies the oldest matching scheduled copy before draining original deadlines in order', () => {
  const h = scheduledHome(), t = Date.UTC(2026, 0, 15, 12);
  const ids = Object.fromEntries(['next', 'middle', 'old-a', 'old-b', 'future'].map(key => [key, `scheduled-${n}-${key}`]));
  // Deadline order intentionally differs from sequence order; two deadlines tie.
  const first = open(h.file, { now: () => t, settlement: { horizonMs: 20 * MIN } });
  try {
    submit(first, ids.middle);
    // A row already settled before either copy: the restore and the drain after it must
    // neither resurrect it to open nor replay its settlement.
    first.transaction(() => first.settlement.reserveObligationInTransaction({ kind: 'proposal', obligationId: 'settled-before-copy', dueMs: t + 5 * MIN }));
    assert.equal(first.transaction(() => first.settlement.settleObligationInTransaction('proposal', 'settled-before-copy', 'completed')), true);
    first.settlement.drain(); // anchor the clock so a reopen is the same boot and relation, not a missing anchor
  } finally { first.db.close(); }
  const settledRow = () => read(h.file, "SELECT seq, state, outcome FROM settlement_envelopes WHERE kind='proposal' AND obligation_id='settled-before-copy'");
  const settledBefore = settledRow();
  assert.deepEqual([settledBefore.state, settledBefore.outcome], ['settled', 'completed']);
  const earlier = open(h.file, { now: () => t + MIN, settlement: { horizonMs: 10 * MIN } });
  try { submit(earlier, ids['old-a']); submit(earlier, ids['old-b']); earlier.settlement.drain(); } finally { earlier.db.close(); }
  const future = open(h.file, { now: () => t + 2 * MIN, settlement: { horizonMs: 90 * MIN } });
  try { submit(future, ids.future); future.settlement.drain(); } finally { future.db.close(); }

  // Neither scheduled snapshot creates accepted work. The newer signature
  // attests the same contents as the oldest copy (which still has due originals).
  const oldest = h.checkpoint(t + 12 * MIN), newest = h.checkpoint(t + 13 * MIN);
  assert.ok(newest.witness_generation > oldest.witness_generation);
  assert.deepEqual(h.json('restore', '--list').copies.map(c => c.path), [newest.path, oldest.path]);
  const prior = sha(h.file), oldIncarnation = read(h.file, 'SELECT incarnation FROM settlement_service WHERE id=1').incarnation;
  const lastSeq = read(h.file, 'SELECT max(seq) AS n FROM settlement_envelopes').n;
  const witnessed = h.latest();
  assert.equal(witnessed.witness_generation, newest.witness_generation);
  const plan = h.json('restore', oldest.path);
  assert.equal(plan.applied, false);
  assert.equal(plan.witness.ok, true);
  assert.equal(plan.witness.generation, newest.witness_generation, 'the older file needs the newest witness, not its old signature');
  assert.equal(sha(h.file), prior, 'the plan was read-only');

  const restored = h.json('restore', oldest.path, '--yes');
  assert.equal(restored.applied, true);
  assert.equal(restored.backup.path, oldest.path);
  assert.equal(restored.restore_qualification.status, 'verified_in_place');
  assert.equal(restored.restore_qualification.witness_generation, newest.witness_generation);
  assert.equal(restored.restore_check.ok, true, 'real staged restore-check ran on the synthetic install');
  assert.equal(JSON.parse(restored.restore_check.output).assignments, 4);
  assert.equal(sha(restored.moved_aside), prior, 'the source database stays at the kept path');
  const incarnation = read(h.file, 'SELECT incarnation FROM settlement_service WHERE id=1').incarnation;
  assert.equal(incarnation, restored.carried.incarnation);
  assert.notEqual(incarnation, oldIncarnation);
  // The restore must not rewrite or regress the witness it was qualified against, and the
  // row settled before the copy stays settled with its original outcome and sequence.
  assert.deepEqual(h.latest(), witnessed, 'latest witness generation and content unchanged by the restore');
  assert.deepEqual(settledRow(), settledBefore, 'settled row not resurrected by the restore');

  const store = open(h.file, { now: () => t + 25 * MIN, elapsedNow: () => t + 25 * MIN, settlement: { budget: 1, horizonMs: 90 * MIN } });
  try {
    const state = id => store.db.prepare('SELECT state, outcome FROM settlement_envelopes WHERE request_id=?').get(id);
    assert.equal(store.settlement.status().recovery.backlog_at_open, 3, 'the original three overdue envelopes count, not the future fourth');
    const ordered = [ids['old-a'], ids['old-b'], ids.middle];
    for (let i = 0; i < ordered.length; i++) {
      assert.match(refusal(() => submit(store, ids.next))?.reason, /^(recovery-backlog|due-overdue)$/); // with a verified clock anchor the overdue gate names it first
      assert.equal(store.db.prepare('SELECT 1 FROM assignments WHERE request_id=?').get(ids.next), undefined);
      assert.equal(store.settlement.drain().removed, 1);
      assert.deepEqual(ordered.map(id => state(id).state), ordered.map((_, j) => j <= i ? 'settled' : 'open'));
      assert.equal(state(ordered[i]).outcome, 'capacity_timeout');
      assert.equal(state(ids.future).state, 'open');
    }
    assert.deepEqual(settledRow(), settledBefore, 'settled row not replayed by the post-restore drain');
    // The drain ran under the pinned boot/monotonic source, with no boot_changed freeze:
    // the persisted anchor names that boot and its monotonic reading tracks the wall clock.
    const anchor = store.db.prepare('SELECT anchor_boot, anchor_wall_ms, anchor_mono_ms FROM settlement_clock WHERE id=1').get();
    assert.equal(anchor.anchor_boot, FIXTURE_BOOT);
    assert.equal(anchor.anchor_wall_ms - anchor.anchor_mono_ms, 0, 'monotonic source tracks the fixture wall clock');
    assert.equal(store.settlement.status().clock.state, 'verified');
    submit(store, ids.next);
    const after = store.db.prepare('SELECT seq, incarnation FROM settlement_envelopes WHERE request_id=?').get(ids.next);
    assert.ok(after.seq > lastSeq);
    assert.equal(after.incarnation, incarnation);
  } finally { store.db.close(); }
});

test('the installed restore refuses the oldest scheduled copy after accepted history advances, but permits a marked read-only archive', () => {
  const h = scheduledHome(), t = Date.UTC(2026, 0, 16, 12);
  const firstId = `stale-fixture-${n}-first`, retainedId = `stale-fixture-${n}-retained`;
  const before = open(h.file, { now: () => t, elapsedNow: () => t, settlement: { horizonMs: 10 * MIN } });
  try { submit(before, firstId); before.settlement.drain(); } finally { before.db.close(); }
  const oldest = h.checkpoint(t + MIN);
  const next = open(h.file, { now: () => t + 2 * MIN, elapsedNow: () => t + 2 * MIN, settlement: { horizonMs: 10 * MIN } });
  try { submit(next, retainedId); next.settlement.drain(); } finally { next.db.close(); }
  const prior = sha(h.file);
  function assertRefused(reason) {
    const plan = h.json('restore', oldest.path);
    assert.equal(plan.applied, false);
    assert.equal(plan.witness.code, 'restore_unverified');
    assert.match(plan.witness.message, new RegExp(reason));
    const rejected = h.cli('restore', oldest.path, '--yes');
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr || rejected.stdout, new RegExp(`restore_unverified: ${reason}`));
    assert.equal(sha(h.file), prior);
    assert.ok(read(h.file, 'SELECT 1 AS kept FROM assignments WHERE request_id=?', retainedId));
    assert.ok(!fs.readdirSync(h.data).some(entry => entry.startsWith('bridge.db.replaced-')));
  }
  // First the copy still matches the latest signature, but not the retained
  // Store. Taking a new checkpoint then makes the signature disagree too.
  assert.equal(h.latest().witness_generation, oldest.witness_generation);
  assertRefused('rollback_past_new_commit');
  const later = h.checkpoint(t + 3 * MIN);
  assert.deepEqual(h.json('restore', '--list').copies.map(c => c.path), [later.path, oldest.path]);
  const witnessed = h.latest();
  assert.equal(witnessed.witness_generation, later.witness_generation);
  assertRefused('restore_witness_mismatch');

  const archive = path.join(h.outer, 'oldest-archive.db');
  const archived = h.json('restore', oldest.path, '--archive', archive);
  assert.equal(archived.archived, archive);
  assert.equal(archived.applied, false);
  assert.equal(fs.statSync(archive).mode & 0o777, 0o400);
  assert.equal(inspectDatabase(archive).archive, true);
  assert.ok(read(archive, 'SELECT 1 AS kept FROM assignments WHERE request_id=?', firstId));
  assert.equal(read(archive, 'SELECT 1 AS kept FROM assignments WHERE request_id=?', retainedId), undefined);
  assert.equal(sha(h.file), prior);
  assert.deepEqual(h.latest(), witnessed, 'archive does not move or rewrite the current witness');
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

test('F32/R30: readable retained effect evidence outside the older shape is not comparable',()=>{
  const h=home();
  // Independent synthetic files: no migration, rollback, remote effect or service.
  const old=path.join(h.backups,'before.sqlite');
  const candidateDb=new DatabaseSync(old);
  candidateDb.exec('CREATE TABLE fixture_marker(id INTEGER PRIMARY KEY)');
  candidateDb.close();
  const newer=new DatabaseSync(h.file);
  newer.exec(`CREATE TABLE fixture_marker(id INTEGER PRIMARY KEY);
    CREATE TABLE outbound_a2a_operations(op_id TEXT PRIMARY KEY,status TEXT);
    INSERT INTO outbound_a2a_operations VALUES('fixture-only','uncertain');`);
  newer.close();
  const candidate=historyState(old), live=historyState(h.file,{shape:candidate.fact_shape});
  assert.equal(candidate.fact_digest,live.fact_digest,'the old projection misses this evidence');
  writeWitness(h.witnessRoot,homeIdOf(h.file),{kind:'backup',state:candidate,issuer:null,copy:path.basename(old)});
  const before=sha(h.file);
  assert.throws(()=>checkRestore({witnessRoot:h.witnessRoot,homeId:homeIdOf(h.file),candidate,issuer:null,live}),
    error=>error.code==='restore_unverified'&&error.reason==='retained_effect_evidence_incomparable'
      &&error.message.includes('outbound_a2a_operations')&&JSON.stringify(error.tables)===JSON.stringify(['outbound_a2a_operations']));
  assert.equal(sha(h.file),before,'the read-only verdict never mutates the retained state');
  assert.equal(read(h.file,"SELECT status FROM outbound_a2a_operations WHERE op_id='fixture-only'").status,'uncertain');
});

test('F32/R30: comparable retained evidence observes an effect without converting uncertainty into a stop',()=>{
  const h=home(), old=path.join(h.backups,'before-ack.sqlite');
  const sql='CREATE TABLE outbound_a2a_operations(op_id TEXT PRIMARY KEY,status TEXT);';
  for(const [file,status] of [[old,'uncertain'],[h.file,'bound']]) {
    const db=new DatabaseSync(file);
    db.exec(sql);
    db.prepare('INSERT INTO outbound_a2a_operations VALUES (?,?)').run('fixture-only',status);
    db.close();
  }
  const candidate=historyState(old), current=historyState(h.file);
  assert.equal(compareRetainedEffects(candidate,candidate),null);
  assert.deepEqual(compareRetainedEffects(candidate,current),{code:'rollback_past_new_commit',tables:['outbound_a2a_operations']});
  assert.equal(read(old,'SELECT status FROM outbound_a2a_operations').status,'uncertain');
  assert.equal(read(h.file,'SELECT status FROM outbound_a2a_operations').status,'bound');
});

test('the installed restore refuses while a bridge is listening on the admin socket, leaving the live database and witness unchanged', async () => {
  const h = scheduledHome(), t = Date.UTC(2026, 0, 17, 12), id = `live-writer-${n}`;
  const store = open(h.file, { now: () => t, settlement: { horizonMs: 10 * MIN } });
  try { submit(store, id); } finally { store.db.close(); }
  const copy = h.checkpoint(t + MIN), witnessed = h.latest(), prior = sha(h.file);
  // An old writer / live bridge still holding this home: something listens on its admin
  // socket. The proof above is stopped-service only unless this fence refuses the swap.
  const server = net.createServer(socket => socket.destroy());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(h.socket, resolve); });
  try {
    const rejected = h.cli('restore', copy.path, '--yes');
    assert.notEqual(rejected.status, 0, rejected.stdout);
    assert.match(rejected.stderr || rejected.stdout, /the Dalan service for this home is running, and it must be stopped before its database is replaced/);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(h.socket, { force: true });
  }
  assert.equal(sha(h.file), prior, 'the live database is untouched');
  assert.deepEqual(h.latest(), witnessed, 'the witness is unchanged');
  assert.ok(read(h.file, 'SELECT 1 AS kept FROM assignments WHERE request_id=?', id));
  assert.ok(!fs.readdirSync(h.data).some(entry => entry.startsWith('bridge.db.replaced-')), 'nothing was moved aside');
});
