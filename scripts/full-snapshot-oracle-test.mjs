import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {changedColumns,fullSnapshot} from '../src/test-support/full-snapshot.mjs';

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

test('run-cap acquisition deadlines remain visible across assignment snapshots',t=>{
  const db=memory(t);
  db.exec(`
    CREATE TABLE hosted_run_caps(acquisition_key TEXT PRIMARY KEY,run_cap_deadline_at TEXT NOT NULL,
      run_cap_boot_id TEXT,run_cap_monotonic_ms INTEGER);
    INSERT INTO hosted_run_caps VALUES ('outer-acquisition','2026-12-13T03:00:00.000Z','fixture-boot',3000);
  `);
  const before=fullSnapshot(db,'fixture-first');
  assert.deepEqual(fullSnapshot(db,'fixture-second'),before);
  db.exec("UPDATE hosted_run_caps SET run_cap_monotonic_ms=4000 WHERE acquisition_key='outer-acquisition'");
  const after=fullSnapshot(db,'fixture-first');
  assert.deepEqual(changedColumns(before.hosted_run_caps[0],after.hosted_run_caps[0]),['run_cap_monotonic_ms']);
});

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {sealFile} from '../src/upgrade-snapshot.mjs';
function withSealedFixture(fn) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'seal-fault-'));
  const source=path.join(dir,'source'), destination=path.join(dir,'sealed');
  try { fs.writeFileSync(source,'fixture snapshot'); fn(source,destination,Buffer.alloc(32)); }
  finally { fs.rmSync(dir,{recursive:true,force:true}); }
}

test('a seal mode failure does not leave a destination that blocks retry',t=>withSealedFixture((source,destination,key)=>{
  const denied=new Error('fixture mode change failed');
  const chmod=t.mock.method(fs,'chmodSync',()=>{throw denied;});
  const fchmod=t.mock.method(fs,'fchmodSync',()=>{throw denied;});
  try { assert.throws(()=>sealFile(source,destination,key,{}),error=>error===denied); }
  finally { chmod.mock.restore(); fchmod.mock.restore(); }
  assert.equal(fs.existsSync(destination),false);
  sealFile(source,destination,key,{});
  assert.equal(fs.statSync(destination).mode & 0o777,0o600);
}));

test('a close failure preserves the original failure and still closes the output and unlinks',t=>withSealedFixture((source,destination,key)=>{
  const original=new Error('fixture write failed'), closeError=new Error('fixture close failed');
  const realOpen=fs.openSync, realClose=fs.closeSync, realWrite=fs.writeSync;
  let input, output; const closed=[];
  const open=t.mock.method(fs,'openSync',(file,...args)=>{ const fd=realOpen(file,...args); if(file===source) input=fd; if(typeof file==='string'&&file.startsWith(`${destination}.snapshot-`)) output=fd; return fd; });
  const close=t.mock.method(fs,'closeSync',fd=>{closed.push(fd);realClose(fd);if(fd===input) throw closeError;});
  const write=t.mock.method(fs,'writeSync',(fd,...args)=>{if(fd===output) throw original;return realWrite(fd,...args);});
  try { assert.throws(()=>sealFile(source,destination,key,{}),error=>error.code==='snapshot_write_unconfirmed'&&error.cause===original); }
  finally { open.mock.restore(); close.mock.restore(); write.mock.restore(); if(output!==undefined&&!closed.includes(output)) realClose(output); }
  assert.deepEqual(closed,[input,output]);
  assert.equal(fs.existsSync(destination),false);
  assert.deepEqual(fs.readdirSync(path.dirname(destination)),['source'],'the private staged output is unlinked too');
}));
