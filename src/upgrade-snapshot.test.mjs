import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openSealed, readOwnerKey, sealFile, snapshotKey } from './upgrade-snapshot.mjs';
import { checkRestore, historyState, homeIdOf, latestWitness, writeWitness } from './restore-witness.mjs';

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
  assert.throws(check({ ...state(), history_digest: two.history_digest }, state()), error => error.code === 'restore_unverified' && error.reason === 'rollback_past_new_commit');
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
