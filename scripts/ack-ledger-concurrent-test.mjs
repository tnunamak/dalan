import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AckLedger } from '../src/ack-ledger.mjs';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ack-ledger-concurrent-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return path.join(dir,'ack.db');
}

function withStaleMissing(t,file,construct) {
  const existsSync=fs.existsSync;
  let stale=true;
  const mock=t.mock.method(fs,'existsSync',function(candidate) {
    if(candidate===file&&stale) { stale=false; return false; }
    return existsSync(candidate);
  });
  try {
    const result=construct();
    assert.equal(stale,false,'constructor must exercise stale existence check');
    return result;
  } finally { mock.mock.restore(); }
}

test('a losing exclusive creator opens the ledger and preserves both acknowledgments',t=>{
  const file=fixture(t);
  let first,second,reopened;
  try {
    first=new AckLedger(file);
    second=withStaleMissing(t,file,()=>new AckLedger(file));
    const a=first.key('synthetic-a','body-a','binding-a');
    const b=second.key('synthetic-b','body-b','binding-b');
    first.record(a,'2026-01-01T00:00:00.000Z');
    second.record(b,'2026-01-01T00:00:01.000Z');
    first.close(); first=null;
    second.close(); second=null;
    reopened=new AckLedger(file);
    assert.equal(reopened.has(a),true);
    assert.equal(reopened.has(b),true);
    assert.equal(fs.statSync(file).mode&0o777,0o600);
  } finally {
    reopened?.close();
    second?.close();
    first?.close();
  }
});

test('existing and competing mode-0644 files remain forbidden',t=>{
  const file=fixture(t);
  fs.writeFileSync(file,'');
  fs.chmodSync(file,0o644);
  const expected=/acknowledgment ledger must be mode 0600/;
  assert.throws(()=>new AckLedger(file),expected);
  assert.throws(()=>withStaleMissing(t,file,()=>new AckLedger(file)),expected);
  assert.equal(fs.statSync(file).mode&0o777,0o644);
});

test('exclusive creation errors other than EEXIST are rethrown unchanged',t=>{
  const file=fixture(t);
  const openSync=fs.openSync;
  const failure=Object.assign(new Error('synthetic access failure'),{code:'EACCES'});
  const mock=t.mock.method(fs,'openSync',function(candidate,flags,...rest) {
    if(candidate===file&&flags==='wx') throw failure;
    return openSync(candidate,flags,...rest);
  });
  try { assert.throws(()=>new AckLedger(file),error=>error===failure); }
  finally { mock.mock.restore(); }
});

test('an acknowledgment covers the event on its binding, whatever the wording of a resend',t=>{
  const ledger=new AckLedger(fixture(t));
  try {
    ledger.record(ledger.key('event-1','Result ready: job A','binding-a'));
    assert.equal(ledger.has(ledger.key('event-1','Result ready for job A (reworded)','binding-a')),true,'a reworded resend is the same event');
    assert.equal(ledger.has(ledger.key('event-1','Result ready: job A','binding-b')),false,'another destination is not acknowledged');
    assert.equal(ledger.has(ledger.key('event-2','Result ready: job A','binding-a')),false,'another event is not acknowledged');
  } finally { ledger.close(); }
});

test('a reworded resend recorded at the same time keeps one acknowledgment per event and binding',t=>{
  const file=fixture(t);
  const first=new AckLedger(file), second=new AckLedger(file);
  try {
    first.record(first.key('event-1','Result ready: job A','binding-a'),'2026-01-01T00:00:00.000Z');
    second.record(second.key('event-1','Result ready for job A (reworded)','binding-a'),'2026-01-01T00:00:01.000Z');
    const rows=first.db.prepare('SELECT body_sha256,acknowledged_at FROM acknowledgments').all();
    assert.equal(rows.length,1,'the reworded record is the same acknowledgment');
    assert.equal(rows[0].acknowledged_at,'2026-01-01T00:00:00.000Z','the first acknowledgment is kept');
  } finally { first.close(); second.close(); }
});

test('a ledger made before the event-and-binding key is rebuilt once, keeping the earliest acknowledgment',t=>{
  const file=fixture(t);
  fs.closeSync(fs.openSync(file,'wx',0o600));
  const old=new DatabaseSync(file);
  old.exec('CREATE TABLE acknowledgments(event_id TEXT NOT NULL,body_sha256 TEXT NOT NULL,binding_sha256 TEXT NOT NULL,acknowledged_at TEXT NOT NULL,PRIMARY KEY(event_id,body_sha256,binding_sha256)) WITHOUT ROWID;');
  const insert=old.prepare('INSERT INTO acknowledgments VALUES(?,?,?,?)');
  insert.run('event-1','body-late','binding-a','2026-01-01T00:00:05.000Z');
  insert.run('event-1','body-early','binding-a','2026-01-01T00:00:01.000Z');
  insert.run('event-1','body-early','binding-b','2026-01-01T00:00:02.000Z');
  insert.run('event-2','body-x','binding-a','2026-01-01T00:00:03.000Z');
  old.close();
  const ledger=new AckLedger(file);
  try {
    const rows=ledger.db.prepare('SELECT event_id,body_sha256,binding_sha256,acknowledged_at FROM acknowledgments ORDER BY event_id,binding_sha256').all().map(row=>({...row}));
    assert.deepEqual(rows,[
      {event_id:'event-1',body_sha256:'body-early',binding_sha256:'binding-a',acknowledged_at:'2026-01-01T00:00:01.000Z'},
      {event_id:'event-1',body_sha256:'body-early',binding_sha256:'binding-b',acknowledged_at:'2026-01-01T00:00:02.000Z'},
      {event_id:'event-2',body_sha256:'body-x',binding_sha256:'binding-a',acknowledged_at:'2026-01-01T00:00:03.000Z'},
    ]);
    const key=ledger.db.prepare('PRAGMA table_info(acknowledgments)').all().filter(column=>column.pk>0).map(column=>column.name);
    assert.deepEqual(key,['event_id','binding_sha256']);
  } finally { ledger.close(); }
  const reopened=new AckLedger(file);
  try { assert.equal(reopened.db.prepare('SELECT count(*) AS n FROM acknowledgments').get().n,3,'a second open changes nothing'); }
  finally { reopened.close(); }
});
