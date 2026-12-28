import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {migrateLegacyT3Readback,legacyT3Readback} from '../src/w2-effects.mjs';
import {EXPIRED_ARTIFACT_CONDITION,expiredArtifactParams} from '../src/artifact-expiry.mjs';
import {createT3Destination} from '../src/destinations/t3.mjs';
import {prepareOwnerReportArtifact,ownerReportArtifactBytes} from '../src/owner-report-artifact.mjs';

const body=ownerReportArtifactBytes(prepareOwnerReportArtifact({format:'dalan-owner-report',version:1,summary:'PRIVATE FIXTURE REPORT',result:'EXACT BYTES',progress:[]}));
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const ref={artifact_id:'art_fixture_archive',kind:'owner-report',size:body.length,sha256:sha(body)};
const item={id:'fixture_event',request_id:'fixture_request',kind:'t3'};
const make=options=>{
  let reads=0,claims=0,inspects=0;
  const sends=[];
  const row={request_id:item.request_id,status:'finished',target_worker:'dot',thread_id:'fixture_thread',environment_id:'fixture_env',delivery_mode:'t3',report:{
    receipt_id:'fixture_receipt',outcome:'completed',summary:'PRIVATE FIXTURE REPORT',workspace_evidence:{owner_report_artifact:{...ref,...options.ref}},
  }};
  const store={get:()=>row,paused:()=>false,deliveryAttemptIsCurrent:()=>true,
    w2WakeArtifactRead:()=>{reads++;return options.read?.(reads)??(options.read?null:body);},
    w2LegacyThreadEvidence:()=>options.legacy??null};
  const adapter=createT3Destination({store,env:{},quiet:()=>null,inspectThread:async()=>{
    inspects++; if(inspects===2&&options.changed) Object.assign(row,options.changed);return {state:'active'};
  },w2Wake:{claimThread:()=>{claims++;return {state:'sending',effectKey:'fixture_effect'};},settleThread:()=>({ok:true})},
  callT3:async(_args,prompt)=>sends.push(prompt)});
  return {run:()=>adapter.send(item,{started:{attempt_id:'fixture_attempt',attempts:options.legacy?1:0}}),counters:()=>({reads,claims,sends})};
};

test('bound T3 start reads required bytes again but transports only the original reference and digest',async()=>{
  const good=make({});
  assert.equal((await good.run()).state,'delivered');
  const used=good.counters();
  assert.equal(used.reads,2);
  assert.equal(used.claims,1);
  assert.equal(used.sends.length,1);
  assert.match(used.sends[0],new RegExp(ref.sha256));
  assert.match(used.sends[0],new RegExp(ref.artifact_id));
  assert.doesNotMatch(used.sends[0],/PRIVATE FIXTURE REPORT|EXACT BYTES/);
  for(const [label,options] of [
    ['missing',{read:()=>null}],
    ['corrupt at start',{read:n=>n===1?body:Buffer.alloc(body.length)}],
    ['oversized',{ref:{size:65537}}],
    ['revoked',{changed:{authority_revoked:true}}],
    ['cancelled',{changed:{status:'cancelled'}}],
    ['superseded',{changed:{revised_by:{request_id:'fixture_new'}}}],
  ]){
    const f=make(options);
    assert.notEqual((await f.run()).state,'delivered',label);
    assert.equal(f.counters().claims,0,label);
    assert.deepEqual(f.counters().sends,[],label);
    if(label==='oversized')assert.equal(f.counters().reads,0);
    if(['revoked','cancelled','superseded'].includes(label))assert.equal(f.counters().reads,1);
  }
});

test('legacy accepted or unknown T3 occurrence stays readback-only',async()=>{
  for(const [legacy,expected] of [['accepted','delivered'],['unknown','uncertain']]){
    const f=make({legacy});
    assert.equal((await f.run()).state,expected);
    assert.deepEqual(f.counters(),{reads:0,claims:0,sends:[]});
  }
});


