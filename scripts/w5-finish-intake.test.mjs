import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { constants as sqlite } from 'node:sqlite';

// Model file data and directory entries separately. No disk or host process is started.
const root='/fixture-w5-artifacts';
process.env.DALAN_WORKSPACE_ROOT=root;
const { Workspace }=await import('../src/workspace.mjs');
const folder=join(root,'artifacts'), id='art_00000000';
const file=join(folder,id), bytes=Buffer.from('a sealed candidate\n');

function storage(t,cut=null) {
  const stages=[], fds=new Map();
  let dataWritten=false, fileSynced=false, folderSynced=false, rootSynced=false, row=false;
  const step=(name)=>{stages.push(name);if(name===cut) throw new Error('synthetic power cut: '+name);};
  t.mock.method(fs,'openSync',(name,flags)=>{
    const fd=name===file?101:name===folder?102:name===root?103:0;
    assert.notEqual(fd,0,'all storage stays in the synthetic model');
    assert.equal(fd===101?flags==='wx':flags!=='wx',true);
    fds.set(fd,name);return fd;
  });
  t.mock.method(fs,'writeFileSync',(fd,value)=>{
    assert.equal(fds.get(fd),file); assert.deepEqual(value,bytes); step('write');dataWritten=true;
  });
  t.mock.method(fs,'fsyncSync',fd=>{
    if(fd===101) {assert.equal(dataWritten,true);step('file sync');fileSynced=true;}
    else if(fd===102) {assert.equal(fileSynced,true);step('artifact dir sync');folderSynced=true;}
    else if(fd===103) {assert.equal(folderSynced,true);step('workspace dir sync');rootSynced=true;}
    else assert.fail('unknown sync');
  });
  t.mock.method(fs,'closeSync',fd=>{assert.equal(fds.delete(fd),true);});
  t.mock.method(fs,'rmSync',name=>{assert.equal(name,file);dataWritten=false;});
  const workspace=Object.create(Workspace.prototype);
  workspace.retention=()=>null;
  workspace.store={
    db:{isTransaction:true,prepare(sql){
      if(sql.startsWith('SELECT subject')) return {get:()=>({subject:'fixture',worker:'dot'})};
      assert.match(sql,/^INSERT INTO artifacts/);
      return {run:()=>{step('row commit');row=true;}};
    }},
    assertClaim(){},
    get:()=>({status:'claimed'})
  };
  return {save:()=>{
    const rollbacks=[];
    try{return workspace.saveArtifactInTransaction('fixture','claim','patch',bytes,id,
      callback=>rollbacks.push(callback));}
    catch(error){for(const fn of rollbacks)fn();throw error;}
  }, view:()=>({row, restartHasBytes:dataWritten&&fileSynced&&folderSynced&&rootSynced, stages, openDescriptors:fds.size})};
}

test('SealGcPowerCut: a sealed snapshot row follows the file and directory barriers',t=>{
  const f=storage(t);
  assert.equal(f.save().artifact_id,id);
  assert.deepEqual(f.view(),{row:true,restartHasBytes:true,
    stages:['write','file sync','artifact dir sync','workspace dir sync','row commit'],openDescriptors:0});
});

for(const cut of ['write','file sync','artifact dir sync','workspace dir sync','row commit'])
  test('SealGcPowerCut: no sealed snapshot on '+cut+' failure',t=>{
    const f=storage(t,cut);
    assert.throws(()=>f.save(),new RegExp('synthetic power cut: '+cut));
    assert.equal(f.view().row,false);
    assert.equal(f.view().openDescriptors,0);
  });

// All check facts are inserted as fictional DB observations. Nothing launches a
// subprocess, talks to a supervisor, reads real credentials, or opens a socket.
const { Store }=await import('../src/store.mjs');
const BASE='1'.repeat(40), DIFF='2'.repeat(64), SEAL='art_fixture_patch';
const SUBJECT='fixture-subject';
const STAMP='2026-01-01T00:00:00.000Z';
const NO_START=JSON.stringify({host:{verified:true,reason:'host_supervisor_not_started',receipt_protocol:1}});

