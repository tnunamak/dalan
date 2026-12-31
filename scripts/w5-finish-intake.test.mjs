import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { constants as sqlite } from 'node:sqlite';
import { fixtureEdit } from '../src/test-support/witnessed-db.mjs';

// Model file data and directory entries separately. No disk or host process is started.
const root='/fixture-w5-artifacts';
process.env.DALAN_WORKSPACE_ROOT=root;
const { Workspace }=await import('../src/workspace.mjs');
// Load every module before the first test runs. Earlier tests mock fs, and on Node 24 a later top-level import
// would run its module body (contract-versions.mjs reads package.json) while such a mock is still active.
const { Store, SUPPORTED_SCHEMA_VERSION }=await import('../src/store.mjs');
const { freezeRequirements, isCheckStillPermitted, recordFrozenRequirements }=await import('../src/delegated-frozen-requirements.mjs');
const { scheduleCommittedVerification }=await import('../src/delegated-verification-followup.mjs');
const { buildResultText }=await import('../src/acp-bridge.mjs');
const { ownerBuildRead }=await import('../src/owner-report-return.mjs');
const { buildTestSummary }=await import('../src/build-test-summary.mjs');
const { formatGetSummary }=await import('../src/get-summary.mjs');
const folder=join(root,'artifacts'), id='art_00000000';
const file=join(folder,id), bytes=Buffer.from('a sealed candidate\n');

function storage(t,cut=null) {
  // The artifact is written under a private staging name, read back, then linked to its final name.
  const stages=[], fds=new Map(), stagePattern=new RegExp('^'+folder+'/\\.stage-'+id+'-[0-9a-f]{8}$');
  let staged=null, stagedBytes=Buffer.alloc(0), fileSynced=false, linked=false, folderSynced=false, rootSynced=false, row=false;
  const step=(name)=>{stages.push(name);if(name===cut) throw new Error('synthetic power cut: '+name);};
  t.mock.method(fs,'openSync',(name,flags)=>{
    const fd=stagePattern.test(name)?101:name===folder?102:name===root?103:0;
    assert.notEqual(fd,0,'all storage stays in the synthetic model');
    assert.equal(fd===101?flags==='wx':flags!=='wx',true);
    if(fd===101) staged=name;
    fds.set(fd,name);return fd;
  });
  t.mock.method(fs,'writeSync',(fd,value,offset,length)=>{
    assert.equal(fds.get(fd),staged); step('write');
    stagedBytes=Buffer.concat([stagedBytes,value.subarray(offset,offset+length)]);return length;
  });
  t.mock.method(fs,'readFileSync',name=>{assert.equal(name,staged);return stagedBytes;});
  t.mock.method(fs,'fsyncSync',fd=>{
    if(fd===101) {assert.deepEqual(stagedBytes,bytes);step('file sync');fileSynced=true;}
    else if(fd===102) {assert.equal(linked,true);step('artifact dir sync');folderSynced=true;}
    else if(fd===103) {assert.equal(folderSynced,true);step('workspace dir sync');rootSynced=true;}
    else assert.fail('unknown sync');
  });
  t.mock.method(fs,'linkSync',(from,to)=>{
    assert.equal(from,staged);assert.equal(to,file);assert.equal(fileSynced,true);step('link');linked=true;
  });
  t.mock.method(fs,'unlinkSync',name=>{assert.equal(name,staged);});
  t.mock.method(fs,'closeSync',fd=>{assert.equal(fds.delete(fd),true);});
  t.mock.method(fs,'rmSync',name=>{
    if(name===file) linked=false;
    else {assert.equal(name,staged);stagedBytes=Buffer.alloc(0);}
  });
  const workspace=Object.create(Workspace.prototype);
  workspace.retention=()=>null;
  workspace.store={
    db:{isTransaction:true,prepare(sql){
      if(sql.startsWith('SELECT subject')) return {get:()=>({subject:'fixture',worker:'dot'})};
      assert.match(sql,/^INSERT INTO artifacts/);
      return {run:()=>{step('row commit');row=true;}};
    }},
    assertClaim(){},
    get:()=>({status:'claimed'}),
    assignmentMetadata:()=>({status:'claimed'})
  };
  return {save:()=>{
    const rollbacks=[];
    try{return workspace.saveArtifactInTransaction('fixture','claim','patch',bytes,id,
      callback=>rollbacks.push(callback));}
    catch(error){for(const fn of rollbacks)fn();throw error;}
  }, view:()=>({row, restartHasBytes:linked&&fileSynced&&folderSynced&&rootSynced, stages, openDescriptors:fds.size})};
}

test('one durable verification launch across two real Store connections and interrupted readback', async t => {
  const tmp=fs.mkdtempSync(join(os.tmpdir(),'w5-attempt-fixture-'));
  const requestId='fixture-attempt-job', reportId='fixture-attempt-report';
  const sha='8'.repeat(64), input='7'.repeat(64);
  const opts={now:()=>Date.parse(STAMP)};
  const file=join(tmp,'work.sqlite');
  const first=new Store(file,opts), second=new Store(file,opts);
  t.after(()=>{second.db.close();first.db.close();fs.rmSync(tmp,{recursive:true,force:true});});
  first.db.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,consumer)
    VALUES(?,'{}','fixture','','','finished',?,'owner-digest')`).run(requestId,STAMP);
  first.db.prepare(`INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at)
    VALUES(?,'fixture-claim','completed','fixture','fixture',?,?)`).run(requestId,reportId,STAMP);
  const candidate={state:'materialized',request_id:requestId,report_id:reportId,base_sha:BASE,
    patch_sha256:DIFF,tree_digest:sha,execution_input_sha256:input,materialized_path:'/fixture/w5-immutable-candidate'};
  first.db.prepare('INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?)')
    .run(reportId,requestId,JSON.stringify({candidate,verification:{state:'not_run',reason:'verification_pending'}}));
  first.db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,created_at,updated_at)
    VALUES(?,?,'verification','open',?,?,?)`).run(reportId,requestId,reportId+':verification',STAMP,STAMP);
  const frozen={plan:{id:'fixture-plan',version:1,checks:['unit']},acceptance:[]};
  const options={requestId,reportId,readRequirements:()=>frozen,stillPermitted:()=>true,readTreeDigest:()=>sha};
  let issued, settle, runs=0;
  const issuedPromise=new Promise(r=>{issued=r;});
  const released=new Promise(r=>{settle=r;});
  const exited={state:'exited',exit_code:0,execution_input_sha256:input,output:'ℹ tests 1\nℹ pass 1\nℹ fail 0'};
  const run=scheduleCommittedVerification(first,{...options,runCheck:async ({run_id})=>{
    runs++;
    issued(run_id);
    await released;
    return exited;
  }});
  try {
    const runId=await Promise.race([
      issuedPromise, run.then(()=>{throw new Error('dispatch never entered');}),
    ]);
    const duplicate=await scheduleCommittedVerification(second,{...options,runCheck:async ()=>{
      runs++;
      return exited;
    }});
    assert.equal(runs,1,'a second Store may not dispatch an already reserved verifier');
    assert.equal(duplicate,null);
    const attempt=second.db.prepare('SELECT * FROM delegated_verification_attempts WHERE report_id=?').get(reportId);
    const actual=second.db.prepare('SELECT run_id FROM delegated_verification_attempt_runs WHERE attempt_id=? AND check_id=?').get(attempt.attempt_id,'unit');
    assert.equal(actual.run_id,runId,'durable ID is visible to another Store before the host returns');
    assert.throws(()=>second.db.prepare('UPDATE delegated_verification_attempt_runs SET run_id=? WHERE attempt_id=?').run('other',attempt.attempt_id),/verification_run_immutable/);
    const workspace={store:second,finishVerificationNotRun:Workspace.prototype.finishVerificationNotRun};
    Workspace.prototype.recoverUnmaterializedVerification.call(workspace);
    const obligation=()=>second.db.prepare("SELECT state,receipt FROM delegated_result_obligations WHERE report_id=? AND kind='verification'").get(reportId);
    assert.equal(obligation().state,'unresolved');
    assert.equal(JSON.parse(obligation().receipt).reason,'verification_interrupted_unconfirmed');
    assert.equal(await scheduleCommittedVerification(second,{...options,runCheck:()=>assert.fail('restart must never relaunch')}),null);
    settle();
    assert.equal(await run,null,'the late fake exit does not overwrite the recovery disposition');
    assert.equal(obligation().state,'unresolved');
  } finally {settle();await run;}
});


// One materialized candidate with an open verification obligation, ready to schedule.
function verificationFixture(t,suffix) {
  // A preceding upload-storage test can leave its fs mocks installed when this file runs whole; Store open now touches the real filesystem.
  for(const name of ['existsSync','realpathSync','lstatSync','openSync','closeSync','fsyncSync','mkdirSync']) fs[name].mock?.restore();
  const tmp=fs.mkdtempSync(join(os.tmpdir(),'w5-attempt-'+suffix+'-'));
  const requestId='fixture-'+suffix+'-job', reportId='fixture-'+suffix+'-report';
  const sha='8'.repeat(64), input='7'.repeat(64);
  const file=join(tmp,'work.sqlite');
  const store=new Store(file,{now:()=>Date.parse(STAMP)});
  let closed=false;
  const close=()=>{ if(!closed){ store.db.close(); closed=true; } };
  t.after(()=>{close();fs.rmSync(tmp,{recursive:true,force:true});});
  store.db.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,consumer)
    VALUES(?,'{}','fixture','','','finished',?,'owner-digest')`).run(requestId,STAMP);
  store.db.prepare(`INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at)
    VALUES(?,'fixture-claim','completed','fixture','fixture',?,?)`).run(requestId,reportId,STAMP);
  const candidate={state:'materialized',request_id:requestId,report_id:reportId,base_sha:BASE,
    patch_sha256:DIFF,tree_digest:sha,execution_input_sha256:input,materialized_path:'/fixture/w5-immutable-candidate'};
  store.db.prepare('INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?)')
    .run(reportId,requestId,JSON.stringify({candidate,verification:{state:'not_run',reason:'verification_pending'}}));
  store.db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,created_at,updated_at)
    VALUES(?,?,'verification','open',?,?,?)`).run(reportId,requestId,reportId+':verification',STAMP,STAMP);
  const frozen={plan:{id:'fixture-plan',version:1,checks:['unit']},acceptance:[]};
  const count=table=>store.db.prepare('SELECT count(*) n FROM '+table).get().n;
  return {store,file,close,requestId,reportId,input,
    options:{requestId,reportId,readRequirements:()=>frozen,stillPermitted:()=>true,readTreeDigest:()=>sha},
    exited:{state:'exited',exit_code:0,execution_input_sha256:input,output:'\u2139 tests 1\n\u2139 pass 1\n\u2139 fail 0'},
    obligation:()=>store.db.prepare("SELECT state,receipt FROM delegated_result_obligations WHERE report_id=? AND kind='verification'").get(reportId),
    attempts:()=>count('delegated_verification_attempts'), attemptRuns:()=>count('delegated_verification_attempt_runs')};
}

test('a pre-dispatch throw releases the attempt so verification retries in-process and prunes on settlement', async t => {
  const f=verificationFixture(t,'predispatch');
  let runs=0, stamps=0;
  // The second stamp is taken inside reserveRunId's transaction, before any
  // run id is reserved or the runner invoked (the SQLITE_BUSY shape).
  const now=()=>{ if(++stamps===2) throw new Error('synthetic pre-dispatch failure'); return STAMP; };
  await assert.rejects(scheduleCommittedVerification(f.store,{...f.options,now,
    runCheck:async ()=>{ runs++; return f.exited; }}),/synthetic pre-dispatch failure/);
  assert.equal(runs,0,'no check was dispatched');
  assert.equal(f.attempts(),0,'the seized attempt is released, not held until a restart');
  assert.equal(f.obligation().state,'open');
  const result=await scheduleCommittedVerification(f.store,{...f.options,now:()=>STAMP,
    runCheck:async ()=>{ runs++; return f.exited; }});
  assert.equal(runs,1,'the retry dispatches in the same process');
  assert.equal(result.verification.state,'passed');
  assert.equal(f.obligation().state,'done');
  assert.equal(f.attempts(),0,'settlement prunes the attempt row and its frozen binding');
  assert.equal(f.attemptRuns(),0,'run rows cascade with the pruned attempt');
  assert.match(f.obligation().receipt,/unit/,'the retained receipt still names the settled check');
});

test('a throw after a run id is reserved still never starts verification again', async t => {
  const f=verificationFixture(t,'postreserve');
  let runs=0, stamps=0;
  // Stamps: seize, reserve, then settlement -- the throw lands after dispatch.
  const now=()=>{ if(++stamps===3) throw new Error('synthetic settlement failure'); return STAMP; };
  await assert.rejects(scheduleCommittedVerification(f.store,{...f.options,now,
    runCheck:async ()=>{ runs++; return f.exited; }}),/synthetic settlement failure/);
  assert.equal(runs,1);
  assert.equal(f.attempts(),1,'the fence stays seized once dispatch may have happened');
  assert.equal(f.attemptRuns(),1);
  assert.equal(f.obligation().state,'open');
  assert.equal(await scheduleCommittedVerification(f.store,{...f.options,now:()=>STAMP,
    runCheck:async ()=>{ runs++; return f.exited; }}),null);
  assert.equal(runs,1,'a retry never starts a second verification');
});

test('a check that an update stopped keeps the result waiting, and Dalan runs it again by itself after the start',async t=>{
  const f=verificationFixture(t,'update');
  const stopped=await scheduleCommittedVerification(f.store,{...f.options,runCheck:async ()=>({state:'not_run',reason:'interrupted_by_update',host_stop:'verified'})});
  assert.deepEqual(stopped,{interrupted:true});
  assert.equal(f.obligation().state,'open','no verdict, and the result still waits');
  assert.equal(f.attempts(),0);
  let runs=0;
  const workspace={store:f.store,restarting:false,resumeDue:true,resuming:new Set(),finishVerificationNotRun:Workspace.prototype.finishVerificationNotRun,
    verifyCommittedMaterialization:()=>scheduleCommittedVerification(f.store,{...f.options,runCheck:async ()=>{runs++;return f.exited;}})};
  Workspace.prototype.recoverUnmaterializedVerification.call(workspace);
  assert.equal(f.obligation().state,'open','the start does not settle it as lost');
  const settled=await new Promise(resolve=>Workspace.prototype.resumeInterruptedChecks.call(workspace,resolve));
  assert.equal(settled,f.requestId);
  assert.equal(runs,1);
  assert.equal(f.obligation().state,'done');
  assert.equal(JSON.parse(f.obligation().receipt).state,'passed');
});

