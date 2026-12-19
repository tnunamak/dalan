import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {addControlColumns} from './lifecycle.mjs';

test('M-153 lifecycle rebuild leaves child foreign keys naming lifecycle_events',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE lifecycle_events (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, claim_id TEXT, epoch INTEGER,
      type TEXT NOT NULL CHECK(type IN ('queued','claimed')), at TEXT NOT NULL, actor TEXT NOT NULL,
      source TEXT NOT NULL CHECK(source IN ('live','backfill')), reason TEXT, worker TEXT NOT NULL DEFAULT 'unknown');
    CREATE INDEX lifecycle_events_request ON lifecycle_events(request_id,id);
    INSERT INTO lifecycle_events(id,request_id,type,at,actor,source) VALUES(10,'r1','queued','2026-01-01T00:00:00Z','owner','live');
    UPDATE sqlite_sequence SET seq=20 WHERE name='lifecycle_events';
    CREATE TABLE lifecycle_child (id INTEGER PRIMARY KEY, event_id INTEGER REFERENCES lifecycle_events(id));
    INSERT INTO lifecycle_child VALUES(1,10);`);
  addControlColumns(db);
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  assert.deepEqual({...db.prepare('SELECT id,request_id,scope,outcome FROM lifecycle_events').get()},
    {id:10,request_id:'r1',scope:null,outcome:null});
  // No foreign key in the schema names a table that does not exist.
  const tables=db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r=>r.name);
  for(const name of tables) for(const fk of db.prepare(`SELECT * FROM pragma_foreign_key_list(?)`).all(name))
    assert.ok(tables.includes(fk.table),`${name} references missing table ${fk.table}`);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
  assert.equal(db.prepare("SELECT \"table\" FROM pragma_foreign_key_list('lifecycle_child')").get().table,'lifecycle_events');
  db.exec("INSERT INTO lifecycle_child VALUES(2,10)");
  // Widened CHECK, reattached index, and the AUTOINCREMENT high-water mark survive.
  const next=db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES('r1','detach','2026-01-01T00:00:01Z','owner','live')").run();
  assert.equal(Number(next.lastInsertRowid),21);
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='lifecycle_events_request'").get());
});

test('lifecycle rebuild refuses unknown attached schema before changing any rows or objects',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE lifecycle_events (id INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL, claim_id TEXT, epoch INTEGER,
        type TEXT NOT NULL CHECK(type IN ('queued','claimed')), at TEXT NOT NULL, actor TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('live','backfill')), reason TEXT, worker TEXT NOT NULL DEFAULT 'unknown');
      CREATE INDEX lifecycle_events_request ON lifecycle_events(request_id,id);
      CREATE INDEX "legacy request index" ON lifecycle_events(at);
      INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES('r1','queued','2026-01-01T00:00:00Z','owner','live');`);
    const read=()=>db.prepare("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='lifecycle_events' ORDER BY type,name").all();
    const before=read();
    assert.throws(()=>addControlColumns(db),{code:'lifecycle_schema_unrecognized'});
    assert.deepEqual(read(),before);
    assert.equal(db.prepare('SELECT count(*) n FROM lifecycle_events').get().n,1);
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  } finally { db.close(); }
});

test('lifecycle rebuild refuses a renamed definition occupying a canonical index name',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE lifecycle_events (id INTEGER PRIMARY KEY AUTOINCREMENT,request_id TEXT NOT NULL,claim_id TEXT,epoch INTEGER,
      type TEXT NOT NULL CHECK(type IN ('queued','claimed')),at TEXT NOT NULL,actor TEXT NOT NULL,source TEXT NOT NULL,reason TEXT,worker TEXT NOT NULL DEFAULT 'unknown');
      CREATE INDEX lifecycle_events_request ON lifecycle_events(at);
      INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES('r1','queued','2026-01-01T00:00:00Z','owner','live');`);
    const read=()=>db.prepare("SELECT sql FROM sqlite_master WHERE name='lifecycle_events_request'").get().sql;
    const before=read();
    assert.throws(()=>addControlColumns(db),{code:'lifecycle_schema_unrecognized'});
    assert.equal(read(),before);
    assert.equal(db.prepare('SELECT count(*) n FROM lifecycle_events').get().n,1);
  } finally { db.close(); }
});

test('lifecycle widening preserves shipped continuing-event triggers and retained rows',async()=>{
  const {setupContinuingEvents}=await import('./continuing-events.mjs');
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`PRAGMA foreign_keys=ON;
      CREATE TABLE lifecycle_events (id INTEGER PRIMARY KEY AUTOINCREMENT,request_id TEXT NOT NULL,claim_id TEXT,epoch INTEGER,
        type TEXT NOT NULL CHECK(type IN ('queued','claimed')),at TEXT NOT NULL,actor TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('live','backfill')),reason TEXT,worker TEXT NOT NULL DEFAULT 'unknown');
      CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE job_questions(request_id TEXT,question_id TEXT,PRIMARY KEY(request_id,question_id));`);
    setupContinuingEvents(db);
    const insert=db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES(?,?,'2026-01-01','system','live')");
    const old=insert.run('retained','queued').lastInsertRowid;
    const before=db.prepare('SELECT request_id,kind,lifecycle_id FROM continuing_events').all();
    assert.equal(before.length,1);
    assert.doesNotThrow(()=>addControlColumns(db));
    assert.deepEqual(db.prepare('SELECT request_id,kind,lifecycle_id FROM continuing_events').all(),before);
    const fresh=db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source) VALUES('new','detach','2026-01-02','system','live')").run().lastInsertRowid;
    assert.equal(db.prepare('SELECT kind FROM continuing_events WHERE lifecycle_id=?').get(fresh).kind,'detach');
    db.prepare('DELETE FROM lifecycle_events WHERE id=?').run(old);
    assert.equal(db.prepare('SELECT 1 FROM continuing_events WHERE lifecycle_id=?').get(old),undefined);
    assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys,1);
  } finally { db.close(); }
});

test('lifecycle widening refuses incomplete shipped-trigger dependencies before changing the schema',async()=>{
  const {setupContinuingEvents}=await import('./continuing-events.mjs');
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE lifecycle_events (id INTEGER PRIMARY KEY AUTOINCREMENT,request_id TEXT NOT NULL,claim_id TEXT,epoch INTEGER,
      type TEXT NOT NULL CHECK(type IN ('queued','claimed')),at TEXT NOT NULL,actor TEXT NOT NULL,source TEXT NOT NULL,reason TEXT,
      worker TEXT NOT NULL DEFAULT 'unknown');
      CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE job_questions(request_id TEXT,question_id TEXT,PRIMARY KEY(request_id,question_id));`);
    setupContinuingEvents(db);
    db.exec('DROP TABLE continuing_events');
    const schema=()=>db.prepare("SELECT type,name,sql FROM sqlite_master WHERE tbl_name='lifecycle_events' ORDER BY type,name").all();
    const before=schema();
    assert.throws(()=>addControlColumns(db),{code:'lifecycle_schema_unrecognized'});
    assert.deepEqual(schema(),before);
  } finally { db.close(); }
});