function fixture(t) {
  const opts={now:()=>Date.parse(STAMP)};
  const store=new Store(':memory:',opts),session=store.db.createSession();
  t.after(()=>{session.close();store.db.close();});
  const submit=id=>{
    const data={schema_version:1,request_id:id,brief:'Inert finish fixture',execution_scope:'implementation',
      expected_output:'fixture only',inputs:[{github_repo:'fixture/patches',base_sha:BASE}]};
    store.submit(data,{mode:'none'},null,SUBJECT,false,null,'normal',null,data,null,'dot','host');
    return store.claim(id,'fixture',SUBJECT,10,null,'dot','fixture-'+id,60000);
  };
  const a=submit('fixture-verifier-a'),b=submit('fixture-finisher-b');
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
  workspace.snapshotInTransaction=(requestId,claimId,subject,worker,onRollback)=>{
    captured.push([requestId,claimId,subject,worker]);
    onRollback(()=>captured.pop());
    store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,
      origin_claim_id,origin_epoch) VALUES(?,?,?,'patch','/fixture/patch',1,?,1,?,?,?)`)
      .run(SEAL,requestId,claimId,DIFF,STAMP,claimId,b.epoch);
    return {base_sha:BASE,diff_sha256:DIFF,diff_bytes:1,patch_artifact:{artifact_id:SEAL,kind:'patch',size:1,sha256:DIFF}};
  };
  const finish=(options={})=>(options.target??store).finish('fixture-finisher-b',b.claim_id,options.outcome??'completed',
    options.summary??'An offline candidate',options.result??'Exact fictional result',options.subject??SUBJECT,null,'dot',null,
    rollback=>workspace.snapshotBusyFinishInTransaction('fixture-finisher-b',b.claim_id,SUBJECT,'dot',
      options.artifactIds??[],options.attempt??attempt,rollback),null,options.artifactIds??[]);
  const upload=(id,digest)=>store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,
    created_at,origin_claim_id,origin_epoch) VALUES(?,?,?,'upload',?,1,?,1,?,?,?)`)
    .run(id,'fixture-finisher-b',b.claim_id,'/fixture/'+id,digest,STAMP,b.claim_id,b.epoch);
  const reopen=()=>{
    // Transfer only committed changes into a fresh in-memory Store. Its startup
    // seeds fixed keys independently, so replace only those insert conflicts.
    const fresh=new Store(':memory:',opts);
    t.after(()=>fresh.db.close());
    const applied=fresh.db.applyChangeset(session.changeset(),{onConflict:kind=>kind===sqlite.SQLITE_CHANGESET_CONFLICT
      ?sqlite.SQLITE_CHANGESET_REPLACE:sqlite.SQLITE_CHANGESET_ABORT});
    assert.equal(applied,true,'the committed rows must restore without a foreign key or data conflict');
    return fresh;
  };
  return {store,a,b,add,finish,attempt,workspace,captured,upload,reopen};
}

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

test('BusyVerifierDoesNotLoseOtherFinish: unknown old same-request effects keep its existing lane',t=>{
  const f=fixture(t);
  const free=f.store.freeLanes(SUBJECT);
  f.add('older-b','fixture-finisher-b',f.b.claim_id,'interrupted',0);
  assert.throws(()=>f.finish(),{code:'busy_finish_intake_fenced'});
  assert.equal(f.store.get('fixture-finisher-b').report,null);
  assert.equal(f.captured.length,0);
  assert.equal(f.store.freeLanes(SUBJECT),free);
  f.store.db.prepare("UPDATE check_jobs SET stop_verified=1 WHERE id='older-b'").run();
  assert.equal(f.finish().terminal,true);
  assert.equal(f.store.freeLanes(SUBJECT),free+1);
});

test('IntakeGateOrder: stale or unknown receipts do not link a patch, and stale snapshots roll back',t=>{
  const f=fixture(t);
  const free=f.store.freeLanes(SUBJECT);
  for(const attempt of [{...f.attempt,check_run_id:'check-a'},{...f.attempt,diff_sha256:'3'.repeat(64)},
    {...f.attempt,base_sha:'4'.repeat(40)}]) {
    assert.throws(()=>f.finish({attempt}),{code:'busy_finish_intake_fenced'});
    assert.equal(f.store.db.prepare('SELECT count(*) n FROM artifacts').get().n,0);
  }
  assert.throws(()=>f.finish({artifactIds:['art_missing_input']}),/invalid sealed artifact/);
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

test('FinishCanonicalReplayMatrix: display-only replay after restored Store keeps one original patch and receipt',t=>{
  const f=fixture(t),a='art_fixture_declared_a',b='art_fixture_declared_b';
  f.upload(a,'a'.repeat(64));f.upload(b,'b'.repeat(64));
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
  f.upload(artifact,'a'.repeat(64));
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