test('a check that failed before an update stopped the next one stays failed, and only the stopped one runs again',async t=>{
  const f=verificationFixture(t,'update-failed'),frozen={plan:{id:'fixture-plan',version:1,checks:['unit','slow','last']},acceptance:[]};
  const options={...f.options,readRequirements:()=>frozen}, runs=[];
  const attempt=answers=>scheduleCommittedVerification(f.store,{...options,runCheck:async ({check_id})=>{runs.push(check_id);return answers[check_id]??f.exited;}});
  const stopped={state:'not_run',reason:'interrupted_by_update',host_stop:'verified'};
  const workspace={store:f.store,restarting:false,resumeDue:true,resuming:new Set(),finishVerificationNotRun:Workspace.prototype.finishVerificationNotRun};
  const resume=answers=>{workspace.resumeDue=true;workspace.verifyCommittedMaterialization=()=>attempt(answers);
    return new Promise(resolve=>Workspace.prototype.resumeInterruptedChecks.call(workspace,resolve));};
  // Stopped twice: what had ended is kept over both.
  assert.deepEqual(await attempt({unit:{...f.exited,exit_code:1},slow:stopped,last:stopped}),{interrupted:true});
  await resume({last:stopped});
  assert.equal(f.obligation().state,'open');
  await resume({});
  assert.deepEqual(runs,['unit','slow','last','slow','last','last']);
  const {state,verification,receipts}=JSON.parse(f.obligation().receipt);
  assert.equal(state,'failed');
  assert.deepEqual(verification.checks.map(check=>[check.check_id,check.state]),[['unit','failed'],['slow','passed'],['last','passed']]);
  assert.equal(receipts.length,3);
});

test('a check whose stop is not proved is not run again after an update',async t=>{
  const f=verificationFixture(t,'update-unproved');
  await scheduleCommittedVerification(f.store,{...f.options,runCheck:async ()=>({state:'not_run',reason:'interrupted_by_update',host_stop:'unverified'})});
  assert.equal(f.obligation().state,'indeterminate');
});

test('timeout after dispatch retains only exact run IDs through a Store reopen, never relaunches', async t => {
  const f=verificationFixture(t,'timeout-after-dispatch');
  let runs=0, stamps=0, runId;
  await assert.rejects(scheduleCommittedVerification(f.store,{...f.options,now:()=>{
    if(++stamps===3) throw new Error('fixture receipt settlement failed');
    return STAMP;
  },runCheck:async spec=>{runs++;runId=spec.run_id;return f.exited;}}), /fixture receipt settlement failed/);
  assert.equal(runs,1);
  assert.equal(f.attemptRuns(),1);
  // A malformed historical ID must not bring arbitrary bytes into owner evidence.
  const {attempt_id}=f.store.db.prepare('SELECT attempt_id FROM delegated_verification_attempts').get();
  f.store.db.prepare('INSERT INTO delegated_verification_attempt_runs VALUES(?,?,?,?)')
    .run(attempt_id,'fixture-corrupt','/fixture/private/path',STAMP);
  f.close();
  const reopened=new Store(f.file,{now:()=>Date.parse(STAMP)+1});
  try {
    const {settleOverdueVerifications}=await import('../src/delegated-results-store.mjs');
    reopened.transaction(()=>settleOverdueVerifications(reopened.db,{nowMs:Date.parse(STAMP)+1,maxOpenMs:1}));
    const obligation=reopened.db.prepare("SELECT state,receipt FROM delegated_result_obligations WHERE report_id=? AND kind='verification'").get(f.reportId);
    assert.equal(obligation.state,'unresolved');
    assert.deepEqual(JSON.parse(obligation.receipt),{
      state:'not_run',reason:'verification_timed_out',stop_verified:null,dispatch_state:'dispatch_unconfirmed',run_ids:[runId],
    });
    assert.equal(reopened.db.prepare('SELECT count(*) n FROM delegated_verification_attempts').get().n,0,'frozen binding was pruned');
    assert.equal(reopened.db.prepare('SELECT count(*) n FROM delegated_verification_attempt_runs').get().n,0,'private reservation rows were pruned');
    assert.equal(await scheduleCommittedVerification(reopened,{...f.options,runCheck:async()=>{runs++;return f.exited;}}),null);
    assert.equal(runs,1);
  } finally { reopened.db.close(); }
});

test('timeout without a reservation is reported separately from unconfirmed dispatch', async t => {
  const f=verificationFixture(t,'timeout-before-dispatch');
  // Model the process dying after seizure but before any check reservation.
  f.store.db.prepare(`INSERT INTO delegated_verification_attempts
    (report_id,request_id,operation_id,attempt_id,binding,reserved_at) VALUES(?,?,?,?,?,?)`)
    .run(f.reportId,f.requestId,f.reportId+':verification','fixture-attempt','{}',STAMP);
  const {settleOverdueVerifications}=await import('../src/delegated-results-store.mjs');
  f.store.transaction(()=>settleOverdueVerifications(f.store.db,{nowMs:Date.parse(STAMP)+1,maxOpenMs:1}));
  assert.equal(f.obligation().state,'unresolved');
  assert.deepEqual(JSON.parse(f.obligation().receipt),{
    state:'not_run',reason:'verification_timed_out',stop_verified:null,dispatch_state:'not_dispatched',
  });
});

test('timeout does not claim stop or non-start for an untracked legacy obligation', async t => {
  const f=verificationFixture(t,'timeout-untracked');
  const {settleOverdueVerifications}=await import('../src/delegated-results-store.mjs');
  f.store.transaction(()=>settleOverdueVerifications(f.store.db,{nowMs:Date.parse(STAMP)+1,maxOpenMs:1}));
  assert.deepEqual(JSON.parse(f.obligation().receipt),{
    state:'not_run',reason:'verification_timed_out',stop_verified:null,dispatch_state:'dispatch_not_recorded',
  });
});

test('startup recovery after dispatch retains only exact run IDs through a Store reopen, never relaunches', async t => {
  const f=verificationFixture(t,'startup-after-dispatch');
  let runs=0, stamps=0, runId;
  await assert.rejects(scheduleCommittedVerification(f.store,{...f.options,now:()=>{
    if(++stamps===3) throw new Error('fixture receipt settlement failed');
    return STAMP;
  },runCheck:async spec=>{runs++;runId=spec.run_id;return f.exited;}}), /fixture receipt settlement failed/);
  assert.equal(runs,1);
  assert.equal(f.attemptRuns(),1);
  // A malformed historical ID must not bring arbitrary bytes into owner evidence.
  const {attempt_id}=f.store.db.prepare('SELECT attempt_id FROM delegated_verification_attempts').get();
  f.store.db.prepare('INSERT INTO delegated_verification_attempt_runs VALUES(?,?,?,?)')
    .run(attempt_id,'fixture-corrupt','/fixture/private/path',STAMP);
  f.close();
  const reopened=new Store(f.file,{now:()=>Date.parse(STAMP)+1});
  try {
    const workspace=Object.assign(Object.create(Workspace.prototype),{store:reopened});
    workspace.recoverUnmaterializedVerification();
    const obligation=reopened.db.prepare("SELECT state,receipt FROM delegated_result_obligations WHERE report_id=? AND kind='verification'").get(f.reportId);
    assert.equal(obligation.state,'unresolved');
    assert.deepEqual(JSON.parse(obligation.receipt),{
      state:'not_run',reason:'verification_interrupted_unconfirmed',dispatch_state:'dispatch_unconfirmed',run_ids:[runId],
    });
    assert.equal(reopened.db.prepare('SELECT count(*) n FROM delegated_verification_attempts').get().n,0,'frozen binding was pruned');
    assert.equal(reopened.db.prepare('SELECT count(*) n FROM delegated_verification_attempt_runs').get().n,0,'private reservation rows were pruned');
    assert.equal(await scheduleCommittedVerification(reopened,{...f.options,runCheck:async()=>{runs++;return f.exited;}}),null);
    assert.equal(runs,1);
  } finally { reopened.db.close(); }
});

test('startup recovery without a reservation is reported separately from unconfirmed dispatch', async t => {
  const f=verificationFixture(t,'startup-before-dispatch');
  // Model the process dying after seizure but before any check reservation.
  f.store.db.prepare(`INSERT INTO delegated_verification_attempts
    (report_id,request_id,operation_id,attempt_id,binding,reserved_at) VALUES(?,?,?,?,?,?)`)
    .run(f.reportId,f.requestId,f.reportId+':verification','fixture-attempt','{}',STAMP);
  const workspace=Object.assign(Object.create(Workspace.prototype),{store:f.store});
  workspace.recoverUnmaterializedVerification();
  assert.equal(f.obligation().state,'unresolved');
  assert.deepEqual(JSON.parse(f.obligation().receipt),{
    state:'not_run',reason:'verification_interrupted_unconfirmed',dispatch_state:'not_dispatched',
  });
});

test('startup recovery does not claim stop or non-start for an untracked legacy obligation', async t => {
  const f=verificationFixture(t,'startup-untracked');
  const workspace=Object.assign(Object.create(Workspace.prototype),{store:f.store});
  workspace.recoverUnmaterializedVerification();
  assert.deepEqual(JSON.parse(f.obligation().receipt),{
    state:'not_run',reason:'verification_interrupted_unconfirmed',dispatch_state:'dispatch_not_recorded',
  });
});

test('the attempt fence installs on a pre-existing schema-89 database', async t => {
  const tmp=fs.mkdtempSync(join(os.tmpdir(),'w5-attempt-migration-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const file=join(tmp,'work.sqlite'), opts={now:()=>Date.parse(STAMP)};
  const before=new Store(file,opts);
  before.db.exec(`DROP TABLE delegated_verification_attempt_runs;
    DROP TABLE delegated_verification_attempts; PRAGMA user_version=89;`);
  before.db.close();
  const after=new Store(file,opts);
  t.after(()=>after.db.close());
  assert.equal(after.db.prepare('PRAGMA user_version').get().user_version,SUPPORTED_SCHEMA_VERSION);
  for(const table of ['delegated_verification_attempts','delegated_verification_attempt_runs'])
    assert.ok(after.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),table+' is created on open');
});


test('SealGcPowerCut: a sealed snapshot row follows the file and directory barriers',t=>{
  const f=storage(t);
  assert.equal(f.save().artifact_id,id);
  assert.deepEqual(f.view(),{row:true,restartHasBytes:true,
    stages:['write','file sync','link','artifact dir sync','workspace dir sync','row commit'],openDescriptors:0});
});

for(const cut of ['write','file sync','link','artifact dir sync','workspace dir sync','row commit'])
  test('SealGcPowerCut: no sealed snapshot on '+cut+' failure',t=>{
    const f=storage(t,cut);
    assert.throws(()=>f.save(),new RegExp('synthetic power cut: '+cut));
    assert.equal(f.view().row,false);
    assert.equal(f.view().restartHasBytes,false);
    assert.equal(f.view().openDescriptors,0);
  });

// All check facts are inserted as fictional DB observations. Nothing launches a
// subprocess, talks to a supervisor, reads real credentials, or opens a socket.
const BASE='1'.repeat(40), DIFF='2'.repeat(64), SEAL='art_fixture_patch';
const SUBJECT='fixture-subject';
const STAMP='2026-01-01T00:00:00.000Z';
const NO_START=JSON.stringify({host:{verified:true,reason:'host_supervisor_not_started',receipt_protocol:1}});

function fixture(t,{dbFile=':memory:',connected=false}={}) {
  const opts={now:()=>Date.parse(STAMP)};
  const open=name=>{
    const instance=new Store(name,opts);
    if(connected){
      instance.connectionIsLive=id=>['fixture-conn-a','fixture-conn-b'].includes(id);
      instance.destinationProfile=()=>instance.workers;
      instance.inClaimQuestionWorkers.add('dot');
    }
    return instance;
  };
  const store=open(dbFile),session=store.db.createSession();
  t.after(()=>{session.close();store.db.close();});
  const submit=id=>{
    const data={schema_version:1,request_id:id,brief:'Inert finish fixture',execution_scope:'implementation',
      expected_output:'fixture only',inputs:[{github_repo:'fixture/patches',base_sha:BASE}]};
    store.submit(data,{mode:'none'},null,SUBJECT,false,null,'normal',null,data,null,'dot','host');
    return store.claim(id,'fixture',SUBJECT,10,null,'dot','fixture-'+id,60000,null,connected?'fixture-conn-a':null);
  };
  const a=submit('fixture-verifier-a'),b=submit('fixture-finisher-b');
  // A strict (protocol) job runs the same intake inside its own command receipt.
  const strictBody=JSON.stringify({source:'fixture-source',policy:'fixture-policy',deliverable:'offline candidate'});
  const submitStrict=id=>{
    const data={schema_version:1,request_id:id,brief:'Inert strict finish fixture',execution_scope:'implementation',
      expected_output:'fixture only',inputs:[{github_repo:'fixture/patches',base_sha:BASE}],scope_paths:[],
      protocol:{profile:'job-v0',source:'fixture-source',scope:'fixture-scope',policy:'fixture-policy',destination:'owner',
        retain_until_ms:Date.parse(STAMP)+86400000}};
    store.submit(data,{mode:'none'},null,SUBJECT,false,null,'normal',null,data,null,'dot','host');
    return store.claim(id,'fixture',SUBJECT,10,null,'dot','fixture-'+id,60000,
      {key:'claim',revision:store.protocolRevision(id),epoch:0,args:{artifact_ids:[]}});
  };
  const add=(id,request,claim,status,stop,error=null,stopEvidence=null,hostInvoked=null)=>{
    store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,error,
      stop_verified,stop_evidence,delegated_finish_facts) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id,request,claim,'default',DIFF,status,STAMP,error,stop,stopEvidence,
        hostInvoked===null?null:JSON.stringify({host_invoked:hostInvoked}));
  };
  add('check-a','fixture-verifier-a',a.claim_id,'running',null);
  add('check-b','fixture-finisher-b',b.claim_id,'busy',1,'check_busy',NO_START,false);
  const attempt={check_run_id:'check-b',base_sha:BASE,diff_sha256:DIFF};
  const workspace=Object.create(Workspace.prototype);
  workspace.store=store;
  workspace.activeChecks=new Set();
  const captured=[];
  // Stand-in for the separately tested fsync path; the real Store transaction
  // still controls whether these fixture bytes become an authoritative result.
  // It keeps the real guard: only a pending finish may capture while a check runs.
  workspace.snapshotInTransaction=(requestId,claimId,subject,worker,onRollback,{whileCheckRuns=false}={})=>{
    if(workspace.activeChecks.has(requestId)&&!whileCheckRuns) throw new Error('check still running');
    captured.push([requestId,claimId,subject,worker]);
    onRollback(()=>captured.pop());
    const seal=requestId==='fixture-finisher-b'?SEAL:'art_fixture_patch_'+requestId.replaceAll('-','_');
    const {epoch}=store.db.prepare('SELECT epoch FROM claims WHERE request_id=? AND claim_id=?').get(requestId,claimId);
    store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,
      origin_claim_id,origin_epoch) VALUES(?,?,?,'patch','/fixture/patch',1,?,1,?,?,?)`)
      .run(seal,requestId,claimId,DIFF,STAMP,claimId,epoch);
    return {base_sha:BASE,diff_sha256:DIFF,diff_bytes:1,patch_artifact:{artifact_id:seal,kind:'patch',size:1,sha256:DIFF}};
  };
  // capture: 'busy' is the proved busy no-start; 'pending' is the server's intake when that proof
  // is fenced or the check is still running; 'plain' is the ordinary finish snapshot.
  const capture=(requestId,claimId,options)=>rollback=>{
    const kind=options.capture??'busy',ids=options.artifactIds??[];
    if(kind==='busy') return workspace.snapshotBusyFinishInTransaction(requestId,claimId,SUBJECT,'dot',ids,options.attempt??attempt,rollback,options.pinned);
    const snapshot=()=>kind==='pending'?workspace.snapshotPendingFinishInTransaction(requestId,claimId,SUBJECT,'dot',rollback)
      :workspace.snapshotInTransaction(requestId,claimId,SUBJECT,'dot',rollback);
    const pin=options.pinned??(ids.length&&workspace.pinFinishAttachments?.(requestId,claimId,ids));
    return pin?workspace.captureFinishAttachments(pin,snapshot):snapshot();
  };
  const finish=(options={})=>(options.target??store).finish('fixture-finisher-b',b.claim_id,options.outcome??'completed',
    options.summary??'An offline candidate',options.result??'Exact fictional result',options.subject??SUBJECT,null,'dot',null,
    capture('fixture-finisher-b',b.claim_id,options),null,options.artifactIds??[]);
  // ctx is fixed per finish key: a replay must repeat the original command exactly.
  const strictFinish=(job,options={})=>(options.target??store).finish(job.request_id,job.claim_id,'completed','An offline candidate',
    strictBody,SUBJECT,null,'dot',job.ctx,capture(job.request_id,job.claim_id,options),null,[]);
  const strict=id=>{
    const grant=submitStrict(id);
    return {...grant,request_id:id,ctx:{key:'finish-'+id,revision:store.protocolRevision(id),epoch:grant.epoch,args:{artifact_ids:[]}}};
  };
  let uploads;
  const upload=(id,text)=>{
    if(!uploads) {
      const files=new Map(),descriptors=new Map();let serial=500;
      const stat=item=>({dev:30n,ino:item.inode,size:BigInt(item.bytes.length),mtimeNs:1n,ctimeNs:2n,isFile:()=>true});
      t.mock.method(fs,'lstatSync',name=>{
        if(name===root||name===folder)return {isDirectory:()=>true};
        assert.ok(name.startsWith(folder+'/'),'only synthetic attachment paths are read');
        return files.has(name)?stat(files.get(name)):undefined;
      });
      t.mock.method(fs,'openSync',(name,flags)=>{
        assert.ok(files.has(name),'only an existing synthetic attachment can be opened');
        assert.ok(flags&fs.constants.O_NOFOLLOW);
        const fd=++serial;descriptors.set(fd,files.get(name));return fd;
      });
      t.mock.method(fs,'fstatSync',fd=>stat(descriptors.get(fd)));
      t.mock.method(fs,'readSync',(fd,buffer,offset,length,position)=>
        descriptors.get(fd).bytes.copy(buffer,offset,position,position+length));
      t.mock.method(fs,'closeSync',fd=>assert.equal(descriptors.delete(fd),true));
      uploads={files,descriptors,nextInode:()=>BigInt(++serial)};
    }
    const path=join(folder,id),bytes=Buffer.from(text),entry={inode:uploads.nextInode(),bytes};
    uploads.files.set(path,entry);
    store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,
      created_at,origin_claim_id,origin_epoch) VALUES(?,?,?,'upload',?,?,?,1,?,?,?)`)
      .run(id,'fixture-finisher-b',b.claim_id,path,bytes.length,createHash('sha256').update(bytes).digest('hex'),STAMP,b.claim_id,b.epoch);
    return {
      corrupt:replacement=>{assert.equal(Buffer.byteLength(replacement),bytes.length);entry.bytes=Buffer.from(replacement);},
      replace:()=>{uploads.files.set(path,{inode:uploads.nextInode(),bytes:Buffer.from(entry.bytes)});},
      disappear:()=>{uploads.files.delete(path);},
      restore:()=>{entry.bytes=Buffer.from(bytes);uploads.files.set(path,entry);},
      opened:()=>uploads.descriptors.size,
    };
  };
  const reopen=()=>{
    // Transfer only committed changes into a fresh in-memory Store. Its startup
    // seeds fixed keys independently, so replace only those insert conflicts.
    const fresh=new Store(':memory:',opts);
    t.after(()=>fresh.db.close());
    // A restart restores rows the first Store already committed under its witness, so the guard triggers are suspended
    // for exactly this restore (fixtureEdit) and reinstalled before the fresh Store is used.
    const applied=fixtureEdit(fresh.db,()=>fresh.db.applyChangeset(session.changeset(),{onConflict:kind=>kind===sqlite.SQLITE_CHANGESET_CONFLICT
      ?sqlite.SQLITE_CHANGESET_REPLACE:sqlite.SQLITE_CHANGESET_ABORT}));
    assert.equal(applied,true,'the committed rows must restore without a foreign key or data conflict');
    return fresh;
  };
  return {store,a,b,add,finish,attempt,workspace,captured,upload,reopen,strict,strictFinish,peer:()=>open(dbFile)};
}

