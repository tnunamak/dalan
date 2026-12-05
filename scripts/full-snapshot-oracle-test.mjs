import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {changedColumns,fullSnapshot} from '../src/test-support/full-snapshot.mjs';
import {Store} from "../src/store.mjs";
import {createWorkerInstructionRelease} from "../src/worker-release-instructions.mjs";

test('changedColumns distinguishes absent and own undefined values',()=>{
  assert.deepEqual(changedColumns({},{v:undefined}),['v']);
  assert.deepEqual(changedColumns({v:undefined},{}),['v']);
  assert.deepEqual(changedColumns({v:undefined},{v:undefined}),[]);
});

test('changedColumns compares exact SQLite values and preserves key order',()=>{
  for(const value of [Infinity,NaN]) assert.deepEqual(changedColumns({v:null},{v:value}),['v']);
  assert.deepEqual(changedColumns({v:Buffer.from('a')},{v:Buffer.from('b')}),['v']);
  assert.deepEqual(changedColumns({v:new Uint8Array([1])},{v:new Uint8Array([2])}),['v']);
  assert.deepEqual(changedColumns({v:1n},{v:1n}),[]);
  assert.deepEqual(changedColumns({v:1},{v:1n}),['v']);
  assert.deepEqual(changedColumns({v:NaN},{v:NaN}),[]);
  assert.deepEqual(changedColumns({v:Infinity},{v:Infinity}),[]);
  assert.deepEqual(changedColumns({v:Buffer.from('a')},{v:Buffer.from('a')}),[]);
  assert.deepEqual(changedColumns({v:null,n:2,s:'same'},{v:null,n:2,s:'same'}),[]);
  assert.deepEqual(changedColumns({z:1,a:2},{a:3,z:4,new:5}),['z','a','new']);
});

function memory(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  return db;
}

test('WITHOUT ROWID with request_id as sole primary key is snapshotable',t=>{
  const db=memory(t);
  db.exec('CREATE TABLE w(request_id TEXT PRIMARY KEY, v BLOB) WITHOUT ROWID');
  const insert=db.prepare('INSERT INTO w VALUES(?,?)');
  insert.run('r2',Buffer.from('other'));
  insert.run('r1',Buffer.from('a'));
  const rows=fullSnapshot(db,'r1').w;
  assert.equal(rows.length,1);
  assert.equal(rows[0].request_id,'r1');
  assert.deepEqual(Buffer.from(rows[0].v),Buffer.from('a'));
});

test('WITHOUT ROWID scopes two rows and orders composite primary keys',t=>{
  const db=memory(t);
  // A sole request_id primary key cannot hold two r1 rows. Use a composite key.
  db.exec('CREATE TABLE w(request_id TEXT, seq INTEGER, v BLOB, PRIMARY KEY(request_id,seq)) WITHOUT ROWID');
  const insert=db.prepare('INSERT INTO w VALUES(?,?,?)');
  insert.run('r1',20,Buffer.from('b'));
  insert.run('r2',0,Buffer.from('other'));
  insert.run('r1',10,Buffer.from('a'));
  const rows=fullSnapshot(db,'r1').w;
  assert.deepEqual(rows.map(row=>[row.request_id,row.seq,Buffer.from(row.v).toString()]),
    [['r1',10,'a'],['r1',20,'b']]);
});

test('compared WITHOUT ROWID tables use pk order rather than column order',t=>{
  const db=memory(t);
  db.exec('CREATE TABLE messages(a INTEGER,b INTEGER,PRIMARY KEY(b,a)) WITHOUT ROWID');
  db.exec('INSERT INTO messages VALUES(1,2),(9,1),(3,1)');
  assert.deepEqual(fullSnapshot(db,'r1').messages.map(row=>[row.a,row.b]),[[3,1],[9,1],[1,2]]);
});

test('ordinary scoped tables retain rowid order',t=>{
  const db=memory(t);
  db.exec("CREATE TABLE w(request_id TEXT,v INTEGER); INSERT INTO w VALUES('r1',20),('r1',10),('r2',0)");
  assert.deepEqual(fullSnapshot(db,'r1').w.map(row=>row.v),[20,10]);
});

test('unlisted unscoped tables still fail closed',t=>{
  const db=memory(t);
  db.exec('CREATE TABLE unknown(v BLOB)');
  assert.throws(()=>fullSnapshot(db,'r1'),/full snapshot cannot scope table unknown/);
});

