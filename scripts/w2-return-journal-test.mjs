import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { migrateW2Return, bindW2Admission, recordW2Return, w2Inbox } from '../src/w2-return-journal.mjs';
import { readW2Horizon, inspectW2Bytes, W2_MAX_SECONDS } from '../src/w2-artifact-retention.mjs';

function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-w2-journal-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'fixture.sqlite'), job='synthetic-job', owner='fixture-owner';
  const reopen=()=>new DatabaseSync(file);
  const db=reopen();
  db.exec(`CREATE TABLE assignments(request_id TEXT PRIMARY KEY, owner_hash TEXT, status TEXT, revision TEXT);
    CREATE TABLE artifacts(id TEXT PRIMARY KEY, request_id TEXT, claim_id TEXT, kind TEXT, path TEXT, size INTEGER, sha256 TEXT, sealed INTEGER, retention_until TEXT);
    CREATE TABLE notifications(id TEXT PRIMARY KEY, request_id TEXT, kind TEXT);
    CREATE TABLE continuing_events(seq INTEGER PRIMARY KEY,request_id TEXT,kind TEXT);
    INSERT INTO assignments VALUES ('synthetic-job','fixture-owner','queued','r1');
    INSERT INTO notifications VALUES ('existing-effect','synthetic-job','t3');`);
  const tx=(conn,fn)=>{
    conn.exec('BEGIN IMMEDIATE');
    try { const v=fn();conn.exec('COMMIT');return v; } catch(error) { conn.exec('ROLLBACK');throw error; }
  };
  tx(db,()=>migrateW2Return(db));
  const artifact='art_fixture1234';
  const bytes=Buffer.from('exact synthetic report\n'), artifactPath=path.join(dir,artifact);
  const sha256=createHash('sha256').update(bytes).digest('hex');
  const nativeBytes=()=>{fs.writeFileSync(artifactPath,bytes,{mode:0o600});return {artifact_id:artifact,kind:'owner-report',size:bytes.length,sha256};};
  const insert=()=>db.prepare("INSERT INTO artifacts VALUES (?,?,?,?,?,?,?,1,?)").run(artifact,job,'claim-1','owner-report',artifactPath,bytes.length,sha256,'2030-01-01T00:00:00.000Z');
  const terminalAt=Date.parse('2029-02-01T00:00:00.000Z');
  const makeEvent=(conn,status)=>conn.prepare('INSERT INTO continuing_events(request_id,kind) VALUES (?,?)').run(job,status==='cancelled'?'cancelled':'completed');
  const project=(conn,at=terminalAt)=>w2Inbox(conn,job,at);
  t.after(()=>{try{db.close();}catch{}});
  return {tx,db,job,owner,insert,artifact,sha256,nativeBytes,terminalAt,reopen,artifactPath,project,makeEvent};
}
const horizon={kind:'owner_report',minimum_seconds:W2_MAX_SECONDS};
function admit(f) {
  return f.tx(f.db,()=>bindW2Admission(f.db,f.job,readW2Horizon(horizon)));
}
test('exact terminal result survives artifact and journal crash cuts',t=>{
  const f=fixture(t), {db,job,terminalAt,tx,project,reopen}=f;
  admit(f);
  assert.equal(project(db).state,'waiting');
  const native=f.nativeBytes();
  // No artifact row is authoritative before the existing bytes+terminal transaction commits.
  assert.throws(()=>tx(db,()=>{
    f.insert();fs.unlinkSync(f.artifactPath);
    f.makeEvent(db,'finished');
    recordW2Return(db,{id:job,status:'finished',outcome:'completed',reportId:'report-existing',archive:native,terminalAt});
  }),{code:'w2_artifact_unavailable'});
  assert.equal(db.prepare('SELECT count(*) n FROM artifacts').get().n,0);
  assert.equal(db.prepare('SELECT count(*) n FROM continuing_events').get().n,0);
  f.nativeBytes();
  // A crash after staging the exact artifact and recording return, but before commit, yields no receipt.
  assert.throws(()=>tx(db,()=>{
    f.insert();f.makeEvent(db,'finished');
    recordW2Return(db,{id:job,status:'finished',outcome:'completed',reportId:'report-existing',archive:native,terminalAt});
    throw new Error('fixture cut before commit');
  }),/fixture cut/);
  const reopened=reopen();
  t.after(()=>reopened.close());
  assert.equal(project(reopened).state,'waiting');
  tx(db,()=>{
    f.insert();f.makeEvent(db,'finished');
    recordW2Return(db,{id:job,status:'finished',outcome:'completed',reportId:'report-existing',archive:native,terminalAt});
    const exact=recordW2Return(db,{id:job,status:'finished',outcome:'completed',reportId:'report-existing',archive:native,terminalAt});
    assert.equal(exact.report_receipt_id,'report-existing');
    assert.throws(()=>recordW2Return(db,{id:job,status:'cancelled',terminalAt}),{code:'w2_return_conflict'});
  });
  const recovered=project(reopened);
  assert.equal(recovered.state,'snapshot');
  assert.equal(recovered.artifact.state,'ready');
  assert.equal(reopened.prepare('SELECT count(*) n FROM continuing_events').get().n,1);
  assert.equal(reopened.prepare('SELECT count(*) n FROM w2_return_terminal').get().n,1);
});
test('artifact horizon is verified as bytes, not metadata',t=>{
  const f=fixture(t), {db,job,tx,terminalAt,project}=f;
  assert.throws(()=>readW2Horizon({kind:'owner_report',minimum_seconds:W2_MAX_SECONDS+1}),{code:'w2_horizon_unavailable'});
  assert.equal(readW2Horizon({kind:'owner_report',minimum_seconds:W2_MAX_SECONDS+1,accept_seconds:60}).seconds,60);
  admit(f);
  tx(db,()=>{
    f.insert();f.makeEvent(db,'finished');
    recordW2Return(db,{id:job,status:'finished',outcome:'completed',reportId:'report-existing',archive:f.nativeBytes(),terminalAt});
  });
  const until=terminalAt+1000*W2_MAX_SECONDS;
  assert.equal(project(db,until-1).artifact.state,'ready');
  assert.equal(project(db,until).artifact.state,'expired');
  fs.unlinkSync(f.artifactPath);
  assert.equal(project(db,until-1).artifact.state,'unavailable');
  assert.equal(project(db,until-1).report_receipt_id,'report-existing');
  assert.equal(inspectW2Bytes({...db.prepare('SELECT * FROM artifacts').get(),path:f.artifactPath}),null);
});
test('closed requester recovers without arming a second delivery',t=>{
  const f=fixture(t), {db,job,tx,terminalAt,reopen,project}=f;
  admit(f);
  tx(db,()=>{
    f.makeEvent(db,'cancelled');
    recordW2Return(db,{id:job,status:'cancelled',terminalAt});
    assert.throws(()=>recordW2Return(db,{id:job,status:'finished',outcome:'completed',reportId:'report-other',archive:f.nativeBytes(),terminalAt}),{code:'w2_return_conflict'});
  });
  const restarted=reopen();
  t.after(()=>restarted.close());
  const recovered=project(restarted);
  assert.equal(recovered.state,'snapshot');
  assert.equal(recovered.status,'cancelled');
  assert.equal(recovered.artifact.state,'not_applicable');
  assert.deepEqual(restarted.prepare('SELECT id,kind FROM notifications').all().map(x=>({...x})),[{id:'existing-effect',kind:'t3'}]);
  assert.equal(restarted.prepare('SELECT count(*) n FROM continuing_events').get().n,1);
});