test('finish preserves a usable build and reads one typed line when the host did not run tests', t=>{
  const f=fixture(t), id='fixture-finisher-b';
  const receipt=f.finish();
  const row=f.store.get(id), report=row.report;
  assert.equal(report.receipt_id,receipt.receipt_id);
  assert.equal(report.result,'Exact fictional result');
  assert.equal(report.outcome,'completed');
  assert.ok(report.workspace_evidence.patch_artifact);
  const text=buildResultText(row,report.result,Buffer.from('a sealed candidate'));
  assert.equal(text.split('\n').filter(line=>line.startsWith('Tests:')).join('\n'),'Tests: Dalan has no test result for this change (host_busy). The worker listed no test run; if its report names none either, nobody is known to have tested it. Run the project\'s tests when you join this change.');
  assert.doesNotMatch(text,/\bblocked\b/i);
});

test('one exact owner-plan test receipt says ran and retains the completed report, whether red or green',async t=>{
  for(const pass of [true,false]) await t.test(pass?'green':'red',async sub=>{
    const f=fixture(sub), requestId='fixture-finisher-b', repo='fixture/patches', tree='4'.repeat(64), input='5'.repeat(64);
    const frozen=freezeRequirements(f.store.get(requestId).assignment,{[repo]:{
      verification_plan:{id:'fixture-plan',version:1,checks:['changed-test']},
      checks:{'changed-test':{argv:['node','--test','fixture-changed.test.mjs']}}}});
    f.store.transaction(()=>recordFrozenRequirements(f.store.db,requestId,frozen));
    const reportId=f.finish().receipt_id;
    const candidate={state:'materialized',request_id:requestId,report_id:reportId,
      base_sha:BASE,patch_sha256:DIFF,tree_digest:tree,execution_input_sha256:input,materialized_path:'/fictional-w5/candidate'};
    candidate.artifact_id='fixture-patch-artifact';
    f.store.db.prepare(`UPDATE delegated_results SET fields=json_set(fields,'$.candidate',json(?))
      WHERE request_id=? AND report_id=?`).run(JSON.stringify(candidate),requestId,reportId);
    // A settled pass is read only against the exact plan and candidate the intake receipt bound.
    const bodyRow=f.store.db.prepare('SELECT body FROM delegated_result_receipts WHERE report_id=? AND request_id=?').get(reportId,requestId);
    f.store.db.prepare('UPDATE delegated_result_receipts SET body=? WHERE report_id=? AND request_id=?').run(JSON.stringify({
      ...JSON.parse(bodyRow.body),plan:{id:'fixture-plan',version:1,checks:['changed-test'],acceptance:[]},
      candidate:{artifact_id:candidate.artifact_id,sha256:DIFF}}),reportId,requestId);
    const get=()=>ownerBuildRead(f.store.get(requestId),{checking:f.store.verificationSettling(requestId),exactOwner:true});
    const pending=get();
    assert.deepEqual(pending,{request_id:requestId,status:'checking',report:null});
    assert.deepEqual(f.store.consumptionFor(requestId),[]);
    assert.equal(f.store.claimWaiterDelivery(requestId,0),null,'the exact completion cannot be fetched from the waiter');
    const calls=[];
    await scheduleCommittedVerification(f.store,{requestId,reportId,readRequirements:()=>frozen,
      stillPermitted:id=>id==='changed-test',readTreeDigest:()=>tree,
      runCheck:async chosen=>{
        calls.push(chosen.check_id);
        assert.deepEqual(get(),pending,'host output is not readable until the exact leg settles');
        const output=`# tests 1\n# pass ${pass?1:0}\n# fail ${pass?0:1}\n# skipped 0\n`;
        return {state:'exited',exit_code:pass?0:1,execution_input_sha256:input,output,phase:'check',
          dependencies:'base_lockfile',output_artifact_id:'art_fixture_run_output',output_sha256:'6'.repeat(64)};
      }
    });
    assert.deepEqual(calls,['changed-test']);
    const row=get();
    assert.equal(row.report.receipt_id,reportId);
    assert.equal(row.report.result,'Exact fictional result');
    assert.equal(row.report.outcome,'completed');
    assert.match(row.test_summary,pass?/^Tests: owner verification passed; changed-test reported 1 passed, 0 failed/:/^Tests: owner verification failed; changed-test reported 0 passed, 1 failed/);
    assert.match(row.test_summary,/art_fixture_run_output/);
    const read=buildResultText(row,row.report.result,Buffer.from('a sealed candidate'));
    assert.deepEqual(read.split('\n').filter(line=>line.startsWith('Tests: ')),[row.test_summary]);
  });
});

test('RevocationAndTerminalCommitOrder: a copied candidate exit is usable only under commit-time owner authority',async t=>{
  for(const change of ['withdraw','definition','unavailable','after commit']) await t.test(change,async sub=>{
    const f=fixture(sub), requestId='fixture-finisher-b', repo='fixture/patches';
    const ownerConfig=(firstArg='fixture-first.test.mjs',first=true)=>({
      [repo]:{verification_plan:{id:'fixture-plan',version:1,checks:first?['first','last']:['last']},
        checks:{first:{argv:['node','--test',firstArg]},last:{argv:['node','--test','fixture-last.test.mjs']}}}
    });
    const frozen=freezeRequirements(f.store.get(requestId).assignment,ownerConfig());
    f.store.transaction(()=>recordFrozenRequirements(f.store.db,requestId,frozen));
    const reportId=f.finish().receipt_id, tree='4'.repeat(64), input='5'.repeat(64);
    const candidate={state:'materialized',request_id:requestId,report_id:reportId,
      base_sha:BASE,patch_sha256:DIFF,tree_digest:tree,execution_input_sha256:input,
      materialized_path:'/fictional-w5/candidate'};
    f.store.db.prepare(`UPDATE delegated_results SET fields=json_set(fields,'$.candidate',json(?))
      WHERE request_id=? AND report_id=?`).run(JSON.stringify(candidate),requestId,reportId);
    let current=ownerConfig();
    const changePolicy=()=>{
      current=change==='definition'?ownerConfig('fixture-replacement.test.mjs'):
        change==='unavailable'?null:ownerConfig(undefined,false);
    };
    const view=()=>f.store.get(requestId).report.delegated_result;
    assert.equal(view().verification.reason,'verification_pending');
    const calls=[];
    const result=await scheduleCommittedVerification(f.store,{requestId,reportId,readRequirements:()=>frozen,
      stillPermitted:check=>{
        if(!current) throw new Error('synthetic owner policy unreadable');
        return isCheckStillPermitted(frozen,current,check);
      },
      readTreeDigest:()=>tree,
      runCheck:async ({check_id})=>{
        calls.push(check_id);
        assert.equal(view().verification.reason,'verification_pending');
        // Both exact synthetic exits have been produced. The preceding check
        // may no longer be authorized when the aggregate is consumed.
        if(check_id==='last'&&change!=='after commit') changePolicy();
        return {state:'exited',exit_code:0,execution_input_sha256:input};
      }
    });
    assert.deepEqual(calls,['first','last']);
    const saved=view(), replay=f.store.get(requestId).report.receipt_id;
    const obligation=saved.obligations.find(o=>o.kind==='verification');
    // fw-F1-06 (218909764): settling the owner leg is recorded on the obligation row; the result and receipts
    // accepted at intake are never rewritten.
    const row=f.store.db.prepare(`SELECT state,receipt FROM delegated_result_obligations
      WHERE report_id=? AND request_id=? AND kind='verification'`).get(reportId,requestId);
    const leg=JSON.parse(row.receipt);
    assert.equal(replay,reportId);
    const stored=JSON.parse(f.store.db.prepare('SELECT fields FROM delegated_results WHERE report_id=? AND request_id=?').get(reportId,requestId).fields);
    assert.equal(stored.verification.reason,'verification_pending','the stored intake verification is not rewritten');
    assert.equal(f.store.db.prepare('SELECT json_extract(body,\'$.e5_check_runs\') r FROM delegated_result_receipts WHERE report_id=? AND request_id=?').get(reportId,requestId).r??'[]','[]','the stored intake receipts are not rewritten');
    if(change==='after commit') {
      assert.equal(result.verification.state,'passed');
      assert.equal(row.state,'done');
      assert.equal(leg.verification.state,'passed');
      assert.equal(leg.receipts.length,2);
      changePolicy();
      assert.deepEqual(view(),saved,'a lawful earlier commit remains historical');
    } else {
      assert.equal(leg.state,'not_run');
      assert.equal(leg.reason,change==='unavailable'?
        'verification_permission_unavailable':'verification_permission_changed');
      // A withdrawn or changed permission is refused by the owner; an unreadable policy stays unresolved.
      assert.equal(row.state,change==='unavailable'?'unresolved':'refused');
    }
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM check_runs').get().n,0);
  });
});

test('BusyVerifierDoesNotLoseOtherFinish: a proved no-start accepts while a different job is busy',t=>{
  const f=fixture(t);
  const free=f.store.freeLanes(SUBJECT);
  const receipt=f.finish();
  assert.equal(receipt.terminal,true);
  assert.equal(f.store.freeLanes(SUBJECT),free+1);
  const accepted=f.store.get('fixture-finisher-b').report;
  assert.equal(accepted.receipt_id,receipt.receipt_id);
  assert.equal(accepted.workspace_evidence.base_sha,BASE);
  assert.equal(accepted.workspace_evidence.patch_artifact.artifact_id,SEAL);
  const sealed=f.store.db.prepare('SELECT origin_epoch,sha256 FROM artifacts WHERE id=?').get(SEAL);
  assert.equal(sealed.origin_epoch,f.b.epoch);
  assert.equal(sealed.sha256,DIFF);
  assert.equal(f.store.db.prepare("SELECT status FROM check_jobs WHERE id='check-a'").get().status,'running');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM check_runs').get().n,0);
  const fields=JSON.parse(f.store.db.prepare('SELECT fields FROM delegated_results WHERE report_id=?')
    .get(receipt.receipt_id).fields);
  assert.equal(fields.verification.state,'not_run');
  assert.equal(fields.verification.reason,'host_busy');
  assert.equal(accepted.delegated_result.verification.state,'not_run');
  assert.equal(accepted.delegated_result.verification.reason,'host_busy');
  const replay=f.finish();
  assert.equal(replay.duplicate,true);
  assert.equal(replay.receipt_id,receipt.receipt_id);
  // Finish replay stays receipt-only; authoritative verification facts
  // remain readable from the original committed report, not a new check.
  assert.equal(Object.hasOwn(replay,'verification_state'),false);
  assert.equal(f.store.get('fixture-finisher-b').report.delegated_result.verification.reason,'host_busy');
  assert.equal(f.captured.length,1);
  assert.equal(f.store.freeLanes(SUBJECT),free+1);
});

