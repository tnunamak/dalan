import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openSealed, readOwnerKey, sealFile, snapshotKey } from './upgrade-snapshot.mjs';
import os from 'node:os';
import { checkRestore, compareRetainedEffects, defaultWitnessRoot, historyState, homeIdOf, latestWitness, witnessInsideHome, witnessRootFor, writeWitness } from './restore-witness.mjs';

const scratch = process.env.TMPDIR ?? path.join(process.env.HOME, '.tmp');
fs.mkdirSync(scratch, { recursive: true });
const tmp = () => fs.mkdtempSync(path.join(scratch, 'snap-'));
const KEY = snapshotKey(Buffer.alloc(32, 3));
const roundTrip = (dir, bytes, key = KEY) => {
  const plain = path.join(dir, `p-${bytes.length}`), sealed = `${plain}.sealed`, out = `${plain}.out`;
  fs.writeFileSync(plain, bytes);
  sealFile(plain, sealed, key, { kind: 'pre-upgrade', schema: 1 });
  return { sealed, out };
};

test('a sealed copy round-trips at, below and above the chunk size and holds no plain text', () => {
  const dir = tmp();
  for (const size of [0, 1, (1 << 20) - 1, 1 << 20, (1 << 20) + 1, 3 * (1 << 20) + 17]) {
    const bytes = randomBytes(size), { sealed, out } = roundTrip(dir, bytes);
    assert.equal(fs.statSync(sealed).mode & 0o777, 0o600);
    openSealed(sealed, KEY, out);
    assert.ok(bytes.equals(fs.readFileSync(out)), `size ${size}`);
  }
  const text = Buffer.from('the owner data '.repeat(1000)), { sealed } = roundTrip(dir, text);
  assert.ok(!fs.readFileSync(sealed).includes('owner data'));
  fs.rmSync(dir, { recursive: true });
});

test('sealing stops with an error if the plain file shrinks during the read', () => {
  const dir = tmp(), plain = path.join(dir, 'p'), sealed = `${plain}.sealed`;
  fs.writeFileSync(plain, Buffer.alloc(10, 1));
  let zeroReads = 0, source = null;
  // Simulate truncation after fstat: every read of the plain file hits end-of-file before the recorded size. After a few
  // empty reads, throw a sentinel so an unfixed loop fails this test instead of running forever. Only reads of the plain
  // file are cut: the writer's readback of its own output reads the real bytes.
  const io = { ...fs,
    openSync: (file, ...rest) => { const fd = fs.openSync(file, ...rest); if (file === plain) source = fd; return fd; },
    readSync: (fd, ...rest) => { if (fd !== source) return fs.readSync(fd, ...rest); zeroReads += 1; if (zeroReads > 5) throw new Error('sentinel: sealFile kept reading at end-of-file'); return 0; } };
  assert.throws(() => sealFile(plain, sealed, KEY, { kind: 'pre-upgrade', schema: 1 }, { io }), /shrank|ended before/);
  assert.equal(zeroReads, 1, 'stops at the first empty read');
  assert.equal(fs.existsSync(sealed), false, 'a cut-short sealed copy is removed, not left readable as sealed');
  sealFile(plain, sealed, KEY, { kind: 'pre-upgrade', schema: 1 });
  openSealed(sealed, KEY, `${plain}.out`);
  fs.rmSync(dir, { recursive: true });
});

test('sealing refuses a plain file that grows or is rewritten during the read, and leaves no sealed copy', () => {
  for (const change of [file => fs.appendFileSync(file, 'more'), file => { const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, Buffer.from([9]), 0, 1, 0); fs.closeSync(fd); }]) {
    const dir = tmp(), plain = path.join(dir, 'p'), sealed = `${plain}.sealed`;
    fs.writeFileSync(plain, Buffer.alloc(10, 1));
    const realReadSync = fs.readSync;
    fs.readSync = (...args) => { fs.readSync = realReadSync; const length = realReadSync(...args); change(plain); return length; };
    try { assert.throws(() => sealFile(plain, sealed, KEY, { kind: 'pre-upgrade', schema: 1 }), /changed during the read/); } finally { fs.readSync = realReadSync; }
    assert.equal(fs.existsSync(sealed), false);
    fs.rmSync(dir, { recursive: true });
  }
});

