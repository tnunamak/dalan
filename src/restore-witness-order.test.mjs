import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { historyState } from './restore-witness.mjs';

// The digest walks a table by its key when that gives the same order as all columns. It must equal the digest of the same rows without any key,
// which are always put in order by all columns: a checkpoint from an earlier version stays valid.
const CASES = {
  plain_key: ['id TEXT PRIMARY KEY, body TEXT, n', '', ['b', 'x', 1], ['a', 'z', 2.5], ['C', null, 3]],
  key_of_two: ['a TEXT, b INTEGER, body TEXT, PRIMARY KEY(a,b)', '', ['k', 10, 'x'], ['k', 9, 'y'], ['j', 11, 'z']],
  key_not_first: ['body TEXT, id TEXT UNIQUE, n', '', ['z', 'a', 1], ['a', 'b', 2], ['m', 'c', 3]],
  key_last_same_body: ['body TEXT, n, id TEXT UNIQUE', '', ['m', 1, 'b'], ['m', 2, 'a'], ['a', 3, 'c']],
  key_that_repeats: ['id TEXT, body TEXT, n', 'CREATE INDEX many ON key_that_repeats(id)', ['a', 'z', 1], ['a', 'x', 2], ['b', 'y', 3]],
  null_in_key: ['id TEXT UNIQUE, body TEXT, n', '', [null, 'z', 1], [null, 'a', 2], ['x', 'm', 3]],
  key_downwards: ['id TEXT, body TEXT, n', 'CREATE UNIQUE INDEX down ON key_downwards(id DESC)', ['a', 'x', 1], ['c', 'y', 2], ['b', 'z', 3]],
  key_of_some_rows: ['id TEXT, body TEXT, n', "CREATE UNIQUE INDEX some ON key_of_some_rows(id) WHERE n>1", ['a', 'z', 1], ['a', 'x', 2], ['b', 'y', 3]],
  own_sort_rule: ['id TEXT COLLATE NOCASE, body TEXT, n', 'CREATE UNIQUE INDEX strict ON own_sort_rule(id COLLATE BINARY)', ['a', 'b', 1], ['A', 'z', 2], ['B', 'c', 3]],
  no_rowid: ['id TEXT PRIMARY KEY, body TEXT, n', 'WITHOUT ROWID', ['b', 'x', 1], ['a', 'y', 2], ['C', 'z', 3]],
  no_rowid_key_last: ['body TEXT, n, id TEXT PRIMARY KEY', 'WITHOUT ROWID', ['m', 1, 'b'], ['m', 2, 'a'], ['a', 3, 'c']],
  own_sort_rule_key: ['id TEXT COLLATE NOCASE PRIMARY KEY, body TEXT, n', '', ['b', 'x', 1], ['A', 'y', 2], ['C', 'z', 3]],
  mixed_types: ['id PRIMARY KEY, body, n', '', ['10', 'x', 1], [10, 'y', 2], [new Uint8Array([49, 48]), 'z', 3]],
  'odd "name"': ['"key ""1""" TEXT PRIMARY KEY, body TEXT, n', '', ['b', 'x', 1], ['a', 'y', 2], ['c', 'z', 3]],
};
const database = (file, keyed) => {
  const db = new DatabaseSync(file);
  for (const [name, [columns, index, ...rows]] of Object.entries(CASES)) {
    const table = `"${name.replaceAll('"', '""')}"`;
    const bare = columns.replace(/, PRIMARY KEY\(.*\)$/, '').replace(/ PRIMARY KEY| UNIQUE/g, '');
    const noRowid = index === 'WITHOUT ROWID';
    db.exec(`CREATE TABLE ${table} (${keyed ? columns : bare})${keyed && noRowid ? ' WITHOUT ROWID' : ''}`);
    if (keyed && index && !noRowid) db.exec(index);
    const add = db.prepare(`INSERT INTO ${table} VALUES(?,?,?)`);
    for (const row of rows) add.run(...row);
  }
  db.close();
};

test('the digest of every table is the same with and without its key', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'witness-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  database(path.join(dir, 'keyed.db'), true);
  database(path.join(dir, 'bare.db'), false);
  const keyed = historyState(path.join(dir, 'keyed.db')), bare = historyState(path.join(dir, 'bare.db'));
  assert.deepEqual(Object.keys(keyed.fact_tables).sort(), Object.keys(CASES).sort());
  assert.deepEqual(keyed.fact_tables, bare.fact_tables);
  for (const digest of ['fact_digest', 'fact_digest_v2', 'fact_digest_v3', 'fact_digest_earlier']) assert.deepEqual(keyed[digest], bare[digest], digest);
});

test('a big table with a key is read without a second copy of it on the disk', t => {
  const seen = [], prepare = DatabaseSync.prototype.prepare;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'witness-order-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'keyed.db');
  database(file, true);
  const hook = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) { seen.push(sql); return prepare.call(this, sql); });
  historyState(file);
  hook.mock.restore();
  const db = new DatabaseSync(file, { readOnly: true });
  t.after(() => db.close());
  const sorts = table => {
    const sql = seen.find(text => text.startsWith('SELECT') && text.includes('ORDER BY') && text.includes(` FROM "${table}"`));
    return db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all().some(step => /TEMP B-TREE/.test(step.detail));
  };
  assert.deepEqual(['plain_key', 'key_of_two', 'mixed_types'].map(sorts), [false, false, false]);
  assert.equal(sorts('null_in_key'), true);
});