test('BusyVerifierDoesNotLoseOtherFinish: an unconfirmed old same-request effect records the result but keeps its lane',t=>{
  const f=fixture(t);
  const free=f.store.freeLanes(SUBJECT);
  f.add('older-b','fixture-finisher-b',f.b.claim_id,'interrupted',0);
  f.store.db.prepare("UPDATE check_jobs SET started_at='2025-12-31T23:00:00.000Z' WHERE id='older-b'").run();
  // The old effect fences only the busy no-start label, and that attempt leaves nothing behind.
  assert.throws(()=>f.finish(),{code:'busy_finish_intake_fenced'});
  assert.equal(f.store.get('fixture-finisher-b').report,null);
  assert.equal(f.captured.length,0);
  // The server then stores the same finish once as a pending intake.
  const receipt=f.finish({capture:'pending'});
  assert.equal(receipt.terminal,true);
  assert.equal(f.store.get('fixture-finisher-b').report.receipt_id,receipt.receipt_id);
  assert.equal(f.store.get('fixture-finisher-b').report.delegated_result.verification.reason,'host_busy');
  assert.equal(f.store.freeLanes(SUBJECT),free,'an intake receipt is not stop proof: no successor gets the lane');
  assert.equal(f.finish({capture:'pending'}).receipt_id,receipt.receipt_id);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM reports WHERE request_id='fixture-finisher-b'").get().n,1);
  // A definitive fence is the one disposition that releases the lane.
  f.store.db.prepare("UPDATE check_jobs SET stop_verified=1 WHERE id='older-b'").run();
  assert.equal(f.store.freeLanes(SUBJECT),free+1);
  assert.equal(f.captured.length,1);
});

test('BusyVerifierDoesNotLoseOtherFinish: a strict protocol job is accepted once while a different job is busy',t=>{
  const f=fixture(t),s=f.strict('fixture-strict-s');
  f.add('check-s',s.request_id,s.claim_id,'busy',1,'check_busy',NO_START,false);
  const free=f.store.freeLanes(SUBJECT);
  const attempt={check_run_id:'check-s',base_sha:BASE,diff_sha256:DIFF};
  const receipt=f.strictFinish(s,{attempt});
  assert.equal(typeof receipt.receipt_id,'string');
  assert.equal(f.store.freeLanes(SUBJECT),free+1);
  const accepted=f.store.get(s.request_id).report;
  assert.equal(accepted.receipt_id,receipt.receipt_id);
  assert.equal(accepted.workspace_evidence.patch_artifact.sha256,DIFF);
  assert.equal(accepted.delegated_result.verification.state,'not_run');
  assert.equal(accepted.delegated_result.verification.reason,'host_busy');
  assert.equal(f.store.db.prepare("SELECT status FROM check_jobs WHERE id='check-a'").get().status,'running');
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM check_runs').get().n,0);
  assert.deepEqual(f.strictFinish(s,{attempt}),receipt,'the same finish command replays its receipt');
  assert.equal(f.store.protocolFacts(s.request_id).filter(x=>x.type==='finished').length,1);
  assert.equal(f.captured.length,1);
});

test('StrictJobBusyFinishKeepsStopFence: a strict finish is stored, and its lane waits for verified stop',t=>{
  const f=fixture(t),s=f.strict('fixture-strict-fence');
  f.add('check-fence',s.request_id,s.claim_id,'busy',1,'check_busy',NO_START,false);
  f.add('older-fence',s.request_id,s.claim_id,'interrupted',0);
  f.store.db.prepare("UPDATE check_jobs SET started_at='2025-12-31T23:00:00.000Z' WHERE id='older-fence'").run();
  const attempt={check_run_id:'check-fence',base_sha:BASE,diff_sha256:DIFF};
  const free=f.store.freeLanes(SUBJECT);
  assert.throws(()=>f.strictFinish(s,{attempt}),{code:'busy_finish_intake_fenced'});
  assert.equal(f.store.get(s.request_id).report,null);
  assert.equal(f.store.protocolFacts(s.request_id).filter(x=>x.type==='finished').length,0);
  const receipt=f.strictFinish(s,{capture:'pending'});
  assert.equal(f.store.get(s.request_id).report.receipt_id,receipt.receipt_id);
  assert.equal(f.store.get(s.request_id).status,'finished');
  assert.equal(f.store.get(s.request_id).report.delegated_result.verification.reason,'host_busy');
  assert.equal(f.store.freeLanes(SUBJECT),free,'the unverified old check still holds the lane');
  assert.deepEqual(f.strictFinish(s,{capture:'pending'}),receipt);
  assert.equal(f.store.protocolFacts(s.request_id).filter(x=>x.type==='finished').length,1);
  f.store.db.prepare("UPDATE check_jobs SET stop_verified=1 WHERE id='older-fence'").run();
  assert.equal(f.store.freeLanes(SUBJECT),free+1);
  assert.equal(f.captured.length,1);
});

test('FinishWhileOwnCheckRunsIsAcceptedOnce: one report, no deferral, and the running check is a typed not run',async t=>{
  for(const kind of ['ordinary','strict']) await t.test(kind,sub=>{
    const f=fixture(sub);
    const job=kind==='strict'?f.strict('fixture-strict-running'):{request_id:'fixture-finisher-b',claim_id:f.b.claim_id};
    f.store.db.prepare("DELETE FROM check_jobs WHERE request_id='fixture-finisher-b'").run();
    f.add('own-check',job.request_id,job.claim_id,'running',null);
    f.workspace.activeChecks.add(job.request_id);
    const free=f.store.freeLanes(SUBJECT);
    const send=options=>kind==='strict'?f.strictFinish(job,options):f.finish(options);
    // The ordinary snapshot cannot be taken while the check runs; that was the deferral.
    assert.throws(()=>send({capture:'plain'}),/check still running/);
    const receipt=send({capture:'pending'});
    assert.equal(receipt.deferred,undefined);
    const report=f.store.get(job.request_id).report;
    assert.equal(report.receipt_id,receipt.receipt_id);
    assert.equal(report.workspace_evidence.patch_artifact.sha256,DIFF);
    const verification=report.delegated_result.verification;
    assert.equal(verification.state,'not_run');
    assert.equal(verification.reason,'check_still_running');
    assert.deepEqual(verification.checks.map(check=>[check.check_id,check.state,check.reason]),
      [['default','not_run','check_still_running']]);
    assert.equal(f.store.freeLanes(SUBJECT),free,'a running check still holds the lane after intake');
    const replay=send({capture:'pending'});
    assert.equal(replay.receipt_id,receipt.receipt_id);
    if(kind==='ordinary') assert.equal(replay.duplicate,true);
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(job.request_id).n,1);
    assert.equal(f.captured.length,1);
    // The check's grant ended at intake. Its later end changes no report and is never a test failure.
    f.workspace.activeChecks.delete(job.request_id);
    f.store.db.prepare("UPDATE check_jobs SET status='failed',error='assignment finished',stop_verified=1,stop_evidence=? WHERE id='own-check'").run(NO_START);
    assert.equal(f.store.freeLanes(SUBJECT),free+1);
    const after=f.store.get(job.request_id).report;
    assert.equal(after.receipt_id,receipt.receipt_id);
    assert.equal(after.delegated_result.verification.reason,'check_still_running');
    assert.equal(send({capture:'pending'}).receipt_id,receipt.receipt_id);
  });
});

test('IntakeGateOrder: stale or unknown receipts do not link a patch, and stale snapshots roll back',t=>{
  const f=fixture(t);
  const free=f.store.freeLanes(SUBJECT);
  for(const attempt of [{...f.attempt,check_run_id:'check-a'},{...f.attempt,diff_sha256:'3'.repeat(64)},
    {...f.attempt,base_sha:'4'.repeat(40)}]) {
    assert.throws(()=>f.finish({attempt}),{code:'busy_finish_intake_fenced'});
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM artifacts').get().n,0);
  }
  assert.throws(()=>f.finish({artifactIds:['art_missing_input']}),/finish_attachment_unavailable/);
  f.store.db.prepare("UPDATE check_jobs SET stop_evidence=NULL WHERE id='check-b'").run();
  assert.throws(()=>f.finish(),{code:'busy_finish_intake_fenced'});
  f.store.db.prepare("UPDATE check_jobs SET stop_evidence=? WHERE id='check-b'").run(NO_START);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM reports').get().n,0);
  assert.equal(f.store.freeLanes(SUBJECT),free);
  assert.equal(f.captured.length,0);
  assert.equal(f.finish().terminal,true);
});

test('IntakeGateOrder: a winning owner note prevents capture in the original Store gate',t=>{
  const f=fixture(t);
  f.store.db.prepare('INSERT INTO owner_notes(id,request_id,at,text,sequence) VALUES(?,?,?,?,?)')
    .run('note_owner_fixture','fixture-finisher-b',STAMP,'A newer fixture instruction',1);
  const reply=f.finish();
  assert.equal(reply.deferred,true);
  assert.equal(reply.owner_notes.length,1);
  assert.equal(f.captured.length,0);
  assert.equal(f.store.db.prepare('SELECT count(*) n FROM reports').get().n,0);
});

test('IntakeGateOrder: metadata cannot preserve a busy-finish attachment with missing or corrupted bytes',async t=>{
  for(const change of ['corrupt','disappear']) await t.test(change,sub=>{
    const f=fixture(sub),id='art_fixture_intake_bytes';
    const attachment=f.upload(id,'fixture-content');
    const before=f.store.freeLanes(SUBJECT);
    attachment[change]('fixture-CONTENT');
    assert.throws(()=>f.finish({artifactIds:[id]}),/finish_attachment_unavailable/);
    assert.equal(f.store.get('fixture-finisher-b').report,null);
    assert.equal(f.store.freeLanes(SUBJECT),before);
    assert.equal(f.store.db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(SEAL),undefined);
    assert.equal(f.captured.length,0,'the staged patch rolls back with the failed intake');
    assert.equal(attachment.opened(),0);

    attachment.restore();
    const committed=f.finish({artifactIds:[id]});
    assert.equal(committed.terminal,true);
    attachment.disappear(); // A read-only replay is about the already accepted receipt, not a new attachment.
    const fresh=f.reopen();
    const replay=f.finish({target:fresh,artifactIds:[id]});
    assert.equal(replay.duplicate,true);
    assert.equal(replay.receipt_id,committed.receipt_id);
    assert.equal(attachment.opened(),0);
  });
});

test('IntakeGateOrder: same-byte replacement between attachment pin and snapshot cannot commit the finish',t=>{
  const f=fixture(t),id='art_fixture_replaced_intake';
  const attachment=f.upload(id,'fictional bytes'),snapshot=f.workspace.snapshotInTransaction;
  f.workspace.snapshotInTransaction=(...args)=>{
    const captured=snapshot(...args);
    attachment.replace();
    return captured;
  };
  assert.throws(()=>f.finish({artifactIds:[id]}),/finish_attachment_unavailable/);
  assert.equal(f.store.get('fixture-finisher-b').report,null);
  assert.equal(f.captured.length,0);
  assert.equal(f.store.db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(SEAL),undefined);
  assert.equal(attachment.opened(),0);
});

test('AttachmentCommitFence: a late synthetic storage loss rolls back the report and its snapshot',t=>{
  const f=fixture(t),job='fixture-finisher-b',id='art_fixture_late_storage_loss';
  const artifact=f.upload(id,'fictional bytes'), denials=f.store.recordClaimDenials.bind(f.store);
  t.mock.method(f.store,'recordClaimDenials',(...args)=>{
    denials(...args);
    if(args[0]===job) artifact.disappear();
  });
  const current=()=>f.store.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(job);
  const prior=current();
  assert.throws(()=>f.finish({capture:'plain',artifactIds:[id]}),{code:'finish_attachment_unavailable'});
  assert.deepEqual(current(),prior);
  noReport(f);
  assert.equal(artifact.opened(),0);
});

test('AttachmentIntakeCrashMatrix: no ordinary or pending receipt/effect survives a pruned or corrupt upload',async t=>{
  for(const capture of ['plain','pending']) for(const change of ['corrupt','disappear','prune']) await t.test(`${capture}/${change}`,sub=>{
    const f=fixture(sub),job='fixture-finisher-b',id='art_fixture_crash_upload',artifact=f.upload(id,'named bytes');
    if(change==='prune') f.store.db.prepare('DELETE FROM artifacts WHERE request_id=? AND id=?').run(job,id);
    else artifact[change]('BAD!! bytes');
    const visibleState=()=>['assignments','claims','reports','check_jobs','check_runs','notifications','delegated_results','delegated_result_receipts']
      .map(table=>f.store.db.prepare(`SELECT count(*) n FROM ${table}`).get().n);
    const before=visibleState(),lanes=f.store.freeLanes(SUBJECT);
    assert.throws(()=>f.finish({capture,artifactIds:[id]}),error=>{
      assert.equal(error.code,'finish_attachment_unavailable');
      assert.equal(JSON.parse(error.message).error,'finish_attachment_unavailable');
      return true;
    });
    assert.deepEqual(visibleState(),before,'no result, successor grant, check launch or notice appears');
    assert.equal(f.store.freeLanes(SUBJECT),lanes);
    assert.equal(f.store.get(job).status,'claimed');
    noReport(f);
    assert.equal(artifact.opened(),0);
  });
});

test('AttachmentIntakeCrashMatrix: a pending fallback cannot publish a same-byte replacement after capture',t=>{
  const f=fixture(t),id='art_fixture_pending_replace',artifact=f.upload(id,'fixture bytes');
  const snapshot=f.workspace.snapshotInTransaction;
  f.workspace.snapshotInTransaction=(...args)=>{
    const captured=snapshot(...args);
    artifact.replace();
    return captured;
  };
  assert.throws(()=>f.finish({capture:'pending',artifactIds:[id]}),{code:'finish_attachment_unavailable'});
  noReport(f);
  assert.equal(artifact.opened(),0);
});