test('a sealed copy that is changed, reordered, cut short or opened with another key is refused', () => {
  const dir = tmp(), bytes = randomBytes(3 * (1 << 20) + 5), { sealed, out } = roundTrip(dir, bytes), good = fs.readFileSync(sealed);
  const refuses = (content, code) => {
    fs.writeFileSync(sealed, content);
    assert.throws(() => openSealed(sealed, KEY, out), error => error.code === code, code);
    assert.equal(fs.existsSync(out), false, 'no partial plain file is left');
  };
  const flipped = Buffer.from(good); flipped[good.length >> 1] ^= 1;
  refuses(flipped, 'restore_unreadable');
  refuses(good.subarray(0, good.length - 1), 'restore_unreadable');
  // Cut exactly at a chunk boundary: the earlier chunks are intact, but the missing last chunk is noticed.
  const header = good.readUInt32BE(11), first = 11 + 4 + header, chunk = 4 + (1 << 20) + 16;
  refuses(good.subarray(0, first + chunk), 'restore_unreadable');
  // Swap the first two chunks.
  refuses(Buffer.concat([good.subarray(0, first), good.subarray(first + chunk, first + 2 * chunk), good.subarray(first, first + chunk), good.subarray(first + 2 * chunk)]), 'restore_unreadable');
  refuses(good.subarray(0, 20), 'restore_unreadable');
  fs.writeFileSync(sealed, good);
  assert.throws(() => openSealed(sealed, snapshotKey(Buffer.alloc(32, 4)), out), error => error.code === 'owner_key_required');
  fs.rmSync(dir, { recursive: true });
});

test('the owner key is read only from a private 32-byte file the owner holds', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db'), secrets = `${file}.secrets`;
  fs.mkdirSync(secrets, { mode: 0o700 });
  assert.throws(() => readOwnerKey(file), error => error.code === 'owner_key_required');
  fs.writeFileSync(path.join(secrets, 'storage.key'), Buffer.alloc(32, 1), { mode: 0o644 });
  assert.throws(() => readOwnerKey(file), error => error.code === 'owner_key_required' && /mode 0600/.test(error.message));
  fs.chmodSync(path.join(secrets, 'storage.key'), 0o600);
  assert.equal(readOwnerKey(file).length, 32);
  fs.writeFileSync(path.join(secrets, 'storage.key'), Buffer.alloc(31, 1), { mode: 0o600 });
  assert.throws(() => readOwnerKey(file), error => error.code === 'owner_key_required' && /not 32 bytes/.test(error.message));
  fs.rmSync(dir, { recursive: true });
});

const database = file => {
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE assignments (request_id TEXT PRIMARY KEY, payload_hash TEXT, created_at TEXT, cancelled_at TEXT, target_worker TEXT); CREATE TABLE claims (claim_id TEXT PRIMARY KEY, request_id TEXT); CREATE TABLE reports (receipt_id TEXT PRIMARY KEY, request_id TEXT, outcome TEXT); PRAGMA user_version=83');
  db.prepare("INSERT INTO assignments (request_id,payload_hash,created_at,cancelled_at,target_worker) VALUES ('a','h1','2026-12-01T00:00:00Z',NULL,'dot'),('b','h2','2026-12-02T00:00:00Z',NULL,'dot')").run();
  return db;
};

