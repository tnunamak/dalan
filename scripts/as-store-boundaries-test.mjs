import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { AsStore } from '../src/as-store.mjs';

function fixture(t, options) {
  const dir = fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP ?? os.tmpdir(), 'as-store-boundaries-'));
  const file = path.join(dir, 'as.sqlite');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { file, keyFile: path.join(dir, 'as-storage.key'), open: () => new AsStore(file, options) };
}

test('an oversized storage key is rejected without reading its entire file', t => {
  const { open, keyFile } = fixture(t);
  open().close();
  fs.truncateSync(keyFile, 1024 * 1024);
  const read = t.mock.method(fs, 'readFileSync');
  assert.throws(open, /encrypted storage could not be opened/);
  assert.ok(!read.mock.calls.some(call => call.arguments[0] === keyFile));
});

test('a schema setup error closes its database handle', t => {
  const { file, open } = fixture(t);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE oidc (model TEXT, id TEXT, payload TEXT, uid TEXT, user_code TEXT, grant_id TEXT)');
  db.close();
  const close = t.mock.method(DatabaseSync.prototype, 'close');
  assert.throws(open, /expires_at/);
  assert.equal(close.mock.callCount(), 1);
});

test('storage migration and verification do not collect unbounded row arrays', t => {
  const { file, open } = fixture(t);
  open().close();
  const db = new DatabaseSync(file);
  db.exec('DELETE FROM as_storage_meta');
  const insert = db.prepare('INSERT INTO oidc VALUES(?,?,?,?,?,?,?,?,?)');
  db.exec('BEGIN');
  for (let n = 0; n < 300; n++) {
    insert.run('RefreshToken', 'legacy-' + n, JSON.stringify({ n }), 'grant', null, null, null, Date.now(), null);
  }
  db.exec('COMMIT');
  const statementPrototype = Object.getPrototypeOf(db.prepare('SELECT 1'));
  db.close();
  const runAll = statementPrototype.all;
  t.mock.method(statementPrototype, 'all', function (...args) {
    if (/SELECT .* FROM (oidc|connections|pairings)\b/i.test(this.sourceSQL)) {
      assert.match(this.sourceSQL, /\bLIMIT\b/i, 'startup must bound each materialized result');
    }
    return runAll.apply(this, args);
  });
  for (let restart = 0; restart < 2; restart++) {
    const store = open();
    try {
      for (let n = 0; n < 300; n++) assert.equal(store.find('RefreshToken', 'legacy-' + n).n, n);
    } finally { store.close(); }
  }
});

test('an expired approval cannot replace the active connection', t => {
  let now = 1000;
  const { open } = fixture(t, { now: () => now });
  const store = open();
  try {
    const client = { client_id: 'client', client_name: 'Fixture', redirect_uri: 'https://app.example/cb',
      resource: 'https://bridge.example/mcp', scopes: 'dalan.read', interaction_expires_at: now + 5 };
    store.addStaticClient(client.client_id, { client_id: client.client_id, redirect_uris: [client.redirect_uri], token_endpoint_auth_method: 'none' });
    const window = store.openWindow('worker', 1);
    const first = store.pairingFor('first', client, window);
    assert.equal(store.reserve(first.code), true);
    const original = store.commitApproval({ code: first.code, worker: 'worker', grantId: 'old', snapshot: first, replace: false });
    const replacement = store.pairingFor('replacement', client, window);
    assert.equal(store.reserve(replacement.code), true);
    now = replacement.expires_at;
    assert.throws(() => store.commitApproval({ code: replacement.code, worker: 'worker', grantId: 'new', snapshot: replacement, replace: true }), /pairing code expired/);
    assert.equal(store.activeConnection('worker').connection_id, original.connection_id);
    assert.equal(store.connectionByGrant('new'), undefined);
  } finally { store.close(); }
});

test('pairing windows reject unknown workers and invalid durations before writing', t => {
  const { open } = fixture(t, { workerNames: () => ['worker'] });
  const store = open();
  try {
    assert.throws(() => store.openWindow('other', 5), /unknown worker/);
    for (const minutes of [NaN, Infinity, -1, 0, 0.5, 61, '5']) {
      assert.throws(() => store.openWindow('worker', minutes), /minutes must be an integer from 1 to 60/);
    }
    assert.equal(store.window(), null);
    assert.equal(store.openWindow('worker', 60).worker, 'worker');
  } finally { store.close(); }
});
