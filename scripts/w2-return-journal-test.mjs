import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import * as journal from '../src/w2-return-journal.mjs';
import { DAY_MS, normalizeW2Horizon, readVerifiedOwnerBytes } from '../src/w2-artifact-retention.mjs';

const now=Date.UTC(2034,0,1);
const job='fixture-w2-return';
const receipt='fixture-receipt';
const body=Buffer.from('exact synthetic owner report\n');
const digest=createHash('sha256').update(body).digest('hex');
const artifact={artifact_id:'art_fixture_owner_report',kind:'owner-report',size:body.length,sha256:digest};
const frozen={kind:'owner-report',seconds:30*86400,minimum_seconds:30*86400};

function setup(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE assignments(request_id TEXT PRIMARY KEY);
    CREATE TABLE artifacts(id TEXT PRIMARY KEY,request_id TEXT,kind TEXT,path TEXT,size INTEGER,sha256 TEXT,sealed INTEGER,retention_until TEXT);`);
  assert.equal(typeof journal.migrateW2ReturnJournal,'function','the new Store journal must exist');
  journal.migrateW2ReturnJournal(db);
  const tx=fn=>{
    db.exec('BEGIN IMMEDIATE');
    try {const result=fn();db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  };
  const insertJob=()=>db.prepare('INSERT INTO assignments VALUES(?)').run(job);
  const insertArtifact=()=>db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?,1,?)')
    .run(artifact.artifact_id,job,artifact.kind,'/synthetic/owner-report',artifact.size,artifact.sha256,new Date(now+14*DAY_MS).toISOString());
  const reader=()=>Buffer.from(body);
  const bind=(h=frozen)=>journal.bindW2Return(db,job,h);
  const record=(values={})=>journal.recordW2Terminal(db,{requestId:job,receiptId:receipt,outcome:'completed',archive:artifact,at:now,reader,...values});
  const project=(at=now,read=reader)=>journal.readW2Return(db,job,{at,reader:read});
  return {db,tx,insertJob,insertArtifact,bind,record,project};
}

test('exact terminal result survives artifact and journal crash cuts',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();});
  assert.throws(()=>f.tx(()=>{f.insertArtifact();f.record();throw new Error('cut-before-commit');}),/cut-before-commit/u);
  assert.equal(f.project().state,'pending');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM artifacts').get().n,0);
  f.tx(()=>{f.insertArtifact();f.record();});
  assert.equal(f.project().event_sequence,1);
  assert.equal(f.project().receipt_id,receipt);
  assert.equal(f.project().artifact.state,'ready');
  assert.equal(f.db.prepare('SELECT retention_until FROM artifacts').get().retention_until,new Date(now+30*DAY_MS).toISOString());
  assert.throws(()=>f.tx(()=>f.record({receiptId:'different'})),/w2_terminal_conflict/u);
  assert.equal(f.project().receipt_id,receipt);
});

test('a finish whose archive is missing or unreadable still records its terminal result as unavailable',t=>{
  for(const outcome of ['completed','blocked','failed']) {
    const f=setup(t);
    f.tx(()=>{f.insertJob();f.bind();f.record({outcome});});
    const seen=f.project();
    assert.equal(seen.state,'terminal');
    assert.equal(seen.outcome,outcome);
    assert.deepEqual(seen.artifact,{state:'unavailable'});
  }
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.insertArtifact();f.record({reader:()=>null});});
  assert.deepEqual(f.project().artifact,{state:'unavailable'});
});

test('blocked and failed finishes keep their archive for the returning owner',t=>{
  for(const outcome of ['blocked','failed']) {
    const f=setup(t);
    f.tx(()=>{f.insertJob();f.bind();f.insertArtifact();f.record({outcome});});
    assert.equal(f.project().outcome,outcome);
    assert.equal(f.project().artifact.state,'ready');
    assert.equal(f.project().artifact.artifact_id,artifact.artifact_id);
  }
});

test('artifact horizon is verified as bytes, not metadata',t=>{
  const f=setup(t);
  assert.throws(()=>normalizeW2Horizon({kind:'owner-report',minimum_seconds:31*86400}),/w2_horizon_unavailable/u);
  const accepted=normalizeW2Horizon({kind:'owner-report',minimum_seconds:31*86400,accept_seconds:60});
  assert.equal(accepted.seconds,60);
  f.tx(()=>{f.insertJob();f.bind(accepted);f.insertArtifact();f.record();});
  assert.equal(f.project(now+59_999).artifact.state,'ready');
  assert.equal(f.project(now+60_000).artifact.state,'expired');
  assert.equal(f.project(now+10,()=>null).artifact.state,'unavailable');
  assert.equal(f.project(now+10,()=>Buffer.from('different')).artifact.state,'unavailable');
  assert.equal(f.db.prepare('SELECT retention_until FROM artifacts').get().retention_until,new Date(now+14*DAY_MS).toISOString());
  assert.equal(readVerifiedOwnerBytes(f.db.prepare('SELECT * FROM artifacts').get(),()=>Buffer.from(body)).length,body.length);
});

test('closed requester recovers without arming a second delivery',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.record({receiptId:null,outcome:'cancelled',archive:null});});
  assert.deepEqual(f.project().artifact,{state:'not_applicable'});
  assert.equal(f.project().outcome,'cancelled');
  assert.equal(f.project().event_sequence,1);
  assert.equal(f.project().receipt_id,null);
  assert.throws(()=>f.tx(()=>{f.insertArtifact();f.record();}),/w2_terminal_conflict/u);
  assert.equal(f.project().outcome,'cancelled');
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE '%notification%'").get().n,0);
});

// Real Store and protected artifact path, disposable directory, fixed clock, and no callback, host or network.
test('native ordinary Store keeps one return through rollback, owner re-open and cancel ordering',async t=>{
  const fs=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const root=fs.mkdtempSync(join(tmpdir(),'w2-native-fixture-'));
  const previousRoot=process.env.DOT_BRIDGE_WORKSPACE_ROOT;
  process.env.DOT_BRIDGE_WORKSPACE_ROOT=join(root,'workspace');
  let store;
  t.after(()=>{
    store?.db.close();
    if(previousRoot===undefined)delete process.env.DOT_BRIDGE_WORKSPACE_ROOT;
    else process.env.DOT_BRIDGE_WORKSPACE_ROOT=previousRoot;
    fs.rmSync(root,{recursive:true,force:true});
  });
  const {Store}=await import('../src/store.mjs');
  const {Workspace}=await import('../src/workspace.mjs');
  const {captureOwnerReportArtifact}=await import('../src/owner-report-artifact.mjs');
  let clock=now;
  const open=()=>new Store(join(root,'store.sqlite'),{now:()=>clock});
  store=open();
  const owner='fixture-owner',subject='fixture-subject';
  function submit(requestId,horizon=frozen,capability=owner) {
    const payload={schema_version:1,request_id:requestId,inputs:[],brief:'Offline W2 fixture',
      execution_scope:'read-only',expected_output:'fixture only'};
    const args=[payload,{mode:'none'},null,capability,false,null,'normal',null,payload,null,'dot','worker'];
    args[15]='fixture-submit';
    args[27]=horizon;
    return store.submit(...args);
  }
  const requestId='fixture-w2-native-report';
  assert.equal(typeof store.readW2Inbox,'function','native owner read must be wired');
  const submitted=submit(requestId);
  assert.equal(submitted.w2_return.state,'pending');
  assert.equal(submit(requestId).duplicate,true);
  assert.throws(()=>submit(requestId,{...frozen,seconds:60}),/KEY_CONFLICT/u);
  assert.throws(()=>submit(requestId,frozen,'other-fixture-owner'),/invalid owner capability/u);
  assert.throws(()=>store.readW2Inbox(requestId,'other-fixture-owner'),/invalid owner capability/u);
  let claim=store.claim(requestId,'fixture-worker',subject,30,null,'dot','fixture-acq-native',1000);
  const workspace=new Workspace(store,false), summary='Fixture summary', result='Fixture result';
  const finish=c=>store.finish(requestId,claim.claim_id,'completed',summary,result,subject,null,'dot',null,c);
  const capture=onRollback=>({owner_report_artifact:captureOwnerReportArtifact(store,workspace,
    {requestId,claimId:claim.claim_id,outcome:'completed',summary,result,onRollback})});
  assert.throws(()=>finish(onRollback=>{capture(onRollback);throw new Error('fixture cut before terminal commit');}),/fixture cut/u);
  assert.equal(store.readW2Inbox(requestId,owner).state,'pending');
  assert.equal(store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(requestId).n,0);
  assert.equal(store.db.prepare('SELECT count(*) n FROM artifacts WHERE request_id=?').get(requestId).n,0);
  const resultReceipt=finish(capture);
  const ready=store.readW2Inbox(requestId,owner);
  assert.equal(ready.artifact.state,'ready');
  assert.equal(ready.receipt_id,resultReceipt.receipt_id);
  assert.equal(finish(()=>{throw new Error('duplicate re-captured bytes');}).duplicate,true);
  assert.throws(()=>store.cancel(requestId),/already finished/u);
  const count=()=>store.db.prepare("SELECT count(*) n FROM notifications WHERE request_id=? AND kind!='wait'").get(requestId).n;
  const before=count();
  store.db.close();store=open();
  assert.deepEqual(store.readW2Inbox(requestId,owner),ready);
  assert.deepEqual(store.continuingEvents(requestId,owner,{after:0,limit:30}).w2_return,ready);
  assert.equal(count(),before,'new recovery must not arm any delivery');
  clock=now+30*DAY_MS-1;
  assert.equal(store.readW2Inbox(requestId,owner).artifact.state,'ready');
  clock++;
  assert.equal(store.readW2Inbox(requestId,owner).artifact.state,'expired');
  const cancelled='fixture-w2-native-cancel';
  submit(cancelled);
  claim=store.claim(cancelled,'fixture-worker',subject,30,null,'dot','fixture-acq-cancel',1000);
  store.cancel(cancelled);
  assert.equal(store.readW2Inbox(cancelled,owner).outcome,'cancelled');
  assert.throws(()=>store.finish(cancelled,claim.claim_id,'completed',summary,result,subject,null,'dot'),/assignment_cancelled/u);
  assert.equal(store.readW2Inbox(cancelled,owner).outcome,'cancelled');
});

test('a W2 promise never installs an expiry on a formerly indefinite owner-report row',t=>{
  const f=setup(t);
  f.tx(()=>{
    f.insertJob();f.bind();f.insertArtifact();
    f.db.prepare('UPDATE artifacts SET retention_until=NULL').run();
    f.record();
  });
  assert.equal(f.db.prepare('SELECT retention_until FROM artifacts').get().retention_until,null);
  assert.equal(f.project(now+30*DAY_MS).artifact.state,'expired');
});
