import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { historyState } from './restore-witness.mjs';

// The digest passes many values to the hash in one block. It must be the digest of every value passed alone, as earlier versions
// did it: otherwise a checkpoint that one of them wrote would refuse its own copy.
const alone = (table, columns, rows) => {
  const hash = createHash('sha256').update(`${table}\x1e${columns.join('\x1f')}\x1e`);
  for (const row of rows) {
    for (const value of row) {
      if (value === null) hash.update('N;');
      else if (typeof value === 'string') { const bytes = Buffer.from(value, 'utf8'); hash.update(`s${bytes.length}:`); hash.update(bytes); }
      else if (value instanceof Uint8Array) { hash.update(`b${value.length}:`); hash.update(value); }
      else hash.update(`n${String(value)};`);
    }
    hash.update('\n');
  }
  return hash.digest('hex');
};
const BLOCK = 64 * 1024;
const ROWS = [
  ['a', 'short', 1, null],
  ['b', 'zwölf Zeichen, 漢字 und 🙂', 2.5, new Uint8Array([0, 255, 10])],
  ['c', '', -7, new Uint8Array(0)],
  ['d', 'x'.repeat(BLOCK), 0, new Uint8Array(BLOCK).fill(7)],
  ['e', '🙂'.repeat(BLOCK), 1e21, new Uint8Array(BLOCK * 2 + 3).fill(9)],
  // Sizes around the end of a block, so that a value starts, ends or falls on it.
  ...Array.from({ length: 40 }, (_, n) => [`f${String(n).padStart(2, '0')}`, 'é'.repeat(BLOCK / 4 - 20 + n), n, n % 3 ? null : new Uint8Array(BLOCK - 20 + n).fill(n)]),
];

test('the digest in blocks is the digest of each value passed alone', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'witness-blocks-')), file = path.join(dir, 'a.db');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE facts(id TEXT PRIMARY KEY, body TEXT, n, raw BLOB); CREATE TABLE bridge_state(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE no_rows(id TEXT)');
  for (const row of ROWS) db.prepare('INSERT INTO facts VALUES(?,?,?,?)').run(...row);
  const state = [['kept', 'é'], ['pickup_scan', 'not a fact']];
  for (const row of state) db.prepare('INSERT INTO bridge_state VALUES(?,?)').run(...row);
  db.close();
  const { fact_tables, fact_digest, fact_digest_v2, history_digest } = historyState(file);
  const facts = alone('facts', ['id', 'body', 'n', 'raw'], ROWS), nothing = alone('no_rows', ['id'], []);
  const kept = alone('bridge_state', ['key', 'value'], state.slice(0, 1)), whole = alone('bridge_state', ['key', 'value'], state);
  assert.deepEqual({ ...fact_tables }, { bridge_state: kept, facts, no_rows: nothing });
  const over = bridge => createHash('sha256').update(`bridge_state:${bridge}\nfacts:${facts}\nno_rows:${nothing}\n`).digest('hex');
  assert.equal(fact_digest, over(kept));
  assert.equal(fact_digest_v2, over(whole));
  assert.equal(history_digest, createHash('sha256').digest('hex'), 'no job tables here');
});