test('unrelated and orphan continuing handles are still compared globally',t=>{
  const db=memory(t);
  db.exec(`
    CREATE TABLE continuing_subagents(subagent_id TEXT PRIMARY KEY,owner_hash TEXT NOT NULL);
    CREATE TABLE continuing_subagent_jobs(seq INTEGER PRIMARY KEY,subagent_id TEXT,request_id TEXT UNIQUE);
    INSERT INTO continuing_subagents VALUES ('h1','fixture'),('h2','other');
    INSERT INTO continuing_subagent_jobs VALUES (1,'h1','r1'),(2,'h2','r2');
  `);
  const before=fullSnapshot(db,'r1');
  assert.deepEqual(before.continuing_subagent_jobs.map(row=>row.request_id),['r1']);
  assert.equal(before.continuing_subagents.length,2);
  db.exec("INSERT INTO continuing_subagents VALUES ('orphan','fixture'); UPDATE continuing_subagents SET owner_hash='changed' WHERE subagent_id='h2'");
  const after=fullSnapshot(db,'r1');
  assert.deepEqual(after.continuing_subagent_jobs,before.continuing_subagent_jobs);
  assert.equal(after.continuing_subagents.at(-1).subagent_id,'orphan');
  assert.deepEqual(changedColumns(before.continuing_subagents[1],after.continuing_subagents[1]),['owner_hash']);
});

test('attachment binding and receipts use explicit work scope without ignoring updates',t=>{
  const db=memory(t);
  db.exec(`
    CREATE TABLE local_attachment_bindings(work TEXT PRIMARY KEY,binding TEXT);
    CREATE TABLE local_attachment_receipts(work TEXT,kind TEXT,reply TEXT,PRIMARY KEY(work,kind));
    INSERT INTO local_attachment_bindings VALUES ('r1','keep'),('r2','other');
    INSERT INTO local_attachment_receipts VALUES ('r1','seal','old'),('r2','seal','other');
  `);
  const before=fullSnapshot(db,'r1');
  assert.deepEqual(before.local_attachment_bindings.map(row=>row.work),['r1']);
  assert.deepEqual(before.local_attachment_receipts.map(row=>row.work),['r1']);
  db.exec("UPDATE local_attachment_bindings SET binding='changed' WHERE work='r1'; UPDATE local_attachment_receipts SET reply='changed' WHERE work='r1'");
  const after=fullSnapshot(db,'r1');
  assert.deepEqual(changedColumns(before.local_attachment_bindings[0],after.local_attachment_bindings[0]),['binding']);
  assert.deepEqual(changedColumns(before.local_attachment_receipts[0],after.local_attachment_receipts[0]),['reply']);
  db.exec('CREATE TABLE future_work_table(work TEXT PRIMARY KEY)');
  assert.throws(()=>fullSnapshot(db,'r1'),/full snapshot cannot scope table future_work_table/);
});

test('worker-wide wake observations are compared, without granting an exclusion to unknown tables',t=>{
  const db=memory(t);
  db.exec(`
    CREATE TABLE ordinary_rewake_capacity(worker TEXT,subject TEXT,connection_id TEXT,
      observed_at INTEGER,free_lanes INTEGER,PRIMARY KEY(worker,subject,connection_id));
    INSERT INTO ordinary_rewake_capacity VALUES ('fixture-worker','first','c1',10,2),
      ('another-worker','second','c2',12,4);
    CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT);
    INSERT INTO assignments VALUES ('r1','queued'),('r2','queued');
  `);
  const before=fullSnapshot(db,'r1');
  assert.equal(before.ordinary_rewake_capacity.length,2);
  assert.deepEqual(before.assignments.map(r=>r.request_id),['r1']);
  db.exec("UPDATE ordinary_rewake_capacity SET free_lanes=1 WHERE connection_id='c2'");
  const after=fullSnapshot(db,'r1');
  assert.deepEqual(changedColumns(before.ordinary_rewake_capacity[1],after.ordinary_rewake_capacity[1]),['free_lanes']);
  assert.deepEqual(before.assignments,after.assignments);
  db.exec('CREATE TABLE future_worker_capacity(worker TEXT PRIMARY KEY)');
  assert.throws(()=>fullSnapshot(db,'r1'),/cannot scope table future_worker_capacity/);
});

test('synthetic Store plus actual release initialization does not skip worker-wide change evidence',t=>{
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  const release=createWorkerInstructionRelease(store.db,{version:'fixture',activation:'fixture-release',
    tools:[{name:'claim',inputSchema:{type:'object'}}]});
  const before=fullSnapshot(store.db,'fixture-job');
  assert.equal(before.worker_instruction_input_shapes.length,1);
  assert.equal(before.worker_instruction_releases.length,1);
  assert.equal(before.worker_instruction_receipts.length,0);
  assert.equal(release.sent({subject:'inert',worker:'fixture-worker',issuer:'fixture',connection_id:'fixture'}),true);
  const after=fullSnapshot(store.db,'fixture-job');
  assert.equal(after.worker_instruction_receipts.length,1);
  assert.deepEqual(after.worker_instruction_tool_shapes,before.worker_instruction_tool_shapes);
});