test('AttachmentIntakeCrashMatrix: a changed owner or pinned input revision invalidates preflight before capture',async t=>{
  for(const changed of ['owner','revision']) await t.test(changed,sub=>{
    const f=fixture(sub),job='fixture-finisher-b',id='art_fixture_authority_pin';
    f.upload(id,'fictional bytes');
    const pinned=f.workspace.pinFinishAttachments(job,f.b.claim_id,[id]);
    if(changed==='owner') f.store.db.prepare('UPDATE assignments SET owner_hash=? WHERE request_id=?').run('new-fixture-owner',job);
    else f.store.db.prepare('INSERT INTO job_revisions(request_id,prior_id,input_revision,at) VALUES(?,?,?,?)')
      .run(job,'fixture-verifier-a','new-fixture-revision',STAMP);
    assert.throws(()=>f.finish({capture:'plain',artifactIds:[id],pinned}),{code:'finish_attachment_unavailable'});
    noReport(f);
  });
});

test('AttachmentIntakeCrashMatrix: an over-budget declared set is refused before any file is opened',t=>{
  const f=fixture(t),ids=Array.from({length:65},(_,i)=>`art_bound_fixture_${i}`);
  t.mock.method(fs,'openSync',()=>assert.fail('unexpected open before the aggregate bound'));
  assert.throws(()=>f.finish({capture:'plain',artifactIds:ids}),{code:'finish_attachment_unavailable'});
  noReport(f);
});

// IntakeLinearization: the winner is applied after the worker's advisory checks and before the finish transaction opens
// (first Store.transaction of the finish), so the Store's own in-transaction gates are the only thing that can fence it.
const interleave=(f,winner)=>{
  const real=f.store.transaction;let fired=false;
  f.store.transaction=function(fn){if(!fired){fired=true;winner();}return real.call(this,fn);};
  return ()=>{f.store.transaction=real;};
};
const noReport=f=>{
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM reports WHERE request_id='fixture-finisher-b'").get().n,0);
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM artifacts WHERE request_id='fixture-finisher-b' AND kind='patch'").get().n,0);
  assert.equal(f.captured.length,0);
};
test('IntakeLinearization: a cancellation, claim loss or new note that wins the order fences the stale finish',t=>{
  const cases={
    cancellation:[f=>f.store.cancel('fixture-finisher-b','owner withdrew'),error=>JSON.parse(error.message).error==='assignment_cancelled'],
    'claim loss':[f=>f.store.db.prepare("UPDATE claims SET state='abandoned' WHERE request_id='fixture-finisher-b'").run(),
      error=>!error.message.includes('receipt_')&&/claim|epoch|fence|refus/i.test(error.message)],
  };
  for(const [name,[winner,expected]] of Object.entries(cases)) {
    const f=fixture(t);let restore=interleave(f,()=>winner(f));
    const outcome=(()=>{try{return {reply:ordinaryFinish(f)};}catch(error){return {error};}})();
    restore();
    assert.ok(outcome.error,name+': the stale finish must not be accepted');
    assert.ok(expected(outcome.error),name+': '+outcome.error.message);
    noReport(f);
  }
  const f=fixture(t);let restore=interleave(f,()=>f.store.note('fixture-finisher-b','A newer fixture instruction'));
  const reply=ordinaryFinish(f);restore();
  assert.equal(reply.deferred,true);
  assert.equal(reply.owner_notes.length,1);
  noReport(f);
});

test('IntakeLinearization: a withdrawal that falls due before the insert fences the finish and keeps only evidence',t=>{
  const f=fixture(t),T=Date.parse(STAMP);
  // The clock passes the deadline after the finish's advisory check and before the transaction commits.
  const restore=interleave(f,()=>{
    f.store.db.prepare('INSERT INTO facade_withdrawals(request_id,intent,due_ms) VALUES(?,?,?)').run('fixture-finisher-b','fixture',T+1);
    f.store.nowMs=()=>T+2;
  });
  assert.throws(()=>ordinaryFinish(f),error=>JSON.parse(error.message).error==='assignment_cancelled');
  restore();
  noReport(f);
  assert.equal(f.store.db.prepare("SELECT status FROM assignments WHERE request_id='fixture-finisher-b'").get().status,'cancelled');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM late_evidence WHERE request_id='fixture-finisher-b'").get().n,1);
});

test('IntakeLinearization: a finish that wins the order keeps its accepted result against a later cancel, note or claim change',t=>{
  const f=fixture(t),ids=['art_fixture_declared_a'];
  for(const attachmentId of ids) f.upload(attachmentId,'fictional ordinary bytes');
  const accepted=ordinaryFinish(f,{artifactIds:ids});
  assert.equal(accepted.duplicate,false);
  assert.throws(()=>f.store.cancel('fixture-finisher-b','too late'),/already finished/);
  assert.throws(()=>f.store.note('fixture-finisher-b','A note after the result'),/job_ended/);
  f.store.db.prepare("UPDATE claims SET state='abandoned' WHERE request_id='fixture-finisher-b'").run();
  const report=f.store.get('fixture-finisher-b').report;
  assert.equal(report.receipt_id,accepted.receipt_id);
  assert.equal(report.outcome,'completed');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM reports WHERE request_id='fixture-finisher-b'").get().n,1);
  assert.equal(f.captured.length,1);
});

test('FinishCanonicalReplayMatrix: display-only replay after restored Store keeps one original patch and receipt',t=>{
  const f=fixture(t),a='art_fixture_declared_a',b='art_fixture_declared_b';
  f.upload(a,'first fictional bytes');f.upload(b,'second fictional bytes');
  const committed=f.finish({artifactIds:[a,b]});
  const original=f.store.get('fixture-finisher-b').report;
  const fresh=f.reopen();
  const loaded=fresh.get('fixture-finisher-b').report;
  assert.equal(loaded.receipt_id,committed.receipt_id);
  assert.equal(loaded.workspace_evidence.patch_artifact.sha256,DIFF);
  assert.equal(Object.hasOwn(loaded.delegated_result,'_busy_finish_replay'),false);
  for(const artifactIds of [[b,a],[a,b,a]]) {
    const replay=f.finish({target:fresh,summary:'Regenerated display wording',artifactIds});
    assert.equal(replay.duplicate,true);
    assert.equal(replay.receipt_id,committed.receipt_id);
  }
  assert.equal(fresh.get('fixture-finisher-b').report.summary,original.summary);
  assert.equal(fresh.get('fixture-finisher-b').report.result,original.result);
  assert.equal(fresh.db.prepare("SELECT count(*) n FROM reports WHERE request_id='fixture-finisher-b'").get().n,1);
  assert.equal(fresh.db.prepare("SELECT count(*) n FROM artifacts WHERE request_id='fixture-finisher-b' AND kind='patch'").get().n,1);
  assert.equal(f.captured.length,1);
});

test('FinishCanonicalReplayMatrix: changed outcome, result bytes or attachment set are not a second finish',t=>{
  const f=fixture(t),artifact='art_fixture_declared_a';
  f.upload(artifact,'fictional attachment');
  const accepted=f.finish({artifactIds:[artifact]});
  for(const options of [{artifactIds:[]},{artifactIds:['art_fixture_other']},
    {artifactIds:[artifact],result:'Exact fictional result\n'},
    {artifactIds:[artifact],outcome:'blocked'}]) {
    assert.throws(()=>f.finish(options),error=>{
      const reply=JSON.parse(error.message);
      return reply.error==='already_accepted'&&reply.receipt_id===accepted.receipt_id;
    });
  }
  assert.throws(()=>f.finish({subject:'fictional-foreign-owner',artifactIds:[]}),error=>
    !error.message.includes(accepted.receipt_id)&&!error.message.includes('already_accepted'));
  assert.equal(f.store.get('fixture-finisher-b').report.receipt_id,accepted.receipt_id);
  assert.equal(f.captured.length,1);
});

// The ordinary (not busy) intake path: the same replay identity as the busy path.
const ordinaryFinish=(f,options={})=>(options.target??f.store).finish('fixture-finisher-b',f.b.claim_id,options.outcome??'completed',
  options.summary??'An offline candidate',options.result??'Exact fictional result',SUBJECT,null,'dot',null,
  rollback=>f.workspace.snapshotInTransaction('fixture-finisher-b',f.b.claim_id,SUBJECT,'dot',rollback),options.connectionId??null,options.artifactIds??[]);
const alreadyAccepted=receipt=>error=>{
  const reply=JSON.parse(error.message);
  return reply.error==='already_accepted'&&reply.request_id==='fixture-finisher-b'&&reply.receipt_id===receipt&&
    /do not call finish again with other text; call list_pending/i.test(reply.message);
};

test('FinishCanonicalReplayMatrix: SummaryOnlyChangeIsExactReplay on the ordinary path keeps the first summary',t=>{
  const f=fixture(t),ids=['art_fixture_declared_a','art_fixture_declared_b'];
  for(const attachmentId of ids) f.upload(attachmentId,'fictional ordinary bytes');
  const accepted=ordinaryFinish(f,{artifactIds:ids});
  assert.equal(accepted.duplicate,false);
  const fresh=f.reopen();
  const replay=ordinaryFinish(f,{target:fresh,summary:'Regenerated display wording',artifactIds:ids});
  assert.equal(replay.duplicate,true);
  assert.equal(replay.receipt_id,accepted.receipt_id);
  assert.equal(fresh.get('fixture-finisher-b').report.summary,'An offline candidate');
  assert.equal(fresh.db.prepare("SELECT count(*) n FROM reports WHERE request_id='fixture-finisher-b'").get().n,1);
  assert.equal(f.captured.length,1);
});

test('FinishCanonicalReplayMatrix: AttachmentReorderIsReplay on the ordinary path',t=>{
  const f=fixture(t),a='art_fixture_declared_a',b='art_fixture_declared_b';
  f.upload(a,'first fictional bytes'); f.upload(b,'second fictional bytes');
  const accepted=ordinaryFinish(f,{artifactIds:[a,b]});
  for(const artifactIds of [[b,a],[a,b,a]]) {
    const replay=ordinaryFinish(f,{artifactIds});
    assert.equal(replay.duplicate,true);
    assert.equal(replay.receipt_id,accepted.receipt_id);
  }
  for(const artifactIds of [[a],[],[a,b,'art_fixture_other']])
    assert.throws(()=>ordinaryFinish(f,{artifactIds}),alreadyAccepted(accepted.receipt_id));
});

test('FinishCanonicalReplayMatrix: ResultChangeIsTypedAlreadyAccepted on the ordinary path',t=>{
  const f=fixture(t),ids=['art_fixture_declared_a'];
  for(const attachmentId of ids) f.upload(attachmentId,'fictional ordinary bytes');
  const accepted=ordinaryFinish(f,{artifactIds:ids});
  for(const result of ['Exact fictional result\n','Another fictional result'])
    assert.throws(()=>ordinaryFinish(f,{artifactIds:ids,result,summary:'Regenerated display wording'}),alreadyAccepted(accepted.receipt_id));
  assert.equal(f.store.get('fixture-finisher-b').report.result,'Exact fictional result');
  assert.equal(f.store.get('fixture-finisher-b').report.summary,'An offline candidate');
});

test('FinishCanonicalReplayMatrix: OutcomeChangeIsTypedAlreadyAccepted on the ordinary path',t=>{
  const f=fixture(t),ids=['art_fixture_declared_a'];
  for(const attachmentId of ids) f.upload(attachmentId,'fictional ordinary bytes');
  const accepted=ordinaryFinish(f,{artifactIds:ids});
  for(const outcome of ['blocked','failed'])
    assert.throws(()=>ordinaryFinish(f,{artifactIds:ids,outcome}),alreadyAccepted(accepted.receipt_id));
  assert.equal(f.store.get('fixture-finisher-b').report.outcome,'completed');
});

test('FinishCanonicalReplayMatrix: TypedReasonIsHashed on the ordinary path, display text is not',t=>{
  const f=fixture(t),ids=['art_fixture_declared_a'];
  for(const attachmentId of ids) f.upload(attachmentId,'fictional ordinary bytes');
  const blocked=summary=>ordinaryFinish(f,{artifactIds:ids,outcome:'blocked',summary});
  // A sealed patch turns the first blocked finish back once per claim; the second is stored. (needs_decision is not used here:
  // while the worker can still ask, that ending is turned back into a question instead.)
  assert.equal(blocked('reason: tests_not_runnable, pick a fictional option').deferred,true);
  const accepted=blocked('reason: tests_not_runnable, pick a fictional option');
  const replay=ordinaryFinish(f,{artifactIds:ids,outcome:'blocked',summary:'reason: tests_not_runnable, regenerated display wording'});
  assert.equal(replay.duplicate,true);
  assert.equal(replay.receipt_id,accepted.receipt_id);
  assert.throws(()=>ordinaryFinish(f,{artifactIds:ids,outcome:'blocked',summary:'reason: scope_denied, pick a fictional option'}),alreadyAccepted(accepted.receipt_id));
  assert.equal(f.store.get('fixture-finisher-b').report.summary,'reason: tests_not_runnable, pick a fictional option');
});

test('FinishCanonicalReplayMatrix: a report stored before its attachment set was kept replays on outcome and result',t=>{
  const f=fixture(t);
  f.upload('art_fixture_declared_a','fictional ordinary bytes');
  const accepted=ordinaryFinish(f,{artifactIds:['art_fixture_declared_a']});
  f.store.db.prepare("UPDATE delegated_results SET fields=json_remove(fields,'$._busy_finish_replay')").run();
  const replay=ordinaryFinish(f,{summary:'Regenerated display wording'});
  assert.equal(replay.duplicate,true);
  assert.equal(replay.receipt_id,accepted.receipt_id);
  assert.throws(()=>ordinaryFinish(f,{result:'Another fictional result'}),alreadyAccepted(accepted.receipt_id));
  assert.throws(()=>ordinaryFinish(f,{outcome:'failed'}),alreadyAccepted(accepted.receipt_id));
});