test('the history digest changes for a new row, an in-place change, a reused id, a cancel, a claim and a report', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db'), db = database(file);
  const digest = () => historyState(file).history_digest, base = digest();
  assert.equal(historyState(file).high_water.assignments, 2);
  assert.equal(historyState(file).high_water.newest_created_at, '2026-12-02T00:00:00Z');
  const mutations = [
    ["INSERT INTO assignments (request_id,payload_hash,created_at,cancelled_at,target_worker) VALUES ('c','h3','2026-12-03T00:00:00Z',NULL,'dot')", "DELETE FROM assignments WHERE request_id='c'"],
    ["UPDATE assignments SET payload_hash='other' WHERE request_id='a'", "UPDATE assignments SET payload_hash='h1' WHERE request_id='a'"],
    ["DELETE FROM assignments WHERE request_id='b'; INSERT INTO assignments (request_id,payload_hash,created_at,cancelled_at,target_worker) VALUES ('b','h2-reused','2026-12-02T00:00:00Z',NULL,'dot')", "UPDATE assignments SET payload_hash='h2' WHERE request_id='b'"],
    ["UPDATE assignments SET cancelled_at='2026-12-05T00:00:00Z' WHERE request_id='a'", "UPDATE assignments SET cancelled_at=NULL WHERE request_id='a'"],
    ["INSERT INTO claims VALUES ('k1','a')", "DELETE FROM claims"],
    ["INSERT INTO reports VALUES ('r1','a','done')", "DELETE FROM reports"],
  ];
  for (const [change, undo] of mutations) {
    db.exec(change);
    assert.notEqual(digest(), base, change);
    db.exec(undo);
    assert.equal(digest(), base, `undone: ${undo}`);
  }
  db.close();
  fs.rmSync(dir, { recursive: true });
});

test('witness checkpoints are signed and chained, and a restore must match the newest exactly', () => {
  const dir = tmp(), file = path.join(dir, 'data', 'bridge.db'), root = path.join(dir, 'witness');
  fs.mkdirSync(path.dirname(file));
  const db = database(file), home = homeIdOf(file), state = () => historyState(file);
  const one = writeWitness(root, home, { kind: 'backup', state: state(), issuer: 'g1', copy: 'one' });
  assert.equal(one.witness_generation, 1);
  db.exec("INSERT INTO assignments (request_id,payload_hash,created_at,cancelled_at,target_worker) VALUES ('c','h3','2026-12-03T00:00:00Z',NULL,'dot')");
  const stale = { ...state(), history_digest: one.history_digest };
  const two = writeWitness(root, home, { kind: 'backup', state: state(), issuer: 'g1', copy: 'two' });
  assert.equal(two.witness_generation, 2);
  assert.equal(two.prev.length, 64);
  assert.equal(latestWitness(root, home).witness_generation, 2);
  const check = (candidate, live, issuer = 'g1') => () => checkRestore({ witnessRoot: root, homeId: home, candidate, issuer, live });
  assert.equal(check(state(), state())().witness_generation, 2);
  // Without a readable live database nothing shows that no work was committed after the checkpoint (v3 Amendment 2): archive-only.
  assert.throws(check(state(), null), error => error.code === 'restore_unverified' && error.reason === 'live_state_unreadable');
  assert.throws(check(stale, state()), error => error.code === 'restore_unverified' && error.reason === 'restore_witness_mismatch');
  assert.throws(check(state(), state(), 'g2'), error => error.code === 'restore_unverified' && error.reason === 'restore_issuer_mismatch');
  db.exec("INSERT INTO assignments (request_id,payload_hash,created_at,cancelled_at,target_worker) VALUES ('d','h4','2026-12-04T00:00:00Z',NULL,'dot')");
  assert.throws(check(stale, state()), error => error.code === 'restore_unverified' && error.reason === 'restore_witness_mismatch');
  assert.throws(check({ ...state(), history_digest: two.history_digest, fact_digest: two.fact_digest }, state()), error => error.code === 'restore_unverified' && error.reason === 'rollback_past_new_commit');
  // Removing the newest checkpoint to expose an older one breaks the chain only when the older one was pruned; here it makes generation 1 the newest and valid,
  // which the docs name as a limit of a witness kept on the same account. A checkpoint that is edited is not trusted.
  const folder = path.join(root, home), name = path.join(folder, 'checkpoint-0000000002.json'), text = fs.readFileSync(name, 'utf8');
  fs.writeFileSync(name, text.replace('"kind":"backup"', '"kind":"other_"'));
  assert.throws(() => latestWitness(root, home), error => error.code === 'restore_unverified' && error.reason === 'restore_witness_invalid');
  fs.writeFileSync(name, text);
  // A gap in the chain is not trusted.
  const three = writeWitness(root, home, { kind: 'backup', state: state(), issuer: 'g1', copy: 'three' });
  fs.rmSync(name);
  assert.throws(() => latestWitness(root, home), error => error.code === 'restore_unverified' && error.reason === 'restore_witness_invalid');
  assert.equal(three.witness_generation, 3);
  assert.throws(() => writeWitness(path.join(file, 'not-a-folder'), home, { kind: 'backup', state: state(), issuer: 'g1', copy: 'x' }), error => error.code === 'witness_unavailable');
  db.close();
  fs.rmSync(dir, { recursive: true });
});