test('one-time legacy projection keeps exact binding and leaves new effects to normal gates',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT);
      CREATE TABLE assignments(request_id TEXT,delivery_adapter TEXT,thread_id TEXT,environment_id TEXT,target_worker TEXT,parent_generation TEXT);
      CREATE TABLE reports(request_id TEXT,receipt_id TEXT);
      CREATE TABLE notifications(id TEXT,request_id TEXT,kind TEXT,attempts INTEGER,state TEXT);
      CREATE TABLE legacy_result_acks(request_id TEXT,event_id TEXT,report_receipt_id TEXT,thread_id TEXT,environment_id TEXT);
      CREATE TABLE w2_effects(request_id TEXT,event_id TEXT,action_kind TEXT);
      INSERT INTO assignments VALUES('fixture_request','t3','thread','env','dot','generation');
      INSERT INTO reports VALUES('fixture_request','receipt');
      INSERT INTO notifications VALUES
        ('known','fixture_request','t3',1,'delivered'),
        ('unknown','fixture_request','t3',1,'uncertain'),
        ('fresh','fixture_request','t3',0,'pending'),
        ('managed','fixture_request','t3',1,'sending');
      INSERT INTO legacy_result_acks VALUES('fixture_request','known','receipt','thread','env');
      INSERT INTO w2_effects VALUES('fixture_request','managed','continue');`);
    migrateLegacyT3Readback(db);
    const row={request_id:'fixture_request',thread_id:'thread',environment_id:'env',target_worker:'dot',
      parent_generation:'generation',report:{receipt_id:'receipt'}};
    assert.equal(legacyT3Readback(db,'known',row),'accepted');
    assert.equal(legacyT3Readback(db,'known',{...row,parent_generation:'different'}),'unknown');
    assert.equal(legacyT3Readback(db,'unknown',row),'unknown');
    assert.equal(legacyT3Readback(db,'fresh',row),null);
    assert.equal(legacyT3Readback(db,'managed',row),null);
    db.exec("UPDATE notifications SET attempts=1,state='sending' WHERE id='fresh'");
    migrateLegacyT3Readback(db);
    assert.equal(legacyT3Readback(db,'fresh',row),null);
    assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,1,'migration does not reserve another start');
  } finally { db.close(); }
});

test('the Store only proves the sealed bytes inside the original active attempt and owner horizon',async t=>{
  const fs=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const root=fs.mkdtempSync(join(tmpdir(),'w2-wake-seal-'));
  const previous=process.env.DALAN_WORKSPACE_ROOT;
  process.env.DALAN_WORKSPACE_ROOT=join(root,'workspace');
  let store;
  t.after(()=>{
    store?.db.close();
    if(previous===undefined)delete process.env.DALAN_WORKSPACE_ROOT;
    else process.env.DALAN_WORKSPACE_ROOT=previous;
    fs.rmSync(root,{recursive:true,force:true});
  });
  const {Store}=await import('../src/store.mjs');
  const {Workspace}=await import('../src/workspace.mjs');
  const {captureOwnerReportArtifact}=await import('../src/owner-report-artifact.mjs');
  const start=Date.now();
  let now=start;
  store=new Store(join(root,'bridge.db'),{now:()=>now});
  const requestId='fixture_exact_active_archive',owner='fixture-owner';
  const job={schema_version:1,request_id:requestId,inputs:[],brief:'offline readback',execution_scope:'read-only',expected_output:'fixture result'};
  store.submit(job,{mode:'t3',threadId:'fixture-thread-0001'},'fixture-env',owner);
  const claim=store.claim(requestId,'fixture-worker','fixture-subject',6);
  const workspace=new Workspace(store,false);
  const summary='verified summary',result='verified bytes';
  store.finish(requestId,claim.claim_id,'completed',summary,result,'fixture-subject',null,'dot',null,
    onRollback=>({owner_report_artifact:captureOwnerReportArtifact(store,workspace,{
      requestId,claimId:claim.claim_id,outcome:'completed',summary,result,onRollback
    })}));
  const notice=store.db.prepare("SELECT * FROM notifications WHERE request_id=? AND kind='t3'").get(requestId);
  const attempt=store.startAttempt(notice.id,null), row=store.get(requestId);
  const promised=row.report.workspace_evidence.owner_report_artifact;
  const reference={receiptId:row.report.receipt_id,artifactId:promised.artifact_id,size:promised.size,sha256:promised.sha256};
  const bytes=store.w2WakeArtifactRead(notice,attempt,row,reference);
  assert.equal(sha(bytes),promised.sha256);
  assert.deepEqual(store.readW2Report(requestId,owner,reference),bytes);
  assert.equal(store.w2WakeArtifactRead(notice,{attempt_id:'another'},row,reference),null);
  assert.equal(store.w2WakeArtifactRead(notice,attempt,{...row,thread_id:'another-thread'},reference),null);
  const cutoff=Date.parse(store.readW2Inbox(requestId,owner).artifact.expires_at);
  now=cutoff;
  assert.equal(store.w2WakeArtifactRead(notice,attempt,row,reference),null);
  assert.equal(store.readW2Report(requestId,owner,reference),null);
  assert.equal(store.get(requestId).report.retention.days,30);
  assert.ok(store.db.prepare('SELECT 1 FROM artifacts WHERE id=?').get(promised.artifact_id),'an expired read does not delete the sealed row');
  now=cutoff-1;
  store.deleteJob(requestId,owner);
  assert.equal(store.w2WakeArtifactRead(notice,attempt,row,reference),null);
  assert.throws(()=>store.readW2Report(requestId,owner,reference),/deleted/);
});

test('artifact sweep uses Store time and retains newly held or uncertain retirement records',async()=>{
  const source=readFileSync(new URL('../src/workspace.mjs',import.meta.url),'utf8');
  const start=source.indexOf('  async sweepExpired(log)'), end=source.indexOf('    const terminal=',start);
  assert(start>=0&&end>start);
  const sweep=Function('fs','artifacts','givesWay','observeArtifactCleanup','retireArtifactGeneration','pendingArtifactDeletion',
    'retireAgedArtifactStage','path','ARTIFACT_STAGING_HORIZON_MS','UPLOAD_STAGE_OWNER',
    'ORPHAN_RETIREMENT_RESERVE','isArtifactStagingName','Date','EXPIRED_ARTIFACT_CONDITION','expiredArtifactParams',
    source.slice(start,end).replace('  async sweepExpired(log)','async function sweepExpired(log)')+
    '\nreturn summary;} return sweepExpired;');
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE artifacts(id,path,request_id,kind,sealed,size,retention_until,claim_id,created_at);
      CREATE TABLE decisions(request_id,at,decision,via);CREATE TABLE consumption_receipts(request_id);CREATE TABLE lifecycle_events(request_id,type,reason);
      CREATE TABLE workspace_upload_stage_owners(artifact_id,principal);
      CREATE TABLE claims(request_id,claim_id,subject,state);
      CREATE TABLE assignments(request_id,status,consumer);
      CREATE TABLE w2_return_terminal(artifact_id,expires_ms);
      CREATE TABLE job_input_bindings(input_id,hold_until_ms);
      CREATE TABLE workspace_artifact_retirements(artifact_id,path,file_identity,PRIMARY KEY (artifact_id,path,file_identity));
      CREATE TABLE workspace_upload_retirement_charges(artifact_id,path,file_identity,request_id,principal,byte_charge);
      CREATE TABLE workspace_orphan_retirement_charges(artifact_id,path,file_identity,byte_charge);`);
    const paths=new Set(),lost=[];
    const storeTime=Date.parse('2026-01-01T00:00:00Z');
    const retention='2026-01-01T00:00:01.000Z';
    const liveExpiry=storeTime+10000;
    db.prepare("INSERT INTO artifacts VALUES('future','/fixture/future','job','patch',1,10,?,NULL,NULL)").run(retention);
    paths.add('/fixture/future');
    for(const id of ['w2','w4','retire','uncertain']){
      const file='/fixture/'+id;
      paths.add(file);
      db.prepare('INSERT INTO workspace_artifact_retirements VALUES(?,?,?)').run(id,file,id);
    }
    const fakeFs={promises:{readdir:async()=>[]},unlinkSync:file=>{lost.push(file);paths.delete(file);}};
    let yields=0;
    const yieldLoop=async()=>{
      if(++yields!==1)return;
      db.prepare("INSERT INTO w2_return_terminal VALUES('w2',?)").run(liveExpiry);
      db.prepare("INSERT INTO job_input_bindings VALUES('w4',?)").run(liveExpiry);
    };
    class WrongLocalDate extends Date {
      constructor(...args){super(...(args.length?args:[storeTime+60000]));}
      static now(){return storeTime+60000;}
    }
    const identity=(id,file)=>paths.has(file)?id:null;
    let syncs=0;
    // Same effect as the real generation retirement: remove the exact generation, then make the removal durable.
    const retireGeneration=(_dir,id,file,retiredIdentity)=>{
      const found=identity(id,file);
      if(found!==null&&found!==retiredIdentity)return false;
      if(found!==null)fakeFs.unlinkSync(file);
      if(++syncs===2)throw new Error('fixture sync unknown');
      return true;
    };
    const observe=(_dir,id,file)=>identity(id,file)?{size:1n,generation:id,modifiedNs:0n}:null;
    const fn=sweep(fakeFs,'/fixture',()=>yieldLoop,observe,retireGeneration,()=>({get:()=>null}),()=>false,
      {join:(...parts)=>parts.join('/')},24*60*60*1000,{bytes:1<<20},{count:10,bytes:1<<20},()=>false,WrongLocalDate,EXPIRED_ARTIFACT_CONDITION,expiredArtifactParams);
    const store={db,nowMs:()=>storeTime,stamp:()=>new Date(storeTime).toISOString(),transaction:fn=>{
      db.exec('BEGIN IMMEDIATE');
      try {const result=fn();db.exec('COMMIT');return result;}
      catch(error){db.exec('ROLLBACK');throw error;}
    }};
    const result=await fn.call({store,sweepMaterializedOrphans:async()=>{}},()=>{});
    assert(paths.has('/fixture/future'));
    assert(paths.has('/fixture/w2')&&paths.has('/fixture/w4'));
    assert.deepEqual(lost,['/fixture/retire','/fixture/uncertain']);
    assert.deepEqual(db.prepare('SELECT artifact_id FROM workspace_artifact_retirements ORDER BY artifact_id').all().map(row=>row.artifact_id),['uncertain','w2','w4']);
    assert.equal(result.artifacts_removed,1);
    assert.equal(result.errors,1);
  } finally {db.close();}
});