test('IntakeGateOrder: connected question or note and finish on two connections preserve the original winner',async t=>{
  const id='fixture-finisher-b',A='fixture-conn-a',B='fixture-conn-b';
  for(const kind of ['note','question']) for(const gateFirst of [true,false]) await t.test(`${kind} ${gateFirst?'before':'after'}`,sub=>{
    const dir=fs.mkdtempSync(join(tmpdir(),'dalan-w5-intake-writers-'));
    const f=fixture(sub,{dbFile:join(dir,'intake.db'),connected:true}),peer=f.peer();
    sub.after(()=>{peer.db.close();fs.rmSync(dir,{recursive:true,force:true});});
    const win=()=>kind==='note'?peer.note(id,'Consider the fictional input'):
      peer.askQuestion(id,f.b.claim_id,'question_fixture_intake','Which fictional option?',SUBJECT,'dot',null,A);
    const finish=(connectionId=A)=>ordinaryFinish(f,{connectionId});
    const measures=()=>[f.store.freeLanes(SUBJECT),...['reports','delegated_results','notifications','artifacts'].map(table=>
      f.store.db.prepare('SELECT count(*) n FROM '+table+' WHERE request_id=?').get(id).n)];
    if(gateFirst){
      let afterGate;
      const restore=interleave(f,()=>{win();afterGate=measures();});
      try {
        if(kind==='note') {
          const reply=finish();assert.equal(reply.deferred,true); assert.equal(reply.owner_notes.length,1);
          assert.equal(f.store.db.prepare('SELECT last_seen_note_seq FROM claims WHERE request_id=?').get(id).last_seen_note_seq,0);
        } else {
          assert.equal(f.store.db.prepare('SELECT count(*) n FROM question_parks').get().n,0);
          assert.throws(()=>finish(),{code:'QUESTION_OPEN'});
        }
      } finally { restore(); }
      noReport(f);
      assert.deepEqual(measures(),afterGate);
    } else {
      const accepted=finish();
      assert.throws(win,/terminal|finished|claim|job_ended/i);
      assert.equal(peer.get(id).report.receipt_id,accepted.receipt_id);
      assert.throws(()=>finish(B),e=>e.destination?.error==='connection_not_live'&&!e.message.includes(accepted.receipt_id));
      assert.equal(finish().receipt_id,accepted.receipt_id);
      assert.equal(f.captured.length,1);
    }
  });
});

function uploadStorage(t) {
  const {store,a,b,workspace,reopen}=fixture(t);
  workspace.retention=()=>null;
  const uploadId='art_fixture_durable_upload', fds=new Map(), events=[];
  let nextFd=200, serial=10, generation, filePath, contents, durableBytes, durableDirectory=false, durableRoot=false, fault;
  let replaceOnDirSync=false, requireDescriptor=false;
  const removed=[];
  const allocate=(name,data)=>{
    inside(name);assert.equal(contents,undefined);filePath=name;contents=Buffer.from(data);generation=++serial;
  };
  const step=name=>{events.push(name);if(fault===name) throw new Error('synthetic upload cut: '+name);};
  const inside=name=>assert.ok(typeof name==='string'&&name.startsWith(folder+'/'),'only fake upload path accessed');
  t.mock.method(fs,'existsSync',name=>{inside(name);return name===filePath&&contents!==undefined;});
  t.mock.method(fs,'writeFileSync',(name,data,opts)=>{
    assert.equal(opts.flag,'wx');allocate(name,data);
  });
  // Resolve only already-held descriptor names in this synthetic FS.
  function throughFd(name) {
    const match=typeof name==='string'?/^\/proc\/self\/fd\/(\d+)(?:\/(.*))?$/.exec(name):null;
    if(!match)return name;
    const opened=fds.get(Number(match[1]));
    assert.ok(opened,'directory descriptor is still held');
    return match[2]?join(opened.name,match[2]):opened.name;
  }
  t.mock.method(fs,'openSync',(input,mode)=>{
    const name=throughFd(input);
    if(name==='/'||name===folder||name===root)assert.notEqual(typeof mode,'string');
    else if(mode==='wx+'||typeof mode==='number'&&(mode&fs.constants.O_EXCL)) {
      if(contents!==undefined)throw Object.assign(new Error('fixture path already exists'),{code:'EEXIST'});
      allocate(name,Buffer.alloc(0));mode='r+';
    } else {
      inside(name);assert.equal(name,filePath);
      if(typeof mode==='number') {
        assert.ok(mode&fs.constants.O_NOFOLLOW);assert.ok(mode&fs.constants.O_NONBLOCK);
        mode=mode&fs.constants.O_RDWR?'r+':'r';
      }
      assert.ok(['r','r+','a'].includes(mode));
    }
    const fd=nextFd++;fds.set(fd,{name,mode,generation,dirty:false});return fd;
  });
  const readable=fd=>{
    const opened=fds.get(fd);assert.equal(opened?.name,filePath);return opened;
  };
  t.mock.method(fs,'readSync',(fd,out,ofs,len,position)=>{
    readable(fd);return contents.copy(out,ofs,position,position+len);
  });
  t.mock.method(fs,'readFileSync',subject=>{
    if(typeof subject==='number') readable(subject);
    else {assert.equal(requireDescriptor,false,'final seal must not reopen its verified payload by pathname');inside(subject);assert.equal(subject,filePath);}
    return Buffer.from(contents);
  });
  t.mock.method(fs,'writeSync',(fd,data,offset,length,position)=>{
    const opened=readable(fd);assert.ok(['a','r+'].includes(opened.mode));opened.dirty=true;
    assert.ok(position===undefined||position===contents.length);
    contents=Buffer.concat([contents,data.subarray(offset,offset+length)]);
    return length;
  });
  t.mock.method(fs,'fsyncSync',fd=>{
    const opened=fds.get(fd);
    if(opened.name===folder){
      step('artifact directory');durableDirectory=true;
      if(replaceOnDirSync){replaceOnDirSync=false;generation=++serial;}
    }
    else if(opened.name===root){step('workspace directory');durableRoot=true;}
    else {
      readable(fd);step(opened.dirty?'append bytes':'sealed bytes');opened.dirty=false;
      durableBytes=Buffer.from(contents);
    }
  });
  t.mock.method(fs,'statSync',name=>{inside(name);return {size:contents.length};});
  const fileIdentity=inode=>({dev:7n,ino:BigInt(inode),size:BigInt(contents.length),mtimeNs:1n,ctimeNs:2n,isFile:()=>true});
  t.mock.method(fs,'lstatSync',input=>{
    const name=throughFd(input);
    if(name===root||name===folder) return {isDirectory:()=>true};
    inside(name);return contents===undefined?undefined:fileIdentity(generation);
  });
  t.mock.method(fs,'fstatSync',fd=>fileIdentity(readable(fd).generation));
  t.mock.method(fs,'unlinkSync',input=>{
    assert.equal(throughFd(input),filePath);assert.ok(contents);assert.equal(store.db.isTransaction,true);
    removed.push(generation);contents=undefined;
  });
  t.mock.method(fs,'closeSync',fd=>{assert.equal(fds.delete(fd),true);});
  const row=()=>store.db.prepare('SELECT size,sealed,sha256 FROM artifacts WHERE client_artifact_id=?').get(uploadId);
  const upload=(offset,text,final,digest=textHash(text),target={})=>(target.workspace??workspace)[target.inner?'chunkInTransaction':'chunk'](
    target.request??'fixture-finisher-b',target.claimId??b.claim_id,target.subject??SUBJECT,uploadId,
    offset,Buffer.from(text).toString('base64'),final,digest,'dot',proof=>{
      if(!final)return;
      assert.equal(proof.row.sealed,1);
      step('seal publication');
    });
  return {store,a,b,workspace,reopen,upload,row,events,removed,body:()=>contents?.toString(),path:()=>filePath,
    replaceIdentity:()=>{generation=++serial;},cut:name=>{fault=name;},openCount:()=>fds.size,
    interruptedSuffix:text=>{contents=Buffer.concat([contents,Buffer.from(text)]);},
    replaceSameLength:text=>{assert.equal(Buffer.byteLength(text),contents.length);contents=Buffer.from(text);},
    replaceOnDirectorySync:()=>{replaceOnDirSync=true;},requireDescriptor:()=>{requireDescriptor=true;},
    restartBytes:()=>durableDirectory&&durableRoot?durableBytes?.toString():undefined};
}

const textHash=text=>createHash('sha256').update(text).digest('hex');

test('SealGcPowerCut: an exact interrupted upload is synced before the durable seal',t=>{
  const f=uploadStorage(t);
  assert.equal(f.upload(0,'part',false).sealed,false);
  f.interruptedSuffix('-end');
  const digest=textHash('part-end');
  const receipt=f.upload(4,'-end',true,digest);
  assert.equal(receipt.sealed,true);
  assert.equal(f.row().sha256,digest);
  assert.deepEqual(f.events,['append bytes','sealed bytes','artifact directory','workspace directory','seal publication']);
  assert.equal(f.restartBytes(),'part-end');
  assert.equal(f.openCount(),0);
});

for(const cut of ['sealed bytes','artifact directory','workspace directory','seal publication'])
  test('SealGcPowerCut: uploaded bytes cannot gain a seal when '+cut+' fails',t=>{
    const f=uploadStorage(t);
    f.upload(0,'body',false);
    f.cut(cut);
    assert.throws(()=>f.upload(0,'body',true),new RegExp('synthetic upload cut: '+cut));
    assert.equal(f.row().sealed,0);
    assert.equal(f.row().sha256,null);
    assert.equal(f.openCount(),0);
    if(cut!=='seal publication') assert.equal(f.restartBytes(),undefined);
  });

test('SealGcPowerCut: an upload digest mismatch publishes no durable seal',t=>{
  const f=uploadStorage(t);
  f.upload(0,'body',false);
  assert.throws(()=>f.upload(0,'body',true,textHash('different')),/artifact digest mismatch/);
  assert.deepEqual(f.events,['append bytes']);
  assert.equal(f.row().sealed,0);
  assert.equal(f.row().sha256,null);
  assert.equal(f.openCount(),0);
});

test('SealGcPowerCut: the same final chunk cannot replay a seal after earlier bytes change',t=>{
  const f=uploadStorage(t), digest=textHash('part-tail');
  assert.equal(f.upload(0,'part',false).offset,4);
  assert.equal(f.upload(4,'-tail',true,digest).sealed,true);
  const fresh=f.reopen(),resumed=Object.create(f.workspace);
  resumed.store=fresh;
  const replay=()=>f.upload(4,'-tail',true,digest,{workspace:resumed});
  assert.equal(replay().sha256,digest,'intact final receipt survives an exact retry after reopen');
  const published=f.events.length;
  f.replaceSameLength('PART-tail'); // Same size and same exact terminal chunk; different whole-file digest.
  assert.throws(replay,/artifact integrity failure/);
  assert.equal(f.events.length,published,'no duplicate proof was published for altered bytes');
  assert.equal(f.openCount(),0);
  assert.equal(f.row().sha256,digest,'declining replay does not rewrite historical metadata');
});

test('SealGcPowerCut: same bytes on a replacement pathname cannot inherit an in-flight seal',t=>{
  const f=uploadStorage(t),digest=textHash('part');
  f.upload(0,'part',false);f.replaceOnDirectorySync();
  assert.throws(()=>f.upload(0,'part',true,digest),/artifact generation changed/);
  assert.equal(f.row().sealed,0);
  assert.equal(f.row().sha256,null);
  assert.equal(f.body(),'part','replacement fixture bytes remain untouched');
  assert.deepEqual(f.events,['append bytes','sealed bytes','artifact directory','workspace directory']);
  assert.deepEqual(f.removed,[]);
  assert.equal(f.openCount(),0);
});

test('SealGcPowerCut: the native final receipt only consumes the same verified descriptor bytes',t=>{
  const f=uploadStorage(t),digest=textHash('part-tail');
  assert.equal(f.upload(0,'part',false).offset,4);
  f.requireDescriptor();
  assert.equal(f.upload(4,'-tail',true,digest).sha256,digest);
  assert.equal(f.upload(4,'-tail',true,digest).sha256,digest);
  assert.equal(f.openCount(),0);
});