// Tables the version 1 digest leaves out: an authority row, an append-only decision, a deletion tombstone, an effect record, a report's text; and a cache.
const factTables = db => db.exec(`CREATE TABLE relationships (relationship_id TEXT PRIMARY KEY, ended_at TEXT, publish_grant TEXT);
  CREATE TABLE decisions (id INTEGER PRIMARY KEY, request_id TEXT, decision TEXT); CREATE TABLE job_deletions (request_id TEXT PRIMARY KEY, deleted_at TEXT);
  CREATE TABLE w2_effects (effect_key TEXT PRIMARY KEY, state TEXT, body BLOB); CREATE TABLE worker_calls (subject TEXT, minute INTEGER, count INTEGER, PRIMARY KEY(subject,minute));
  INSERT INTO relationships VALUES ('rel', NULL, '{"repos":["a/b"]}'); INSERT INTO reports VALUES ('r1','a','done');
  ALTER TABLE reports ADD COLUMN summary TEXT; UPDATE reports SET summary='the result text';`);

test('the version 2 digest covers every table but the named caches, full rows included, and the version 1 digest stays as it was', () => {
  const dir = tmp(), file = path.join(dir, 'bridge.db'), db = database(file);
  factTables(db);
  const base = historyState(file);
  assert.equal(base.digest_version, 4);
  for (const [change, undo] of [
    ["UPDATE relationships SET ended_at='2026-12-16T00:00:00Z'", "UPDATE relationships SET ended_at=NULL"],
    ["UPDATE relationships SET publish_grant=NULL", `UPDATE relationships SET publish_grant='{"repos":["a/b"]}'`],
    ["INSERT INTO decisions VALUES (1,'a','applied')", 'DELETE FROM decisions'],
    ["INSERT INTO job_deletions VALUES ('a','2026-12-16T00:00:00Z')", 'DELETE FROM job_deletions'],
    ["INSERT INTO w2_effects VALUES ('e1','used',x'00ff')", 'DELETE FROM w2_effects'],
    ["UPDATE reports SET summary=''", "UPDATE reports SET summary='the result text'"],
  ]) {
    db.exec(change);
    const now = historyState(file);
    assert.notEqual(now.fact_digest, base.fact_digest, change);
    assert.equal(now.history_digest, base.history_digest, `version 1 is unchanged by ${change}`);
    db.exec(undo);
    assert.equal(historyState(file).fact_digest, base.fact_digest, `undone: ${undo}`);
  }
  // A blob is hashed by its bytes: two different blobs differ.
  db.exec("INSERT INTO w2_effects VALUES ('e1','used',x'00ff')"); const one = historyState(file).fact_digest;
  db.exec("UPDATE w2_effects SET body=x'00fe'"); assert.notEqual(historyState(file).fact_digest, one, 'a changed blob changes the digest');
  db.exec('DELETE FROM w2_effects');
  db.exec("INSERT INTO worker_calls VALUES ('s', 1, 3)");
  assert.equal(historyState(file).fact_digest, base.fact_digest, 'a cache table is not a fact');
  db.close();
  fs.rmSync(dir, { recursive: true });
});

