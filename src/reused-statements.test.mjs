import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { withReusedStatements } from './reused-statements.mjs';

const world = t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE jobs(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO jobs VALUES(1,'a'),(2,'b'),(3,'c')");
  return db;
};
const plain = rows => rows.map(row => ({ ...row }));

test('a query is prepared once for all rows, and gives each row its own answer', t => {
  const db = world(t), kept = new Map(), read = id => db.prepare('SELECT note FROM jobs WHERE id=?').get(id)?.note;
  let prepared = 0;
  const native = db.prepare;
  db.prepare = function (sql) { prepared++; return native.call(db, sql); };
  assert.deepEqual(withReusedStatements(db, kept, () => [1, 2, 9].map(read)), ['a', 'b', undefined]);
  assert.deepEqual(withReusedStatements(db, kept, () => [3, 1].map(read)), ['c', 'a']);
  assert.equal(prepared, 1);
  // A row written between two groups is seen, also after the table got another column.
  db.exec("UPDATE jobs SET note='z' WHERE id=1; ALTER TABLE jobs ADD COLUMN more TEXT");
  assert.equal(withReusedStatements(db, kept, () => read(1)), 'z');
  delete db.prepare;
});

test('a loop over rows may run the same query inside itself', t => {
  const db = world(t), sql = 'SELECT id FROM jobs WHERE id>=? ORDER BY id', seen = [];
  withReusedStatements(db, new Map(), () => {
    for (const { id } of db.prepare(sql).iterate(1)) {
      seen.push([id, plain(db.prepare(sql).all(id)).length]);
      for (const inner of db.prepare(sql).iterate(3)) seen.push(inner.id);
    }
  });
  assert.deepEqual(seen, [[1, 3], 3, [2, 2], 3, [3, 1], 3]);
});

test('the usual prepare is back afterwards, also after an error', t => {
  const db = world(t);
  assert.throws(() => withReusedStatements(db, new Map(), () => { throw new Error('fixture'); }), /fixture/);
  assert.equal(Object.hasOwn(db, 'prepare'), false);
  assert.notEqual(db.prepare('SELECT 1'), db.prepare('SELECT 1'));
  const own = () => 'own';
  db.prepare = own;
  withReusedStatements(db, new Map(), () => {});
  assert.equal(db.prepare, own);
});

test('queries with a text of their own do not pile up', t => {
  const db = world(t), kept = new Map();
  withReusedStatements(db, kept, () => { for (let n = 0; n < 1000; n++) db.prepare(`SELECT ${n} n`).get(); });
  assert.ok(kept.size <= 256, String(kept.size));
});