function retirementFixture(t) {
  const f=fixture(t), id='art_fixture_retirement', file=join(folder,id), opens=new Set();
  const observed=[];
  let nextFd=301, item, failing;
  const step=name=>{observed.push(name);if(failing===name) throw Object.assign(new Error('synthetic retirement cut: '+name),{code:'EIO'});};
  const missing=()=>Object.assign(new Error('synthetic missing entry'),{code:'ENOENT'});
  // The artifact folder is reached only through the pinned descriptor the cleanup opens (a /proc/self/fd anchor).
  const directory={dev:10n,ino:100n,birthtimeNs:5000n,uid:BigInt(process.getuid()),mode:0o40700n,isDirectory:()=>true,isFile:()=>false};
  const identity=(generation=1,regular=true)=>({
    dev:10n,ino:BigInt(generation),size:1n,mtimeNs:1000n,ctimeNs:2000n,birthtimeNs:3000n,nlink:1n,mtimeMs:0,
    isFile:()=>regular,isDirectory:()=>false,
  });
  t.mock.method(fs,'realpathSync',name=>{assert.ok(name===folder||name===root);return name;});
  t.mock.method(fs,'fstatSync',(fd,opts)=>{assert.equal(opens.has(fd),true);assert.equal(opts?.bigint,true);return directory;});
  t.mock.method(fs,'lstatSync',(name,opts={})=>{
    if(name===root||name===folder)return opts.bigint?directory:{isDirectory:()=>true,isFile:()=>false};
    const anchored=[...opens].find(fd=>name==='/proc/self/fd/'+fd+'/.'||name==='/proc/self/fd/'+fd+'/'+id);
    assert.ok(anchored!==undefined,'only the exact inert artifact can be accessed, through the pinned folder');
    if(name.endsWith('/.'))return directory;
    if(item)return item;
    if(opts.throwIfNoEntry===false)return undefined;
    throw missing();
  });
  t.mock.method(fs,'openSync',(name,flags)=>{
    assert.ok(name===folder||name===root);assert.notEqual(typeof flags,'string');
    const fd=nextFd++;opens.add(fd);return fd;
  });
  t.mock.method(fs,'closeSync',fd=>assert.equal(opens.delete(fd),true));
  t.mock.method(fs,'fsyncSync',fd=>{assert.equal(opens.has(fd),true);step('namespace sync');});
  const remove=name=>{assert.ok([...opens].some(fd=>name==='/proc/self/fd/'+fd+'/'+id)||name===file);step('unlink');if(!item)throw missing();item=undefined;};
  t.mock.method(fs,'unlinkSync',remove);
  t.mock.method(fs.promises,'unlink',async name=>remove(name));
  t.mock.method(fs.promises,'readdir',async name=>{
    assert.equal(name,folder);return item?[{name:id,isFile:item.isFile}]:[];
  });
  const index=(store=f.store)=>store.db.prepare('SELECT * FROM artifacts WHERE id=?').get(id);
  const pending=(store=f.store)=>store.db.prepare('SELECT count(*) n FROM workspace_artifact_retirements WHERE artifact_id=?').get(id).n;
  const register=(sealed=0)=>f.store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,
    created_at,retention_until,origin_claim_id,origin_epoch) VALUES(?,?,?,'upload',?,1,?,?,?,?,?,?)`)
    .run(id,'fixture-finisher-b',f.b.claim_id,file,sealed?'a'.repeat(64):null,sealed,STAMP,STAMP,f.b.claim_id,f.b.epoch);
  const sweep=(store=f.store)=>{
    const ws=Object.create(Workspace.prototype);
    Object.assign(ws,{store,activeChecks:new Set(),sweepMaterializedOrphans:async()=>0,
      freeBytes:async()=>Number.MAX_SAFE_INTEGER,sweepUnfinishedRemovals:async()=>{},sweepSetAside:async()=>0,sweepOrphanCaches:async()=>0,
      sweepSharedCaches:async()=>0,sweepMirrors:async()=>0,packMirrors:async()=>0,sweepPreparedTombstones:()=>0});
    return ws.sweepExpired(()=>{});
  };
  return {f,index,pending,sweep,register,identity,observed,cut:name=>{failing=name;},
    item:()=>item,put:value=>{item=value;},openCount:()=>opens.size};
}

test('SealGcPowerCut: a staging hold survives expiry until the claim is terminal',async t=>{
  const s=retirementFixture(t);
  s.register();s.put(s.identity());
  assert.equal((await s.sweep()).artifacts_removed,0);
  assert.ok(s.index());assert.ok(s.item());assert.deepEqual(s.observed,[]);
  assert.equal(s.f.finish().terminal,true);
  assert.equal((await s.sweep()).artifacts_removed,1);
  assert.equal(s.index(),undefined);assert.equal(s.pending(),0);assert.equal(s.item(),undefined);
});

for(const cut of ['unlink','namespace sync'])
  test('SealGcPowerCut: a committed retirement resumes after '+cut+' fails',async t=>{
    const s=retirementFixture(t);
    s.register(1);s.put(s.identity());
    assert.equal(s.f.finish().terminal,true);
    s.cut(cut);
    const interrupted=await s.sweep();
    assert.equal(interrupted.artifacts_removed,0);assert.equal(interrupted.errors,1);
    assert.equal(s.index(),undefined,'no authoritative artifact reference survives committed retirement');
    assert.equal(s.pending(),1);assert.equal(!!s.item(),cut==='unlink');
    const fresh=s.f.reopen();
    s.cut(undefined);
    assert.equal((await s.sweep(fresh)).artifacts_removed,1);
    assert.equal(s.index(fresh),undefined);assert.equal(s.pending(fresh),0);assert.equal(s.item(),undefined);
    assert.equal((await s.sweep(fresh)).artifacts_removed,0);
    assert.equal(s.openCount(),0);
  });

test('SealGcPowerCut: pending retirement does not unlink a different generation at the same name',async t=>{
  const s=retirementFixture(t);
  s.register(1);s.put(s.identity(1));
  assert.equal(s.f.finish().terminal,true);
  s.cut('unlink');await s.sweep();
  assert.equal(s.index(),undefined);assert.equal(s.pending(),1);
  const newer=s.identity(2);s.put(newer);s.cut(undefined);s.observed.length=0;
  assert.equal((await s.sweep()).artifacts_removed,0);
  assert.equal(s.pending(),1);assert.equal(s.item(),newer);assert.deepEqual(s.observed,[]);
});

test('SealGcPowerCut: an older retirement cannot discard a newer indexed sealed generation',async t=>{
  const s=retirementFixture(t), id='art_fixture_retirement', file=join(folder,id);
  const newer=s.identity(2);
  s.put(newer);s.register(1);
  const oldIdentity=[10n,1n,1n,1000n,2000n].join(':');
  s.f.store.db.prepare('INSERT INTO workspace_artifact_retirements(artifact_id,path,file_identity) VALUES(?,?,?)')
    .run(id,file,oldIdentity);
  s.f.store.cancel('fixture-finisher-b');
  // Historical overlap from before uploads and retirement shared an admission fence.
  const fresh=s.f.reopen();
  const sweep=await s.sweep(fresh);
  assert.equal(sweep.artifacts_removed,0);
  assert.equal(sweep.errors,0);
  assert.equal(s.index(fresh)?.sealed,1,'the older retirement cannot erase a newer authoritative index');
  assert.equal(s.item(),newer);assert.equal(s.pending(fresh),1);
  assert.deepEqual(s.observed,[],'no directory sync or deletion is attributable to the newer generation');
});

test('SealGcPowerCut: absent or non-regular identities authorize no unlink',async t=>{
  const s=retirementFixture(t);
  s.register(1);assert.equal(s.f.finish().terminal,true);
  for(const candidate of [undefined,s.identity(1,false)]) {
    s.put(candidate);
    assert.equal((await s.sweep()).artifacts_removed,0);
    assert.ok(s.index());assert.equal(s.pending(),0);assert.deepEqual(s.observed,[]);
  }
});

const MiB=1024*1024;
function seedStages(store,request,claim,count,size) {
  const insert=store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sealed,created_at,
    origin_claim_id,origin_epoch) VALUES(?,?,?,'upload',?,?,0,?,?,?)`);
  store.transaction(()=>{
    for(let i=0;i<count;i++) {
      const id='art_budget_'+request+'_'+i;
      insert.run(id,request,claim.claim_id,join(folder,id),size,STAMP,claim.claim_id,claim.epoch);
    }
  });
}
const quota=(scope)=>error=>error.message.includes('upload_stage_limit')&&error.message.includes(scope);

for(const [dimension,count,size] of [['count',64,0],['bytes',8,8*MiB]])
  test('SealGcPowerCut: per-job staging '+dimension+' refuses without creating an upload',t=>{
    const f=uploadStorage(t);
    seedStages(f.store,'fixture-finisher-b',f.b,count,size);
    assert.throws(()=>f.upload(0,'x',false),quota('job'));
    assert.equal(f.row(),undefined);assert.deepEqual(f.events,[]);
  });

for(const [dimension,count,size] of [['count',256,0],['bytes',32,8*MiB]])
  test('SealGcPowerCut: owner staging '+dimension+' spans jobs but not other principals',t=>{
    const f=uploadStorage(t);
    seedStages(f.store,'fixture-verifier-a',f.a,count,size);
    assert.throws(()=>f.upload(0,'x',false),quota('owner'));
    assert.equal(f.row(),undefined);assert.deepEqual(f.events,[]);
    const request='fixture-other-owner-job',subject='fixture-other-upload-principal';
    const data={schema_version:1,request_id:request,brief:'Independent staging fixture',execution_scope:'implementation',
      expected_output:'fixture only',inputs:[{github_repo:'fixture/patches',base_sha:BASE}]};
    f.store.submit(data,{mode:'none'},null,subject,false,null,'normal',null,data,null,'dot','host');
    const claim=f.store.claim(request,'fixture',subject,10,null,'dot','fixture-'+request,60000);
    const receipt=f.upload(0,'x',false,undefined,{request,claimId:claim.claim_id,subject});
    assert.equal(receipt.offset,1);
  });

test('SealGcPowerCut: a full staging budget still allows exact replay and no-growth seal',t=>{
  const f=uploadStorage(t);
  f.upload(0,'body',false);
  seedStages(f.store,'fixture-finisher-b',f.b,7,8*MiB);
  const id='art_budget_last';
  f.store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sealed,created_at,origin_claim_id,origin_epoch)
    VALUES(?,?,?,'upload',?,?,0,?,?,?)`)
    .run(id,'fixture-finisher-b',f.b.claim_id,join(folder,id),8*MiB-4,STAMP,f.b.claim_id,f.b.epoch);
  assert.throws(()=>f.upload(4,'x',false),quota('job'));
  assert.equal(f.row().size,4);assert.deepEqual(f.events,['append bytes']);
  const fresh=f.reopen(), resumed=Object.create(f.workspace);
  resumed.store=fresh;
  assert.equal(fresh.db.prepare("SELECT count(*) n FROM workspace_upload_stage_owners WHERE principal=?").get(SUBJECT).n,1,
    'committed staging owner survives a fresh Store instance');
  const target={workspace:resumed};
  assert.equal(f.upload(0,'body',false,undefined,target).offset,4);
  assert.equal(f.upload(0,'body',true,undefined,target).sealed,true);
  const owned=fresh.db.prepare(`SELECT count(*) n FROM workspace_upload_stage_owners WHERE principal=?`).get(SUBJECT);
  assert.equal(owned.n,0);
});

test('SealGcPowerCut: a rejected fresh upload leaves no uncharged file',t=>{
  const f=uploadStorage(t);
  assert.throws(()=>f.upload(0,'fresh',true,textHash('different')),/artifact digest mismatch/);
  assert.equal(f.row(),undefined);assert.equal(f.body(),undefined);
  assert.equal(f.removed.length,1);assert.equal(f.openCount(),0);
});

test('SealGcPowerCut: native enclosing rollback forgets only its own fresh allocation',t=>{
  const f=uploadStorage(t);
  assert.throws(()=>f.store.transaction(()=>{
    assert.equal(f.upload(0,'fresh',false,undefined,{inner:true}).offset,5);
    assert.equal(f.body(),'fresh');
    throw new Error('synthetic enclosing abort');
  }),/synthetic enclosing abort/);
  assert.equal(f.row(),undefined);assert.equal(f.body(),undefined);
  assert.equal(f.removed.length,1);assert.equal(f.openCount(),0);
});

test('SealGcPowerCut: a prior stage and a conflicting file generation are not erased',t=>{
  const f=uploadStorage(t);
  assert.throws(()=>f.store.transaction(()=>{
    f.upload(0,'kept',false,undefined,{inner:true});
    f.replaceIdentity();
    throw new Error('synthetic changed identity');
  }),/synthetic changed identity/);
  assert.equal(f.row(),undefined);assert.equal(f.body(),'kept');
  assert.deepEqual(f.removed,[]);assert.equal(f.openCount(),0);
  assert.throws(()=>f.upload(0,'kept',false),/upload generation is unavailable/);
  assert.equal(f.row(),undefined);assert.equal(f.body(),'kept');
  assert.deepEqual(f.removed,[]);
});

test('SealGcPowerCut: a pending retirement refuses matching fresh upload before filesystem access after restart',t=>{
  const f=uploadStorage(t);
  // Leave exact matching fictional bytes behind at this upload's deterministic
  // name, but no authoritative row after a replaced-generation rollback.
  assert.throws(()=>f.store.transaction(()=>{
    f.upload(0,'known',false,undefined,{inner:true});
    f.replaceIdentity();
    throw new Error('synthetic retired upload');
  }),/synthetic retired upload/);
  const file=f.path(),id=file.slice(folder.length+1);
  assert.equal(f.row(),undefined);
  f.store.db.prepare('INSERT INTO workspace_artifact_retirements(artifact_id,path,file_identity) VALUES(?,?,?)')
    .run(id,file,'fictional-fenced-retired-generation');
  const fresh=f.reopen(),resumed=Object.create(f.workspace);
  resumed.store=fresh;
  const before=[...f.events];
  const fileExists=t.mock.method(fs,'existsSync',()=>assert.fail('a retired name must be refused before filesystem access'));
  try {
    assert.throws(()=>f.upload(0,'known',true,undefined,{workspace:resumed}),/upload_generation_retiring/);
  } finally {fileExists.mock.restore();}
  assert.equal(fresh.db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(id),undefined);
  assert.equal(fresh.db.prepare('SELECT count(*) n FROM workspace_upload_stage_owners').get().n,0);
  assert.equal(fresh.db.prepare('SELECT count(*) n FROM workspace_artifact_retirements WHERE artifact_id=?').get(id).n,1);
  assert.equal(f.body(),'known');assert.deepEqual(f.events,before);
  assert.deepEqual(f.removed,[]);assert.equal(f.openCount(),0);
});

function pendingStageCharge(store) {
  if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_upload_retirement_charges'").get())
    return null;
  const row=store.db.prepare(`SELECT request_id,principal,byte_charge
    FROM workspace_upload_retirement_charges WHERE artifact_id='art_fixture_retirement'`).get();
  return row?{...row}:null;
}

test('SealGcPowerCut: uncertain retirement retains staged bytes against the right owner until a confirmed unlink',async t=>{
  const s=retirementFixture(t);
  s.register();s.put({...s.identity(),size:65536n});
  assert.equal(s.f.finish().terminal,true);
  s.cut('unlink');
  assert.equal((await s.sweep()).artifacts_removed,0);
  assert.equal(s.index(),undefined);
  const expected={request_id:'fixture-finisher-b',principal:SUBJECT,byte_charge:65536};
  assert.deepEqual(pendingStageCharge(s.f.store),expected);
  seedStages(s.f.store,'fixture-finisher-b',s.f.b,31,8*MiB);
  const id='art_budget_retirement_tail';
  s.f.store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sealed,created_at,origin_claim_id,origin_epoch)
    VALUES(?,?,?,'upload',?,?,0,?,?,?)`)
    .run(id,'fixture-finisher-b',s.f.b.claim_id,join(folder,id),8*MiB-65536,STAMP,s.f.b.claim_id,s.f.b.epoch);
  const fresh=s.f.reopen(), ws=Object.create(s.f.workspace);
  ws.store=fresh;
  assert.deepEqual(pendingStageCharge(fresh),expected);
  t.mock.method(fs,'existsSync',()=>assert.fail('retained quota must refuse before touching a new pathname'));
  assert.throws(()=>ws.chunk('fixture-verifier-a',s.f.a.claim_id,SUBJECT,'art_quota_probe',0,'eA=='),quota('owner'));
  s.cut(undefined);
  s.put({...s.identity(2),size:65536n});
  assert.equal((await s.sweep(fresh)).artifacts_removed,0);assert.deepEqual(pendingStageCharge(fresh),expected);
  s.put({...s.identity(),size:65536n});
  assert.equal((await s.sweep(fresh)).artifacts_removed,1);assert.equal(pendingStageCharge(fresh),null);
});

test('SealGcPowerCut: unknown staging ownership remains request-only, and sealed retirement has no stage charge',async t=>{
  for(const sealed of [0,1]) await t.test(sealed?'sealed effect':'unattributed staging',async sub=>{
    const s=retirementFixture(sub);
    s.register(sealed);s.put(s.identity());
    if(!sealed) s.f.store.db.prepare(`UPDATE artifacts SET claim_id='old-test-claim',origin_claim_id='old-test-claim'
      WHERE id='art_fixture_retirement'`).run();
    assert.equal(s.f.finish().terminal,true);
    s.cut('unlink');await s.sweep();
    assert.equal(s.pending(),1);
    assert.deepEqual(pendingStageCharge(s.f.store),sealed?null:
      {request_id:'fixture-finisher-b',principal:null,byte_charge:1});
  });
});