test('a restore is refused when the live database holds a fact the copy lacks, also under a version 1 checkpoint, and an upgrade alone is no difference', () => {
  const dir = tmp(), file = path.join(dir, 'data', 'bridge.db'), copyFile = path.join(dir, 'copy.db'), root = path.join(dir, 'witness');
  fs.mkdirSync(path.dirname(file));
  const db = database(file), home = homeIdOf(file);
  factTables(db);
  db.prepare('VACUUM INTO ?').run(copyFile);
  const candidate = historyState(copyFile);
  const liveOver = () => historyState(file, { shape: candidate.fact_shape });
  const check = live => () => checkRestore({ witnessRoot: root, homeId: home, candidate, issuer: 'g1', live });
  const refused = table => error => error.code === 'restore_unverified' && error.reason === 'rollback_past_new_commit' && error.message.includes(table);
  // A version 1 checkpoint, as 0.9.83 and later wrote it: no digest_version and no fact digest.
  const { digest_version, fact_digest, ...v1 } = candidate;
  writeWitness(root, home, { kind: 'backup', state: v1, issuer: 'g1', copy: 'v1' });
  assert.equal(latestWitness(root, home).digest_version, undefined);
  assert.equal(check(liveOver())().witness_generation, 1, 'nothing changed: the restore may go ahead');
  db.exec("UPDATE relationships SET ended_at='2026-12-16T00:00:00Z'");
  assert.throws(check(liveOver()), refused('relationships'), 'a revocation after the copy, under a version 1 checkpoint');
  db.exec('UPDATE relationships SET ended_at=NULL');
  // A version 2 checkpoint of the same copy.
  writeWitness(root, home, { kind: 'backup', state: candidate, issuer: 'g1', copy: 'v2' });
  assert.equal(latestWitness(root, home).digest_version, 4);
  assert.equal(check(liveOver())().witness_generation, 2);
  db.exec("INSERT INTO decisions VALUES (1,'a','applied')");
  assert.throws(check(liveOver()), refused('decisions'));
  db.exec('DELETE FROM decisions');
  // An upgrade adds a table and a column: not a difference. A value it does not own changing is one.
  db.exec("CREATE TABLE added_later (id TEXT PRIMARY KEY); INSERT INTO added_later VALUES ('x'); ALTER TABLE relationships ADD COLUMN note TEXT DEFAULT 'n'; PRAGMA user_version=84");
  assert.equal(check(liveOver())().witness_generation, 2, 'new tables and columns of an upgrade are not newer facts');
  db.exec("UPDATE reports SET summary=''");
  assert.throws(check(liveOver()), refused('reports'), 'a blanked result text');
  // A copy whose covered rows were changed no longer matches its version 2 checkpoint.
  const edited = new DatabaseSync(copyFile); edited.exec("UPDATE relationships SET publish_grant=NULL"); edited.close();
  assert.throws(() => checkRestore({ witnessRoot: root, homeId: home, candidate: historyState(copyFile), issuer: 'g1', live: liveOver() }), error => error.reason === 'restore_witness_mismatch');
  db.close();
  fs.rmSync(dir, { recursive: true });
});

test('a retained-effect refusal names the differing tables', () => {
  const dir = tmp(), file = path.join(dir, 'data', 'bridge.db'), copyFile = path.join(dir, 'copy.db'), root = path.join(dir, 'witness');
  fs.mkdirSync(path.dirname(file));
  const db = database(file), home = homeIdOf(file);
  factTables(db);
  db.exec("CREATE TABLE w2_host_receipts (id TEXT PRIMARY KEY); INSERT INTO w2_effects VALUES ('e1','sending',NULL); INSERT INTO w2_host_receipts VALUES ('r1')");
  db.prepare('VACUUM INTO ?').run(copyFile);
  const candidate = historyState(copyFile);
  writeWitness(root, home, { kind: 'backup', state: candidate, issuer: 'g1', copy: 'retained' });
  // Benign progression of two retained ledgers: the comparison names both, in order.
  db.exec("UPDATE w2_effects SET state='host_accepted'; INSERT INTO w2_host_receipts VALUES ('r2')");
  assert.deepEqual(compareRetainedEffects(candidate, historyState(file)),
    { code: 'rollback_past_new_commit', tables: ['w2_effects', 'w2_host_receipts'] });
  db.exec("UPDATE w2_effects SET state='sending'; DELETE FROM w2_host_receipts WHERE id='r2'");
  // A shape change makes one nonempty ledger incomparable: the refusal names it, in the message and as detail.
  db.exec('ALTER TABLE w2_effects ADD COLUMN note TEXT');
  const live = historyState(file, { shape: candidate.fact_shape });
  assert.throws(() => checkRestore({ witnessRoot: root, homeId: home, candidate, issuer: 'g1', live }),
    error => error.code === 'restore_unverified' && error.reason === 'retained_effect_evidence_incomparable'
      && error.message.includes('w2_effects') && !error.message.includes('w2_host_receipts')
      && JSON.stringify(error.tables) === JSON.stringify(['w2_effects']));
  db.close();
  fs.rmSync(dir, { recursive: true });
});

test('every writer and restore use one default witness folder, beside the bridge home and never inside it', () => {
  const saved = { dalan: process.env.DALAN_WITNESS_DIR, legacy: process.env.DOT_BRIDGE_WITNESS_DIR };
  delete process.env.DALAN_WITNESS_DIR; delete process.env.DOT_BRIDGE_WITNESS_DIR;
  const dir = tmp(), home = path.join(dir, 'bridge-home');
  try {
    const root = witnessRootFor(home);
    assert.equal(root, path.join(dir, 'dalan-witness'));
    assert.equal(witnessInsideHome(root, home), false);
    // A Store opened without upgradeSnapshot finds the same folder from its database path, in either data folder name.
    assert.equal(defaultWitnessRoot(path.join(home, '.local/share/dot-bridge/bridge.db')), root);
    assert.equal(defaultWitnessRoot(path.join(home, '.local/share/dalan/bridge.db')), root);
    // The account's own home (an old hand-run bridge) keeps it beside the data folder.
    const own = os.userInfo().homedir;
    assert.equal(witnessRootFor(own), path.join(own, '.local/share/dalan-witness'));
    assert.equal(witnessInsideHome(path.join(home, '.local/share/dalan-witness'), home), true);
    process.env.DALAN_WITNESS_DIR = path.join(dir, 'chosen');
    assert.equal(witnessRootFor(home), path.join(dir, 'chosen'));
    assert.equal(defaultWitnessRoot(path.join(home, '.local/share/dot-bridge/bridge.db')), path.join(dir, 'chosen'));
  } finally {
    for (const [name, value] of [['DALAN_WITNESS_DIR', saved.dalan], ['DOT_BRIDGE_WITNESS_DIR', saved.legacy]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    fs.rmSync(dir, { recursive: true });
  }
});

test('R-140: a home whose parent folder cannot hold a private witness keeps the in-home folder', () => {
  const saved = { dalan: process.env.DALAN_WITNESS_DIR, legacy: process.env.DOT_BRIDGE_WITNESS_DIR };
  delete process.env.DALAN_WITNESS_DIR; delete process.env.DOT_BRIDGE_WITNESS_DIR;
  const dir = tmp();
  try {
    const open = path.join(dir, 'open'), shared = path.join(dir, 'shared'), locked = path.join(dir, 'locked');
    for (const parent of [open, shared, locked]) fs.mkdirSync(path.join(parent, 'home'), { recursive: true });
    fs.chmodSync(open, 0o755); fs.chmodSync(shared, 0o777); fs.chmodSync(locked, 0o555);
    assert.equal(witnessRootFor(path.join(open, 'home')), path.join(open, 'dalan-witness'));
    for (const parent of [shared, locked]) {
      const home = path.join(parent, 'home'), root = witnessRootFor(home);
      assert.equal(root, path.join(home, '.local/share/dalan-witness'), parent);
      assert.equal(witnessInsideHome(root, home), true, 'and it says so');
    }
  } finally {
    fs.chmodSync(path.join(dir, 'locked'), 0o755);
    for (const [name, value] of [['DALAN_WITNESS_DIR', saved.dalan], ['DOT_BRIDGE_WITNESS_DIR', saved.legacy]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    fs.rmSync(dir, { recursive: true });
  }
});

test('R-141: reading the witness folder never moves checkpoints; only a writer adopts them', () => {
  const saved = { dalan: process.env.DALAN_WITNESS_DIR, legacy: process.env.DOT_BRIDGE_WITNESS_DIR };
  delete process.env.DALAN_WITNESS_DIR; delete process.env.DOT_BRIDGE_WITNESS_DIR;
  const dir = tmp(), home = path.join(dir, 'bridge-home'), database = path.join(home, '.local/share/dalan/bridge.db');
  // A reader now follows the database's own ID, so the database folder must exist for its checkpoints to be found.
  fs.mkdirSync(path.dirname(database), { recursive: true });
  const id = homeIdOf(database);
  try {
    const old = path.join(home, '.local/share/dalan-witness', id);
    fs.mkdirSync(old, { recursive: true }); fs.writeFileSync(path.join(old, 'checkpoint-0000000001.json'), '{}');
    const beside = path.join(dir, 'dalan-witness');
    assert.equal(witnessRootFor(home), path.join(home, '.local/share/dalan-witness'), 'a reader looks where the checkpoints still are');
    assert.equal(defaultWitnessRoot(path.join(home, '.local/share/dalan/bridge.db')), path.join(home, '.local/share/dalan-witness'));
    assert.ok(fs.existsSync(old), 'a read moved nothing');
    assert.equal(fs.existsSync(beside), false, 'and created nothing');
    assert.equal(witnessRootFor(home, { adopt: true }), beside);
    assert.ok(fs.existsSync(path.join(beside, id, 'checkpoint-0000000001.json')), 'a writer adopts them');
    assert.equal(fs.existsSync(old), false);
    assert.equal(witnessRootFor(home), beside, 'after adoption a reader finds them beside the home');
  } finally {
    for (const [name, value] of [['DALAN_WITNESS_DIR', saved.dalan], ['DOT_BRIDGE_WITNESS_DIR', saved.legacy]]) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
    fs.rmSync(dir, { recursive: true });
  }
});

test('R-142: bridge_state timers are not accepted facts; a version 2 checkpoint still verifies its copy', () => {
  const dir = tmp(), file = path.join(dir, 'data', 'bridge.db'), copyFile = path.join(dir, 'copy.db'), root = path.join(dir, 'witness');
  fs.mkdirSync(path.dirname(file));
  const db = database(file), home = homeIdOf(file);
  factTables(db);
  db.exec("CREATE TABLE bridge_state (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID; INSERT INTO bridge_state VALUES ('legacy_stranded_alert_retry:a','1')");
  db.prepare('VACUUM INTO ?').run(copyFile);
  const candidate = historyState(copyFile);
  const liveOver = () => historyState(file, { shape: candidate.fact_shape });
  const check = () => checkRestore({ witnessRoot: root, homeId: home, candidate, issuer: 'g1', live: liveOver() });
  writeWitness(root, home, { kind: 'backup', state: candidate, issuer: 'g1', copy: 'v3' });
  // One alert tick later: nothing was decided, so the restore of the copy taken a moment ago still goes ahead.
  db.exec("UPDATE bridge_state SET value='2'; INSERT INTO bridge_state VALUES ('dispatch_deadline_round_observations:v1','[]')");
  assert.equal(check().witness_generation, 1);
  db.exec("INSERT INTO decisions VALUES (1,'a','applied')");
  assert.throws(check, error => error.reason === 'rollback_past_new_commit' && error.message.includes('decisions') && !error.message.includes('bridge_state'));
  db.exec('DELETE FROM decisions');
  // A checkpoint written before version 3 digested bridge_state too: its copy still matches it.
  const { fact_digest_v2 } = candidate;
  const old = path.join(dir, 'witness-v2');
  writeWitness(old, home, { kind: 'backup', state: { ...candidate, digest_version: 2, fact_digest: fact_digest_v2 }, issuer: 'g1', copy: 'v2' });
  assert.equal(latestWitness(old, home).digest_version, 2);
  assert.equal(checkRestore({ witnessRoot: old, homeId: home, candidate, issuer: 'g1', live: liveOver() }).witness_generation, 1);
  // A version 3 checkpoint left bridge_state out entirely: its copy still matches it, and a durable key (a batch plan) added later is a fact under version 4.
  const v3root = path.join(dir, 'witness-v3');
  writeWitness(v3root, home, { kind: 'backup', state: { ...candidate, digest_version: 3, fact_digest: candidate.fact_digest_v3 }, issuer: 'g1', copy: 'v3' });
  assert.equal(checkRestore({ witnessRoot: v3root, homeId: home, candidate, issuer: 'g1', live: liveOver() }).witness_generation, 1);
  db.exec("INSERT INTO bridge_state VALUES ('batch_plan:x','{}')");
  assert.throws(check, error => error.reason === 'rollback_past_new_commit' && error.message.includes('bridge_state'));
  db.close();
  fs.rmSync(dir, { recursive: true });
});