function orphanRetirementCharge(store,id='art_fixture_retirement') {
  if(!store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_orphan_retirement_charges'").get())
    return undefined;
  return store.db.prepare('SELECT byte_charge FROM workspace_orphan_retirement_charges WHERE artifact_id=?').get(id)?.byte_charge;
}

for(const cut of ['unlink','namespace sync'])
  test('SealGcPowerCut: an aged orphan reserves its own generation across '+cut+' failure',async t=>{
    const s=retirementFixture(t);
    const former={...s.identity(),size:65536n};
    s.put(former);s.cut(cut);
    const interrupted=await s.sweep();
    assert.equal(interrupted.artifacts_removed,0);
    assert.equal(s.pending(),1,'orphan retirement must commit before attempting deletion');
    assert.equal(orphanRetirementCharge(s.f.store),65536);
    assert.equal(pendingStageCharge(s.f.store),null,'opaque path must not invent a job or owner charge');
    const fresh=s.f.reopen();
    assert.equal(orphanRetirementCharge(fresh),65536);
    s.cut(undefined);s.observed.length=0;
    const newer={...s.identity(2),size:65536n};s.put(newer);
    assert.equal((await s.sweep(fresh)).artifacts_removed,0);
    assert.equal(orphanRetirementCharge(fresh),65536);
    assert.equal(s.item(),newer);assert.deepEqual(s.observed,[]);
    s.put(former);
    assert.equal((await s.sweep(fresh)).artifacts_removed,1);
    assert.equal(orphanRetirementCharge(fresh),undefined);assert.equal(s.pending(fresh),0);
    assert.equal(s.item(),undefined);assert.equal(s.openCount(),0);
  });

function fillOrphanRetirementPool(f,count,size) {
  const db=f.store.db;
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workspace_orphan_retirement_charges'").get()) return;
  const indexed=db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sealed,created_at,origin_claim_id,origin_epoch)
    VALUES(?,?,?,'upload',?,?,1,?,?,?)`);
  const retiring=db.prepare('INSERT INTO workspace_artifact_retirements(artifact_id,path,file_identity) VALUES(?,?,?)');
  const charged=db.prepare('INSERT INTO workspace_orphan_retirement_charges(artifact_id,path,file_identity,byte_charge) VALUES(?,?,?,?)');
  f.store.transaction(()=>{
    for(let i=0;i<count;i++) {
      const id='art_pending_orphan_'+i,file=join(folder,id),generation='synthetic-fenced-old-generation-'+i;
      // A newer indexed file at the same name keeps the old reservation in
      // the uncertain state; recovery must not inspect or unlink that name.
      indexed.run(id,'fixture-verifier-a',f.a.claim_id,file,1,STAMP,f.a.claim_id,f.a.epoch);
      retiring.run(id,file,generation);charged.run(id,file,generation,size);
    }
  });
}

for(const [dimension,count,size] of [['count',64,0],['bytes',1,256*MiB]])
  test('SealGcPowerCut: full orphan retirement '+dimension+' pool leaves newly found bytes untouched',async t=>{
    const s=retirementFixture(t);
    fillOrphanRetirementPool(s.f,count,size);
    const orphan=s.identity();s.put(orphan);
    assert.equal((await s.sweep()).artifacts_removed,0);
    assert.equal(s.item(),orphan);assert.equal(s.pending(),0);
    assert.equal(orphanRetirementCharge(s.f.store),undefined);assert.deepEqual(s.observed,[]);
  });

const workspaceDigest='a'.repeat(64);
function workspaceSummaryFixture({exit=0,phase='check',hash=workspaceDigest,stop=true,tests=1}={}) {
  const check={check_id:'changed-test',status:'completed',phase,exit_code:exit,stop_verified:stop,
    output_artifact_id:'art_fixture_output',diff_sha256:workspaceDigest,
    evidence:{input_phase:phase,input_diff_sha256:hash,host_budget:{dependencies:{lock_sha256:'b'.repeat(64)}}},
    output_preview:`# tests ${tests}\n# pass ${exit?0:tests}\n# fail ${exit?tests:0}\n# skipped 0\n`};
  return {status:'finished',assignment:{execution_scope:'implementation'},report:{outcome:'completed',result:'Exact implementation text.',
    workspace_evidence:{checks:[check],diff_sha256:workspaceDigest,patch_artifact:{kind:'patch',sha256:workspaceDigest}},
    delegated_result:{verification:{state:'not_run',reason:'owner_plan_not_recorded'}}}};
}
test('exact stopped workspace observations distinguish a red and green test and name prepared inputs without claiming verification',()=>{
  for(const exit of [0,1]) {
    const job=workspaceSummaryFixture({exit}), line=buildTestSummary(job);
    assert.match(line,exit?/0 passed, 1 failed, 0 skipped \(1 test; exit 1\)/:/1 passed, 0 failed, 0 skipped \(1 test; exit 0\)/);
    assert.match(line,/not independent verification/);
    assert.match(line,/dependencies prepared from the base lockfile; output: art_fixture_output/);
    assert.doesNotMatch(line,/\n/);
    const text=formatGetSummary({...job,test_summary:line},{id:'fixture',cli:'dalan'});
    assert.ok(text.includes(job.report.result));
    assert.deepEqual(text.split('\n').filter(line=>line.startsWith('Tests:')), [line]);
  }
});
test('wrong diff, setup and unproved stop do not become test results; zero tests is not a pass',()=>{
  for(const job of [workspaceSummaryFixture({phase:'install'}),workspaceSummaryFixture({hash:'c'.repeat(64)}),workspaceSummaryFixture({stop:null})])
    assert.match(buildTestSummary(job),/^Tests: Dalan has no test result for this change \([a-z_]+\)\. /);
  assert.equal(buildTestSummary(workspaceSummaryFixture({stop:false})), 'Tests: outcome unconfirmed (host_stop_unverified).');
  assert.match(buildTestSummary(workspaceSummaryFixture({tests:0})),/selected no tests \(no_tests_ran\)/);
});
test('pending verification gives no new summary, even if the display has a usable workspace observation',()=>{
  const job=workspaceSummaryFixture();
  job.report.receipt_id='report_exact';
  job.report.delegated_result.obligations=[{kind:'verification',operation_id:'report_exact:verification',state:'open'}];
  assert.equal(buildTestSummary(job),null);
});

test('FinishCanonicalReplayMatrix: two lost acknowledgments preserve one receipt and the exact first headings',t=>{
  const f=fixture(t),id='fixture-finisher-b',a='art_fixture_heading_a',b='art_fixture_heading_b',other='art_fixture_heading_other';
  f.upload(a,'same fictional bytes');f.upload(b,'other fictional bytes');f.upload(other,'same fictional bytes');
  const result='# Observation\nA fictional result.',summary='# First display';
  const lost=fn=>assert.throws(()=>{fn();throw new Error('fixture discarded reply');},/fixture discarded reply/);
  lost(()=>f.finish({artifactIds:[a,b],result,summary}));
  const original=f.store.get(id).report;
  lost(()=>f.finish({artifactIds:[b,a],result,summary:'# Regenerated display'}));
  const fresh=f.reopen(),replay=f.finish({target:fresh,artifactIds:[a,b,a],result,summary:'# Third display'});
  assert.equal(replay.duplicate,true); assert.equal(replay.receipt_id,original.receipt_id);
  for(const options of [{artifactIds:[b,a],result:'# Different heading\nA fictional result.'},{artifactIds:[other,b],result}])
    assert.throws(()=>f.finish({target:fresh,...options}),alreadyAccepted(original.receipt_id));
  assert.equal(fresh.get(id).report.summary,summary);
  assert.equal(fresh.get(id).report.result,result);
  assert.equal(fresh.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(id).n,1);
  assert.equal(f.captured.length,1);
});

test('IntakeGateOrder: changed attachment seal, kind or scope CannotBeAccepted',async t=>{
  for(const edit of ['seal before capture','kind during capture','scope during capture'])await t.test(edit,sub=>{
    const f=fixture(sub),declared='art_fixture_kind_gate',which='fixture-finisher-b';
    const bytes=f.upload(declared,'fictional attachment'),real=f.workspace.snapshotInTransaction;
    f.store.assertSealedArtifacts(which,f.b.claim_id,[declared]); // requester worker's earlier advisory check
    if(edit.startsWith('seal')) {
      const restore=interleave(f,()=>f.store.db.prepare('UPDATE artifacts SET sealed=0 WHERE id=?').run(declared));
      try {assert.throws(()=>ordinaryFinish(f,{artifactIds:[declared]}),/invalid sealed artifact/);}
      finally {restore();}
    }else{
      f.workspace.snapshotInTransaction=(...args)=>{
        const captured=real(...args);
        if(edit.startsWith('kind'))f.store.db.prepare("UPDATE artifacts SET kind='patch' WHERE id=?").run(declared);
        else f.store.db.prepare("UPDATE artifacts SET request_id='fixture-verifier-a' WHERE id=?").run(declared);
        return captured;
      };
      assert.throws(()=>ordinaryFinish(f,{artifactIds:[declared]}),/finish_attachment_unavailable/);
      const row=f.store.db.prepare('SELECT kind,request_id FROM artifacts WHERE id=?').get(declared);
      assert.deepEqual({...row},{kind:'upload',request_id:which});
    }
    noReport(f);
    assert.equal(bytes.opened(),0);
  });
});

test('a nominal owner plan without its exact E5 receipt is not established, not verified',()=>{
  const plan={id:'fixture-plan',version:1};
  const receipt={request_id:'fixture-job',report_id:'report_exact',plan_id:plan.id,plan_version:plan.version,
    candidate_tree_digest:'4'.repeat(64),check_id:'changed-test',run_id:'run-exact',exit_code:0,state:'passed',
    output_artifact_id:'art_fixture_run_output'};
  const jobWith=receipts=>({status:'finished',request_id:'fixture-job',assignment:{execution_scope:'implementation'},
    report:{receipt_id:'report_exact',outcome:'completed',delegated_result:{
      verification:{state:'passed',reason:null,plan,checks:[{check_id:'changed-test',state:'passed',check_run_id:'run-exact',
        selector:{check_id:'changed-test',plan},result:{exit_code:0},candidate:{tree_digest:'4'.repeat(64)},
        runner_reported_test_count:{tests:1,pass:1,fail:0,skipped:0}}]},
      receipts:{e5_check_runs:receipts}}}});
  assert.match(buildTestSummary(jobWith([receipt])),/^Tests: owner verification passed; changed-test reported 1 passed.*art_fixture_run_output/);
  for(const receipts of [[],[{...receipt,run_id:'run-elsewhere'}],[{...receipt,plan_version:2}],
      [{...receipt,report_id:'report_other'}],[{...receipt,candidate_tree_digest:'5'.repeat(64)}],
      [{...receipt,state:'failed',exit_code:1}],[receipt,{...receipt,state:'failed',exit_code:1}]])
    assert.equal(buildTestSummary(jobWith(receipts)),'Tests: owner verification not established (check_receipt_absent).');
});

test('SealGcPowerCut: nonfinal full-suffix recovery syncs the exact held file before extending the committed prefix',t=>{
  const f=uploadStorage(t);
  assert.equal(f.upload(0,'part',false).offset,4);
  f.cut('append bytes');
  assert.throws(()=>f.upload(4,'-tail',false),/synthetic upload cut: append bytes/);
  assert.equal(f.row().size,4);
  assert.equal(f.body(),'part-tail');
  assert.equal(f.openCount(),0);
  const fresh=f.reopen(), resumed=Object.create(f.workspace);
  resumed.store=fresh;
  f.requireDescriptor();
  f.cut('sealed bytes');
  assert.throws(()=>f.upload(4,'-tail',false,undefined,{workspace:resumed}),/synthetic upload cut: sealed bytes/);
  const state=()=>fresh.db.prepare('SELECT size,sealed,prefix_sha256 FROM artifacts JOIN workspace_upload_stage_files ON artifact_id=id WHERE client_artifact_id=?').get('art_fixture_durable_upload');
  assert.deepEqual({...state()},{size:4,sealed:0,prefix_sha256:textHash('part')});
  assert.equal(f.openCount(),0);
  f.cut(null);
  assert.equal(f.upload(4,'-tail',false,undefined,{workspace:resumed}).offset,9);
  assert.deepEqual({...state()},{size:9,sealed:0,prefix_sha256:textHash('part-tail')});
  assert.equal(f.openCount(),0);
});

test('same-process interruption after dispatch retains exact run evidence before pruning',async t=>{
  const f=verificationFixture(t,'same-process-interruption');
  let calls=0,stamps=0,runId;
  await assert.rejects(scheduleCommittedVerification(f.store,{...f.options,now:()=>{
    if(++stamps===3) throw Error('fixture post-dispatch settlement failure');return STAMP;
  },runCheck:async spec=>{calls++;runId=spec.run_id;return f.exited;}}),/fixture post-dispatch settlement failure/);
  assert.equal(calls,1);
  assert.equal(f.attemptRuns(),1);
  const {attempt_id}=f.store.db.prepare('SELECT attempt_id FROM delegated_verification_attempts').get();
  f.store.db.prepare('INSERT INTO delegated_verification_attempt_runs VALUES(?,?,?,?)')
    .run(attempt_id,'fixture-malformed','/fixture/private/path',STAMP);
  const workspace=Object.assign(Object.create(Workspace.prototype),{store:f.store});
  workspace.finishVerificationNotRun(f.requestId,f.reportId,'verification_interrupted');
  assert.equal(f.obligation().state,'failed','leave the existing terminal disposition unchanged');
  assert.deepEqual(JSON.parse(f.obligation().receipt),{
    state:'not_run',reason:'verification_interrupted',dispatch_state:'dispatch_unconfirmed',run_ids:[runId],
  });
  assert.equal(f.attempts(),0);
  assert.equal(f.attemptRuns(),0);
  assert.equal(await scheduleCommittedVerification(f.store,{...f.options,runCheck:async()=>{calls++;return f.exited;}}),null);
  assert.equal(calls,1);
});

test('same-process interruption without a tracked attempt keeps its legacy receipt',t=>{
  const f=verificationFixture(t,'same-process-legacy');
  const workspace=Object.assign(Object.create(Workspace.prototype),{store:f.store});
  workspace.finishVerificationNotRun(f.requestId,f.reportId,'verification_interrupted');
  assert.equal(f.obligation().state,'failed');
  assert.deepEqual(JSON.parse(f.obligation().receipt),{state:'not_run',reason:'verification_interrupted'});
});

test('recorded failed check survives interrupted verification settlement and an unproved rerun stop',async t=>{
  const frozen={plan:{id:'fixture-plan',version:1,checks:['unit','slow']},acceptance:[]};
  const stopped={state:'not_run',reason:'interrupted_by_update',host_stop:'verified'};
  for(const approach of ['timeout','unproved']){
    const f=verificationFixture(t,'failure-'+approach), options={...f.options,readRequirements:()=>frozen};
    const first=await scheduleCommittedVerification(f.store,{...options,runCheck:async ({check_id})=>check_id==='unit'?{...f.exited,exit_code:1}:stopped});
    assert.deepEqual(first,{interrupted:true});
    assert.equal(JSON.parse(f.obligation().receipt).receipts[0].state,'failed');
    if(approach==='timeout'){
      const {settleVerificationWithoutRun}=await import('../src/delegated-results-store.mjs');
      f.store.transaction(()=>settleVerificationWithoutRun(f.store.db,f.requestId,f.reportId,'verification_timed_out',STAMP,'unresolved'));
    }else{
      await scheduleCommittedVerification(f.store,{...options,runCheck:async ({check_id})=>{
        assert.equal(check_id,'slow'); return {...stopped,host_stop:'unverified'};
      }});
    }
    const receipt=JSON.parse(f.obligation().receipt);
    assert.equal(receipt.state,'failed',approach);
    assert.equal(f.obligation().state,'failed',approach);
    assert.ok(receipt.receipts.some(x=>x.check_id==='unit'&&x.state==='failed'),approach);
    if(approach==='unproved')assert.equal(receipt.host_stop,'unverified');
  }
});
