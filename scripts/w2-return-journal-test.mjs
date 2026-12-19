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

const allowFixtureTamper=db=>db.exec(`DROP TRIGGER IF EXISTS w2_return_binding_no_update;DROP TRIGGER IF EXISTS w2_return_binding_no_direct_delete;
  DROP TRIGGER IF EXISTS w2_return_terminal_no_update;DROP TRIGGER IF EXISTS w2_return_terminal_no_direct_delete;`); // fixtures that simulate a damaged or restored journal

function setup(t,{originalCommand=true}={}) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE assignments(request_id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'queued',owner_hash TEXT,cancelled_at TEXT);
    CREATE TABLE owner_submit_commands(request_id TEXT PRIMARY KEY,key_digest TEXT,owner_hash TEXT,receipt TEXT);
    CREATE TABLE artifacts(id TEXT PRIMARY KEY,request_id TEXT,kind TEXT,path TEXT,size INTEGER,sha256 TEXT,sealed INTEGER,retention_until TEXT);
    CREATE TABLE reports(request_id TEXT PRIMARY KEY REFERENCES assignments(request_id),receipt_id TEXT NOT NULL UNIQUE,
      outcome TEXT NOT NULL,created_at TEXT NOT NULL,late INTEGER NOT NULL DEFAULT 0,workspace_evidence TEXT);`);
  assert.equal(typeof journal.migrateW2ReturnJournal,'function','the new Store journal must exist');
  journal.migrateW2ReturnJournal(db);
  const tx=fn=>{
    db.exec('BEGIN IMMEDIATE');
    try {const result=fn();db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  };
  const fixtureOwner='fixture-journal-owner';
  const insertJob=()=>db.prepare('INSERT INTO assignments(request_id,owner_hash) VALUES(?,?)').run(job,fixtureOwner);
  const insertArtifact=()=>db.prepare('INSERT INTO artifacts VALUES(?,?,?,?,?,?,1,?)')
    .run(artifact.artifact_id,job,artifact.kind,'/synthetic/owner-report',artifact.size,artifact.sha256,new Date(now+14*DAY_MS).toISOString());
  const reader=()=>Buffer.from(body);
  const bind=(h=frozen)=>{
    journal.bindW2Return(db,job,h);
    if(h&&originalCommand) {
      const horizon={kind:'owner-report',seconds:h.seconds,minimum_seconds:h.minimum_seconds};
      const keyDigest=createHash('sha256').update('fixture-journal-command').digest('hex');
      db.prepare('INSERT INTO owner_submit_commands VALUES(?,?,?,?)').run(job,keyDigest,fixtureOwner,
        JSON.stringify({request_id:job,status:'queued',duplicate:false,w2_return:{state:'pending',horizon}}));
    }
  };
  const record=(values={})=>{
    const observation={requestId:job,receiptId:receipt,outcome:'completed',archive:artifact,at:now,reader,...values};
    journal.recordW2Terminal(db,observation);
    if(observation.outcome!=='cancelled')db.prepare('INSERT OR IGNORE INTO reports VALUES(?,?,?,?,0,?)')
      .run(job,observation.receiptId,observation.outcome,new Date(observation.at).toISOString(),
        JSON.stringify({owner_report_artifact:observation.archive}));
    // Model the ordinary Store finish/cancel status write in the same transaction.
    db.prepare('UPDATE assignments SET status=?,cancelled_at=? WHERE request_id=?')
      .run(observation.outcome==='cancelled'?'cancelled':'finished',
        observation.outcome==='cancelled'?new Date(observation.at).toISOString():null,job);
  };
  const project=(at=now,read=reader)=>journal.readW2Return(db,job,{at,reader:read});
  return {db,tx,insertJob,insertArtifact,bind,record,project};
}

test('W2 return does not promote a terminal journal from a contradictory original snapshot',async t=>{
  const {serveW2InboxProjection,readW2InboxViaOwner,formatW2Inbox}=await import('../src/w2-owner-inbox.mjs');
  const {ownerOperation}=await import('../src/owner-http-problems.mjs');
  const f=setup(t),owner='fictional-read-authority';
  const ref={receiptId:receipt,artifactId:artifact.artifact_id,size:artifact.size,sha256:artifact.sha256};
  let opens=0;
  const reader=()=>{opens++;return Buffer.from(body);};
  const readArchive=()=>journal.readW2Archive(f.db,job,ref,{at:now,reader});
  const status=name=>f.db.prepare('UPDATE assignments SET status=? WHERE request_id=?').run(name,job);
  f.tx(()=>{f.insertJob();f.bind();f.insertArtifact();f.record();});
  const expected={state:'gap',reason:'terminal_journal_conflict',horizon:frozen};
  for(const contradiction of ['queued','claimed','cancelled']) {
    status(contradiction);
    assert.deepEqual(f.project(now,reader),expected,'an unmatched durable original state is not a terminal result');
    assert.equal(readArchive(),null,'a conflicted archive is denied even with the exact stale reference');
  }
  assert.equal(opens,0,'a contradiction is detected before opening any report bytes');

  const readback=await readW2InboxViaOwner((route,method,_body,headers)=>{
    const url=new URL(route,'http://fixture.invalid');
    const store={readW2Inbox(id,authority) {
      assert.deepEqual([id,authority],[job,owner]);return f.project(now,reader);
    }};
    let value;
    assert.equal(serveW2InboxProjection({store,requestId:job,operation:ownerOperation(url.pathname,method),
      parameters:url.searchParams,owner:headers['x-owner-capability'],
      res:{setHeader:(name,val)=>assert.deepEqual([name,val],['Cache-Control','no-store'])},
      json:(_,code,reply)=>{assert.equal(code,200);value=reply;}}),true);
    return value;
  },job,owner);
  assert.deepEqual(readback.w2_return,expected);
  assert.match(formatW2Inbox(readback),/disagree/iu);
  assert.equal(opens,0);
  status('finished');
  assert.equal(f.project(now,reader).artifact.state,'ready');
  assert.deepEqual(readArchive(),body);
  assert.equal(opens,2,'the same original bytes can be read under the matching durable state');
  assert.equal(f.db.prepare('SELECT count(*) n FROM w2_return_terminal').get().n,1,'reading does not modify or recreate the original journal');
});

test('W2 distinguishes a real cancellation from a cancellation row under a finished job',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.record({receiptId:null,outcome:'cancelled',archive:null});});
  const read=()=>f.project(now,()=>assert.fail('cancellation/conflict must not read bytes'));
  assert.equal(read().outcome,'cancelled');
  f.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(job);
  assert.deepEqual(read(),{state:'gap',reason:'terminal_journal_conflict',horizon:frozen});
  assert.equal(f.db.prepare('SELECT outcome FROM w2_return_terminal WHERE request_id=?').get(job).outcome,'cancelled');
});

test('W2 cancellation projects the original Store timestamp without trusting a historical journal clock',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.record({receiptId:null,outcome:'cancelled',archive:null,at:now+11});});
  const original=new Date(now).toISOString();
  const setOriginal=stamp=>f.db.prepare('UPDATE assignments SET cancelled_at=? WHERE request_id=?').run(stamp,job);
  setOriginal(original);
  const historical=f.project(now+20,()=>assert.fail('cancellation must never inspect archive bytes'));
  assert.equal(historical.outcome,'cancelled');
  assert.equal(historical.occurred_at,original,'describe the ordinary cancellation, not a later journal clock');
  assert.deepEqual(historical.artifact,{state:'not_applicable'});
  assert.equal(f.db.prepare('SELECT occurred_ms FROM w2_return_terminal WHERE request_id=?').get(job).occurred_ms,
    now+11,'reading a historical row must not rewrite it');
  for(const missing of [null,'invalid fixture timestamp','2034-01-01']) {
    setOriginal(missing);
    assert.deepEqual(f.project(now+20),{state:'gap',reason:'terminal_journal_conflict',horizon:frozen});
  }
});

test('W2 never opens completed-report bytes from an ordinary snapshot with a cancellation witness',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.insertArtifact();f.record();});
  f.db.prepare('UPDATE assignments SET cancelled_at=? WHERE request_id=?').run(new Date(now).toISOString(),job);
  let openings=0;
  const reader=()=>{openings++;return Buffer.from(body);};
  const exact={receiptId:receipt,artifactId:artifact.artifact_id,size:artifact.size,sha256:artifact.sha256};
  assert.deepEqual(f.project(now,reader),{state:'gap',reason:'terminal_journal_conflict',horizon:frozen});
  assert.equal(journal.readW2Archive(f.db,job,exact,{at:now,reader}),null);
  assert.equal(openings,0);
});

test('W2 never substitutes a journal receipt or archive for the original non-late report',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.insertArtifact();f.record();});
  const original={receiptId:receipt,artifactId:artifact.artifact_id,size:artifact.size,sha256:artifact.sha256};
  const gap={state:'gap',reason:'terminal_journal_conflict',horizon:frozen};
  let opens=0;
  const reader=()=>{opens++;return Buffer.from(body);};
  const archive=ref=>journal.readW2Archive(f.db,job,ref,{at:now,reader});
  const expectGap=(name,sql,args,ref=original)=>{
    allowFixtureTamper(f.db);
    f.db.exec('SAVEPOINT w2_original_witness_fixture');
    try {
      f.db.prepare(sql).run(...args);
      assert.deepEqual(f.project(now,reader),gap,name);
      assert.equal(archive(ref),null,name+' archive');
    } finally {f.db.exec('ROLLBACK TO w2_original_witness_fixture; RELEASE w2_original_witness_fixture');}
  };
  expectGap('a different journal receipt is not the original report',
    'UPDATE w2_return_terminal SET receipt_id=?',['fixture-different-receipt'],{...original,receiptId:'fixture-different-receipt'});
  expectGap('shifting both journal timestamps cannot extend or replace the promise',
    'UPDATE w2_return_terminal SET occurred_ms=?,expires_ms=?',[now-1000,now-1000+30*DAY_MS]);
  expectGap('original outcome must agree', 'UPDATE reports SET outcome=?',['blocked']);
  expectGap('a late report is not original terminal evidence','UPDATE reports SET late=1',[]);
  expectGap('the original archive reference must agree','UPDATE reports SET workspace_evidence=?',[
    JSON.stringify({owner_report_artifact:{...artifact,artifact_id:'art_fixture_unrelated_report'}})]);
  expectGap('malformed original evidence does not leak journal bytes','UPDATE reports SET workspace_evidence=?',['{']);
  expectGap('a missing original report does not leak journal bytes','DELETE FROM reports',[]);
  assert.equal(opens,0,'reject every mismatch before opening a report');
  assert.equal(f.project(now,reader).receipt_id,receipt);
  assert.deepEqual(archive(original),body);
  assert.equal(opens,2,'only the exact restored original pair is opened');
});

test('W2 completed recovery requires the original owner admission lifetime before offering or opening bytes',async t=>{
  const {parseW2SubmitConsent}=await import('../src/w2-submit-consent.mjs');
  const f=setup(t,{originalCommand:false});
  const owner='fixture-owner-fingerprint';
  const accepted={kind:'owner-report',seconds:60,minimum_seconds:2678400};
  const initial={request_id:job,status:'queued',duplicate:false,w2_return:{state:'pending',horizon:accepted}};
  const consent=parseW2SubmitConsent(job,{minimum:'2678400',shorter:'60'});
  const hashKey=key=>createHash('sha256').update(key).digest('hex');
  const command=(who,key,value)=>f.db.prepare('INSERT OR REPLACE INTO owner_submit_commands VALUES(?,?,?,?)')
    .run(job,hashKey(key),who,JSON.stringify(value));
  f.tx(()=>{
    f.insertJob();
    f.db.prepare('UPDATE assignments SET owner_hash=? WHERE request_id=?').run(owner,job);
    f.bind(accepted);
    command(owner,consent.command_key,initial);
    f.insertArtifact();f.record();
  });
  const ref={receiptId:receipt,artifactId:artifact.artifact_id,size:artifact.size,sha256:artifact.sha256};
  let opens=0;
  const reader=()=>{opens++;return Buffer.from(body);};
  const project=()=>f.project(now,reader);
  const archive=()=>journal.readW2Archive(f.db,job,ref,{at:now,reader});
  const refused=(h=accepted)=>{
    assert.deepEqual(project(),{state:'gap',reason:'terminal_journal_conflict',horizon:h});
    assert.equal(archive(),null);
  };
  assert.equal(project().artifact.state,'ready');
  assert.deepEqual(archive(),body);
  assert.equal(opens,2);
  allowFixtureTamper(f.db);
  f.db.exec('SAVEPOINT consistent_but_not_original_fixture');
  f.db.prepare('UPDATE w2_return_binding SET seconds=? WHERE request_id=?').run(120,job);
  f.db.prepare('UPDATE w2_return_terminal SET expires_ms=? WHERE request_id=?').run(now+120_000,job);
  refused({...accepted,seconds:120});
  f.db.exec('ROLLBACK TO consistent_but_not_original_fixture; RELEASE consistent_but_not_original_fixture');
  command('another-fictional-owner',consent.command_key,initial);
  refused();
  command(owner,consent.command_key,{...initial,duplicate:true});
  refused();
  f.db.prepare('DELETE FROM owner_submit_commands WHERE request_id=?').run(job);
  refused();
  assert.equal(opens,2,'no contradictory admission may open bytes');
  command(owner,'fixture-legacy-key',initial);
  assert.equal(project().artifact.state,'ready','an exact receipt from the existing legacy keyed submit remains valid');
  assert.deepEqual(archive(),body);
  assert.equal(opens,4);
});

test('W2 recovery never serves bytes if the recorded deadline disagrees with the accepted horizon',t=>{
  const f=setup(t);
  const lifetime={kind:'owner-report',seconds:60,minimum_seconds:2678400};
  f.tx(()=>{f.insertJob();f.bind(lifetime);f.insertArtifact();f.record();});
  const ref={receiptId:receipt,artifactId:artifact.artifact_id,size:artifact.size,sha256:artifact.sha256};
  let reads=0;
  const reader=()=>{reads++;return Buffer.from(body);};
  const archive=(at,after=at)=>journal.readW2Archive(f.db,job,ref,{at,reader,now:()=>after});
  const project=at=>f.project(at,reader).artifact.state;
  allowFixtureTamper(f.db);
  const setCutoff=cutoff=>f.db.prepare('UPDATE w2_return_terminal SET expires_ms=? WHERE request_id=?').run(cutoff,job);
  const valid=now+60_000;
  for(const cutoff of [now+120_000,now+1]) {
    setCutoff(cutoff);
    assert.equal(project(now),'broken_recovery_contract','a false longer or shorter cutoff is not verified metadata');
    assert.equal(archive(now),null,'retained legacy bytes do not repair a wrong W2 cutoff');
  }
  setCutoff(valid);
  assert.equal(project(now-1),'broken_recovery_contract','a clock before the receipt is not a valid observation');
  assert.equal(archive(now-1),null);
  assert.equal(project(NaN),'broken_recovery_contract','an unusable clock cannot advertise ready bytes');
  assert.equal(reads,0,'none of the false observations may even open the archive');

  assert.equal(project(valid-1),'ready');
  assert.deepEqual(archive(valid-1),body);
  assert.equal(project(valid),'expired');
  assert.equal(archive(valid),null);
  assert.equal(archive(valid-1,valid),null,'expiry while checking bytes fails closed');
  assert.equal(f.db.prepare('SELECT retention_until FROM artifacts').get().retention_until,new Date(now+14*DAY_MS).toISOString(),
    'the W2 check does not erase or reduce separate legacy retention');
});


test('W2 inbox metadata never promises availability past verification cutoff',t=>{
  const f=setup(t), lifetime={kind:'owner-report',seconds:60,minimum_seconds:2678400};
  f.tx(()=>{f.insertJob();f.bind(lifetime);f.insertArtifact();f.record();});
  const cutoff=now+60_000, before=cutoff-1;
  const project=(at,after)=>{
    let reads=0;
    const result=journal.readW2Return(f.db,job,{at,reader:()=>{reads++;return Buffer.from(body);},now:()=>{
      assert.equal(reads,1,'the second clock sample must follow exact byte verification');
      return after;
    }});
    assert.equal(reads,at>=cutoff?0:1);
    assert.equal(result.state,'terminal');
    assert.equal(result.receipt_id,receipt);
    return result.artifact;
  };
  assert.deepEqual(project(before,before),{state:'ready',...artifact,expires_at:new Date(cutoff).toISOString()});
  assert.deepEqual(project(before,cutoff),{state:'expired'});
  assert.deepEqual(project(before,cutoff+1),{state:'expired'});
  assert.deepEqual(project(before,before-1),{state:'broken_recovery_contract'});
  assert.deepEqual(project(before,NaN),{state:'broken_recovery_contract'});
  assert.deepEqual(project(cutoff,cutoff+1),{state:'expired'});
});

test('W2 inbox cannot advertise an artifact binding that changed while it verified bytes',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.insertArtifact();f.record();});
  const ready={state:'ready',...artifact,expires_at:new Date(now+30*DAY_MS).toISOString()};
  const mutations=[
    ['DELETE FROM artifacts WHERE id=?',[artifact.artifact_id]],
    ['UPDATE artifacts SET path=? WHERE id=?',['/synthetic/other-protected-owner-report',artifact.artifact_id]],
  ];
  for(const [sql,params] of mutations) {
    f.db.exec('SAVEPOINT fictional_index_retirement');
    try {
      let changed=0;
      const observed=journal.readW2Return(f.db,job,{at:now,reader:()=>{
        changed=f.db.prepare(sql).run(...params).changes;
        return Buffer.from(body);
      }});
      assert.equal(changed,1,'the disposable mutation happened during the exact read');
      assert.equal(observed.state,'terminal');
      assert.equal(observed.receipt_id,receipt);
      assert.deepEqual(observed.artifact,{state:'broken_recovery_contract'});
    } finally { f.db.exec('ROLLBACK TO fictional_index_retirement; RELEASE fictional_index_retirement'); }
    assert.deepEqual(f.project().artifact,ready,'unchanged current artifact remains available');
  }
});

test('W2 admission is proven only by the original committed owner command receipt',async t=>{
  const {parseW2SubmitConsent}=await import('../src/w2-submit-consent.mjs');
  const f=setup(t,{originalCommand:false});
  const parkedOwner='fictional-owner-fingerprint', absent={state:'unverified'};
  const consent=parseW2SubmitConsent(job,{minimum:'2678400',shorter:'60'});
  const key=createHash('sha256').update(consent.command_key).digest('hex');
  const horizon={kind:'owner-report',seconds:60,minimum_seconds:2678400};
  const valid={request_id:job,status:'queued',duplicate:false,w2_return:{state:'pending',horizon}};
  const current=()=>journal.readW2Admission(f.db,job);
  assert.equal(typeof journal.readW2Admission,'function','readback must look up durable admission without resubmitting');
  f.tx(()=>{f.insertJob();f.bind(horizon);});
  f.db.prepare('UPDATE assignments SET owner_hash=? WHERE request_id=?').run(parkedOwner,job);
  assert.deepEqual(current(),absent,'a horizon row alone is not admission');
  const command=(candidate=valid,who=parkedOwner,digest=key)=>
    f.db.prepare('INSERT OR REPLACE INTO owner_submit_commands VALUES(?,?,?,?)')
      .run(job,digest,who,typeof candidate==='string'?candidate:JSON.stringify(candidate));
  for(const [candidate,who,digest] of [
    [valid,'other-fixture-owner',key],
    [valid,parkedOwner,'a'.repeat(64)],
    [{...valid,request_id:'other-fixture-job'},parkedOwner,key],
    [{...valid,w2_return:{state:'terminal',horizon}},parkedOwner,key],
    [{...valid,duplicate:true},parkedOwner,key],
    [{...valid,w2_return:{state:'pending',horizon:{...horizon,seconds:59}}},parkedOwner,key],
    ['unparseable fixture',parkedOwner,key],
  ]) {command(candidate,who,digest);assert.deepEqual(current(),absent);}
  command();
  const counts=()=>f.db.prepare('SELECT count(*) n FROM owner_submit_commands').get().n;
  assert.deepEqual(current(),{state:'admitted',horizon});
  f.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(job);
  assert.deepEqual(current(),{state:'admitted',horizon},'admission does not imply the result was delivered or read');
  assert.equal(counts(),1);
  assert.equal(f.db.prepare('SELECT count(*) n FROM w2_return_terminal').get().n,0);
  f.db.prepare('DELETE FROM owner_submit_commands WHERE request_id=?').run(job);
  assert.deepEqual(current(),absent,'a completed job does not stand in for its admission receipt');
});

test('explicit W2 retention consent never weakens or resubmits the saved original request',async()=>{
  const {parseW2SubmitConsent,reconcileW2SubmitConsent,w2SubmitEnvelope,assertW2SubmitReceipt}=await import('../src/w2-submit-consent.mjs');
  const id='fixture-w2-opt-in', legacy={request_id:id}, assignment={request_id:id,execution_scope:'read-only'};
  const required='2678400', shorter='2592000';
  assert.equal(parseW2SubmitConsent(id,{}),null);
  assert.throws(()=>parseW2SubmitConsent(id,{shorter}),/requires --w2-retain-seconds/u);
  for(const minimum of [null,'0','30.5','1e3',' true','01'])
    assert.throws(()=>parseW2SubmitConsent(id,{minimum}),/positive whole seconds/u);
  assert.throws(()=>parseW2SubmitConsent(id,{minimum:required}),/w2_horizon_unavailable/u);
  assert.throws(()=>parseW2SubmitConsent(id,{minimum:shorter,shorter}),/explicit shorter/u);
  const chosen=parseW2SubmitConsent(id,{minimum:required,shorter});
  assert.deepEqual(chosen.w2_return,{kind:'owner-report',minimum_seconds:Number(required),accept_seconds:Number(shorter)});
  const persisted=JSON.parse(JSON.stringify({request_id:id,w2_submission:chosen}));
  const resumed=reconcileW2SubmitConsent(id,null,persisted);
  assert.deepEqual(resumed,chosen,'restart reuses the saved consent and key rather than creating another submission');
  assert.deepEqual(reconcileW2SubmitConsent(id,chosen,persisted),resumed);
  assert.throws(()=>reconcileW2SubmitConsent(id,chosen,legacy),/saved original request/u);
  assert.throws(()=>reconcileW2SubmitConsent(id,parseW2SubmitConsent(id,{minimum:'60'}),persisted),/saved original request/u);
  assert.throws(()=>reconcileW2SubmitConsent(id,null,{...persisted,w2_submission:{...chosen,command_key:'different'}}),/saved original request/u);
  assert.equal(reconcileW2SubmitConsent(id,null,legacy),null);

  const request={delivery:'none',assignment};
  const legacyEnvelope=w2SubmitEnvelope('/submit',request,null);
  assert.equal(legacyEnvelope.path,'/submit');
  assert.equal(legacyEnvelope.payload,request);
  assert.throws(()=>w2SubmitEnvelope('/submit',{...request,delivery:'t3:fixture-outside'},resumed),/ordinary read-only/u);
  assert.throws(()=>w2SubmitEnvelope('/submit',{...request,assignment:{...assignment,request_id:'other-fixture-id'}},resumed),
    /saved original request/u);
  const opted=w2SubmitEnvelope('/submit',request,chosen);
  const repeat=w2SubmitEnvelope('/submit',request,resumed);
  assert.equal(opted.path,'/owner/v1/job/submit-w2');
  assert.deepEqual(repeat,opted,'lost reply repeats one precise request, never a legacy submit');
  assert.deepEqual(opted.payload.w2_return,chosen.w2_return);
  assert.equal(opted.payload.command_key,chosen.command_key);
  assert.equal(w2SubmitEnvelope('/submit-preview',request,resumed).path,'/owner/v1/job/preview-w2');
  assert.throws(()=>w2SubmitEnvelope('/admission?id='+id,null,resumed),
    error=>error.local_code==='w2_submit_receipt_conflict','W2 consent is never silently dropped on another path');
  assert.throws(()=>w2SubmitEnvelope('/submit',{...request,caller_waiting:true},resumed),
    /while the caller is waiting/u,'a waiting caller is told about waiting, not delivery');
  const accepted={request_id:id,w2_return:{state:'pending',
    horizon:{kind:'owner-report',seconds:Number(shorter),minimum_seconds:Number(required)}}};
  assert.doesNotThrow(()=>assertW2SubmitReceipt(chosen,accepted));
  for(const state of ['admitted','gap','terminal'])
    assert.doesNotThrow(()=>assertW2SubmitReceipt(chosen,
      {...accepted,w2_return:{...accepted.w2_return,state}}),'lost-reply replay accepts later state '+state);
  assert.throws(()=>assertW2SubmitReceipt(chosen,
    {...accepted,w2_return:{...accepted.w2_return,state:'not_requested'}}),/exact W2 submit receipt/u);
  assert.throws(()=>assertW2SubmitReceipt(chosen,{request_id:id}),/exact W2 submit receipt/u);
  assert.throws(()=>assertW2SubmitReceipt(chosen,{...accepted,w2_return:{...accepted.w2_return,
    horizon:{...accepted.w2_return.horizon,seconds:60}}}),/exact W2 submit receipt/u);
});


test('W2 recovery cannot substitute a different horizon for the saved original consent',async()=>{
  const {parseW2SubmitConsent,reconcileW2SubmitConsent}=await import('../src/w2-submit-consent.mjs');
  const {readW2InboxViaOwner,readW2ReportViaOwner}=await import('../src/w2-owner-inbox.mjs');
  const id='fixture-readback-original', owner='fictional-owner-reference';
  const opted=parseW2SubmitConsent(id,{minimum:'2678400',shorter:'60'});
  const saved=reconcileW2SubmitConsent(id,null,JSON.parse(JSON.stringify({request_id:id,w2_submission:opted})));
  const horizon={kind:'owner-report',minimum_seconds:2678400,seconds:60};
  const pending={state:'pending',horizon};
  const gap={state:'gap',reason:'terminal_journal_missing',horizon};
  const ready={state:'terminal',outcome:'completed',horizon,event_sequence:1,receipt_id:'fixture-receipt',
    occurred_at:'2034-01-01T00:00:00.000Z',artifact:{state:'ready',kind:'owner-report',
      artifact_id:'art_fixture_expected',size:body.length,sha256:digest,expires_at:'2034-01-01T00:01:00.000Z'}};
  let observed=pending, reads=0, downloads=0;
  const request=async(path,method,payload,headers)=>{
    reads++;
    assert.deepEqual([path,method,payload,headers],['/owner/v1/job?id='+id+'&projection=w2-inbox','GET',null,{'x-owner-capability':owner}]);
    return {kind:'w2-owner-inbox',request_id:id,w2_return:observed};
  };
  const report=async(_path,_options)=>{downloads++;return {bytes:body,sha256:digest,requestId:id,receiptId:ready.receipt_id,offset:'0'};};
  const read=consent=>readW2InboxViaOwner(request,id,owner,consent);
  const archive=consent=>readW2ReportViaOwner(request,report,id,owner,consent);

  assert.deepEqual((await read(saved)).w2_return,pending);
  observed=gap;
  assert.deepEqual((await read(saved)).w2_return,gap);
  await assert.rejects(archive(saved),/No verified W2 report/u);
  const incompatible=[
    {state:'not_requested'},
    {...ready,horizon:{...horizon,seconds:59}},
    {...ready,horizon:{...horizon,minimum_seconds:60}},
    {...ready,artifact:{...ready.artifact,expires_at:'2034-01-01T00:01:01.000Z'}},
  ];
  for(const result of incompatible) {
    observed=result;
    await assert.rejects(read(saved),/saved W2 consent/u);
    await assert.rejects(archive(saved),/saved W2 consent/u);
  }
  const before=reads;
  await assert.rejects(read({...saved,command_key:'different'}),/saved original request/u);
  await assert.rejects(read({...saved,request_id:'another-fixture-job'}),/saved original request/u);
  assert.equal(reads,before,'invalid local evidence cannot contact the bridge');
  assert.equal(downloads,0,'metadata is never permission to fetch bytes for a different lifetime');

  observed=ready;
  assert.deepEqual(await archive(saved),body);
  assert.equal(downloads,1);
  observed={state:'not_requested'};
  assert.deepEqual((await read(null)).w2_return,observed,'legacy original owners keep the existing read scope');
});
test('W2 report readback binds the original receipt, bytes and accepted horizon',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind({seconds:60,minimum_seconds:61});f.insertArtifact();});
  const pinned={receiptId:receipt,artifactId:artifact.artifact_id,size:artifact.size,sha256:artifact.sha256};
  let reads=0;
  const bytes=()=>{reads++;return Buffer.from(body);};
  const read=(ref=pinned,at=now,reader=bytes,requestId=job)=>journal.readW2Archive(f.db,requestId,ref,{at,reader});
  assert.equal(typeof journal.readW2Archive,'function','there must be a verified W2 archive readback');
  assert.equal(read(),null,'an uncommitted result never returns archive bytes');
  assert.equal(reads,0);
  f.tx(()=>f.record());
  for(const ref of [
    {...pinned,receiptId:'different-receipt'},{...pinned,artifactId:'art_different'},
    {...pinned,size:pinned.size+1},{...pinned,sha256:'a'.repeat(64)},
  ])assert.equal(read(ref),null,'a conflicting reference may not read bytes');
  assert.equal(read(pinned,now,bytes,'other-fictional-job'),null);
  assert.equal(read(pinned,now+60_000),null,'short accepted horizon beats surviving legacy metadata');
  assert.equal(reads,0);
  assert.deepEqual(read(pinned,now+59_999),body);
  assert.equal(read(pinned,now,()=>Buffer.alloc(body.length)),null,'same-length corruption never returns bytes');
  assert.equal(f.db.prepare('SELECT count(*) n FROM w2_return_terminal').get().n,1,'readback changes no receipt');
  f.db.prepare('DELETE FROM artifacts WHERE id=?').run(artifact.artifact_id);
  assert.equal(read(),null,'erased bytes cannot be reconstructed from a terminal reference');
});

test('exact terminal result survives artifact and journal crash cuts',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();});
  assert.throws(()=>f.tx(()=>f.record()),/w2_artifact_unavailable/u);
  assert.equal(f.project().state,'pending');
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

test('artifact horizon is verified as bytes, not metadata',t=>{
  const f=setup(t);
  assert.throws(()=>normalizeW2Horizon({kind:'owner-report',minimum_seconds:31*86400}),/w2_horizon_unavailable/u);
  const accepted=normalizeW2Horizon({kind:'owner-report',minimum_seconds:31*86400,accept_seconds:60});
  assert.equal(accepted.seconds,60);
  f.tx(()=>{f.insertJob();f.bind(accepted);f.insertArtifact();f.record();});
  assert.equal(f.project(now+59_999).artifact.state,'ready');
  assert.equal(f.project(now+60_000).artifact.state,'expired');
  assert.equal(f.project(now+10,()=>null).artifact.state,'broken_recovery_contract');
  assert.equal(f.project(now+10,()=>Buffer.from('different')).artifact.state,'broken_recovery_contract');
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
  let clock=now,movingClock=false;
  const open=()=>new Store(join(root,'store.sqlite'),{now:()=>movingClock?clock++:clock});
  store=open();
  const owner='fixture-owner',subject='fixture-subject';
  const shorter={...frozen,seconds:120};
  function submit(requestId,horizon=shorter,capability=owner) {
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
  assert.deepEqual(submitted.w2_return.horizon,shorter,'admission discloses the exact accepted byte horizon');
  assert.equal(submit(requestId).duplicate,true);
  assert.throws(()=>submit(requestId,{...frozen,seconds:60}),/KEY_CONFLICT/u);
  assert.throws(()=>submit(requestId,shorter,'other-fixture-owner'),/invalid owner capability/u);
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
  // Move only the fixture clock while reading the exact disposable artifact.
  // This exercises both shipped projections, not just the journal with an injected reader.
  const {serveW2InboxProjection}=await import('../src/w2-owner-inbox.mjs');
  const projectedInbox=()=>{
    let answer;
    assert.equal(serveW2InboxProjection({store,requestId,owner,operation:{path:'/owner/v1/job'},
      parameters:new URLSearchParams({id:requestId,projection:'w2-inbox'}),res:{setHeader(){}},
      json:(_response,status,body)=>{assert.equal(status,200);answer=body;}}),true);
    return answer.w2_return;
  };
  const readEvents=()=>store.continuingEvents(requestId,owner,{after:0,limit:30}).w2_return;
  const artifactPath=store.db.prepare('SELECT path FROM artifacts WHERE id=?').get(ready.artifact.artifact_id).path;
  const artifactStat=fs.statSync(artifactPath), originalRead=fs.default.readSync;
  const atCutoff=now+shorter.seconds*1000;
  for(const readProjection of [projectedInbox,readEvents]) {
    clock=atCutoff-1;
    assert.deepEqual(readProjection().artifact,ready.artifact);
    let crossed=false;
    fs.default.readSync=(fd,...args)=>{
      const n=originalRead(fd,...args);
      const stat=fs.fstatSync(fd);
      if(n>0&&stat.ino===artifactStat.ino&&stat.dev===artifactStat.dev) {
        crossed=true;
        clock=atCutoff;
      }
      return n;
    };
    try {
      const observed=readProjection();
      assert.ok(crossed,'the real protected file read crossed the fixture clock');
      assert.deepEqual(observed.artifact,{state:'expired'},'the projected descriptor cannot outlive verification');
      assert.equal(observed.receipt_id,resultReceipt.receipt_id,'terminal metadata remains recoverable');
    } finally { fs.default.readSync=originalRead; }
  }
  assert.equal(count(),before,'expiry still may not arm any delivery');
  // Only the disposable artifact binding changes during these reads. The bytes it
  // opened are still valid, but retirement/rebinding makes that observation stale.
  const retire=store.db.prepare('DELETE FROM artifacts WHERE id=?');
  const rebind=store.db.prepare('UPDATE artifacts SET path=? WHERE id=?');
  for(const readProjection of [projectedInbox,readEvents]) {
    for(const change of [
      ()=>retire.run(ready.artifact.artifact_id).changes,
      ()=>rebind.run(artifactPath+'.fictional-replacement',ready.artifact.artifact_id).changes,
    ]) {
      clock=atCutoff-1;
      assert.deepEqual(readProjection().artifact,ready.artifact);
      store.db.exec('SAVEPOINT fictional_artifact_change');
      let changed=0;
      fs.default.readSync=(fd,...args)=>{
        const n=originalRead(fd,...args), stat=fs.fstatSync(fd);
        if(n>0&&changed===0&&stat.ino===artifactStat.ino&&stat.dev===artifactStat.dev) changed=change();
        return n;
      };
      try {
        const observed=readProjection();
        assert.equal(changed,1,'retirement/rebind happened during the protected read');
        assert.equal(observed.receipt_id,resultReceipt.receipt_id);
        assert.deepEqual(observed.artifact,{state:'broken_recovery_contract'});
      } finally {
        fs.default.readSync=originalRead;
        store.db.exec('ROLLBACK TO fictional_artifact_change; RELEASE fictional_artifact_change');
      }
      assert.deepEqual(readProjection().artifact,ready.artifact,'the unchanged binding still verifies');
    }
  }
  assert.equal(count(),before,'retirement observation did not arm any delivery');
  clock=atCutoff-1;
  assert.equal(store.readW2Inbox(requestId,owner).artifact.state,'ready');

  const {serveW2ReportProjection,readW2ReportViaOwner}=await import('../src/w2-owner-inbox.mjs');
  const {parseW2SubmitConsent}=await import('../src/w2-submit-consent.mjs');
  const fixtureConsent=parseW2SubmitConsent(requestId,{minimum:String(shorter.minimum_seconds),shorter:String(shorter.seconds)});
  const fakeInbox=(_route,_method,_body,headers)=>({kind:'w2-owner-inbox',request_id:requestId,
    w2_return:store.readW2Inbox(requestId,headers['x-owner-capability'])});
  const fakeArchive=(route,options)=>{
    const parsed=new URL(route,'http://fixture.invalid');
    const result={};
    assert.equal(parsed.pathname,'/artifact');
    assert.equal(options.responseType,'w2-report');
    assert.equal(serveW2ReportProjection({store,method:'GET',parameters:parsed.searchParams,owner:options.token,res:{
      writeHead:(status,headers)=>{assert.equal(status,200);assert.equal(headers['cache-control'],'no-store');
        result.sha256=headers['x-artifact-sha256'];result.requestId=headers['x-dalan-w2-request'];
        result.receiptId=headers['x-dalan-w2-receipt'];result.offset=headers['x-dalan-w2-offset'];},
      end:bytes=>{result.bytes=bytes;},
    }}),true);
    return result;
  };
  const archived=await readW2ReportViaOwner(fakeInbox,fakeArchive,requestId,owner,fixtureConsent);
  assert.equal(JSON.parse(archived.toString('utf8')).result,result);
  assert.equal(createHash('sha256').update(archived).digest('hex'),ready.artifact.sha256);
  // R29: replace the wake installation after the original result was sealed.
  // Neither activation incarnation owns the result or alters its manual return.
  const {generateReceiptKeyPair,pairInstallation,verifyInstallation}=await import('../src/w2-installation.mjs');
  const pair=()=>store.inTransaction(()=>pairInstallation(store.db,{owner:'owner',harness:'claude',
    receiptPublicKeyPem:generateReceiptKeyPair().publicKeyPem,isolation:'isolated-account',now:clock}));
  const first=pair(), current=pair();
  assert.equal(first.ok,true);
  assert.equal(current.incarnation,first.incarnation+1);
  assert.equal(store.inTransaction(()=>verifyInstallation(store.db,{...first,now:clock,needCredential:false})).reason,'incarnation_superseded');
  assert.deepEqual(store.readW2Inbox(requestId,owner),ready);
  assert.deepEqual(await readW2ReportViaOwner(fakeInbox,fakeArchive,requestId,owner,fixtureConsent),archived);
  assert.throws(()=>store.readW2Inbox(requestId,current.installationId),/invalid owner capability/u);
  const archiveRef={receiptId:ready.receipt_id,artifactId:ready.artifact.artifact_id,
    sha256:ready.artifact.sha256,size:ready.artifact.size};
  assert.throws(()=>store.readW2Report(requestId,'other-fixture-owner',archiveRef),/invalid owner capability/u);
  // Even an already-open, digest-valid descriptor no longer belongs to this
  // exact receipt if the private artifact index was retired or rebound.
  for(const change of [
    ()=>retire.run(ready.artifact.artifact_id).changes,
    ()=>rebind.run(artifactPath+'.fictional-replacement',ready.artifact.artifact_id).changes,
  ]) {
    store.db.exec('SAVEPOINT fictional_archive_change');
    let changed=0;
    fs.default.readSync=(fd,...args)=>{
      const n=originalRead(fd,...args), stat=fs.fstatSync(fd);
      if(n>0&&changed===0&&stat.ino===artifactStat.ino&&stat.dev===artifactStat.dev) changed=change();
      return n;
    };
    try {
      assert.equal(store.readW2Report(requestId,owner,archiveRef),null,
        'still-valid bytes are not disclosure authority after the exact archive binding changes');
      assert.equal(changed,1);
    } finally {
      fs.default.readSync=originalRead;
      store.db.exec('ROLLBACK TO fictional_archive_change; RELEASE fictional_archive_change');
    }
    assert.deepEqual(store.readW2Report(requestId,owner,archiveRef),archived);
  }
  assert.deepEqual(store.get(requestId).report.retention,{kind:'floor',days:30,retain_until:new Date(now+30*DAY_MS).toISOString()});

  await assert.rejects(readW2ReportViaOwner(fakeInbox,(route,options)=>fakeArchive(route,{...options,token:'other-fixture-owner'}),
    requestId,owner),{message:'W2 report unavailable for this receipt',owner_access_unavailable:true});
  await assert.rejects(readW2ReportViaOwner(fakeInbox,(route,options)=>{
    clock++; // the report expires after the inbox read but before byte disclosure
    return fakeArchive(route,options);
  },requestId,owner),{message:'W2 report unavailable for this receipt',owner_access_unavailable:true});
  assert.equal(count(),before,'exact readback or expiry may not arm another delivery');
  assert.equal(store.readW2Inbox(requestId,owner).artifact.state,'expired');
  assert.equal(store.get(requestId).report.receipt_id,resultReceipt.receipt_id,'byte expiry does not remove the ordinary result');
  assert.equal(store.get(requestId).report.result,result);
  const cancelled='fixture-w2-native-cancel';
  submit(cancelled);
  claim=store.claim(cancelled,'fixture-worker',subject,30,null,'dot','fixture-acq-cancel',1000);
  movingClock=true;
  store.cancel(cancelled);
  movingClock=false;
  const ordinaryCancel=store.db.prepare('SELECT cancelled_at FROM assignments WHERE request_id=?').get(cancelled).cancelled_at;
  assert.equal(store.db.prepare('SELECT occurred_ms FROM w2_return_terminal WHERE request_id=?').get(cancelled).occurred_ms,
    Date.parse(ordinaryCancel),'a new W2 cancellation records the same time that the ordinary Store committed');
  assert.equal(store.readW2Inbox(cancelled,owner).occurred_at,ordinaryCancel);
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


test('a terminal assignment without an exact W2 journal is a gap, not a pending job or a result',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.insertArtifact();});
  assert.equal(f.project().state,'pending');
  for(const status of ['finished','cancelled']) {
    f.db.prepare('UPDATE assignments SET status=? WHERE request_id=?').run(status,job);
    let reads=0;
    const notAResult=f.project(now,()=>{reads++;return Buffer.from(body);});
    assert.equal(reads,0,'gap must not read artifact bytes');
    assert.deepEqual(notAResult,{state:'gap',reason:'terminal_journal_missing',
      horizon:{kind:'owner-report',seconds:frozen.seconds,minimum_seconds:frozen.minimum_seconds}});
    assert.equal(f.db.prepare('SELECT count(*) n FROM w2_return_terminal').get().n,0);
  }
  f.tx(()=>f.record({receiptId:null,outcome:'cancelled',archive:null}));
  assert.equal(f.project().state,'terminal');
  assert.equal(f.project().outcome,'cancelled');
});

test('an isolated schema-82 fixture adds W2 on reopen without reenqueuing legacy work',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {Store,SUPPORTED_SCHEMA_VERSION}=await import('../src/store.mjs');
  const root=mkdtempSync(join(tmpdir(),'w2-schema82-fixture-'));
  const file=join(root,'store.sqlite');
  const open=()=>new Store(file,{now:()=>now});
  let store=open();
  t.after(()=>{store?.db.close();rmSync(root,{recursive:true,force:true});});

  const owner='fixture-v82-original-owner', foreign='fixture-v82-other-owner';
  const legacy='fixture-v82-inflight', w2='fixture-v82-w2-return';
  function submit(requestId,horizon) {
    const payload={schema_version:1,request_id:requestId,inputs:[],brief:'Inert schema-82 fixture',
      execution_scope:'read-only',expected_output:'fixture only'};
    const args=[payload,{mode:'none'},null,owner,false,null,'normal',null,payload,null,'dot','worker'];
    args[15]='fixture-schema82-submit';
    if(horizon)args[27]=horizon;
    return store.submit(...args);
  }
  function schema() {
    return store.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('w2_return_binding','w2_return_terminal','w2_inbox_positions') ORDER BY name").all().map(row=>row.name);
  }
  const marker=()=>store.db.prepare('PRAGMA user_version').get().user_version;
  const snapshot=()=>Object.fromEntries(['assignments','claims','reports','lifecycle_events','notifications'].map(table=>
    [table,store.db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all()]));
  const deliveries=()=>store.db.prepare('SELECT * FROM notifications ORDER BY rowid').all();
  function reopen() {
    store.db.close();store=null;
    store=open();
  }

  submit(legacy);
  const original=store.claim(legacy,'fixture-worker','fixture-subject',30,null,'dot','fixture-v82-acquire',1000);
  assert.equal(marker(),SUPPORTED_SCHEMA_VERSION);
  store.inTransaction(()=>store.db.exec('DROP TABLE w2_inbox_positions; DROP TABLE w2_return_terminal; DROP TABLE w2_return_binding'));
  assert.deepEqual(schema(),[]);
  const before=snapshot();
  // Synthetic saved v82: current fixture with no W2 tables. Not historical runtime bytes.
  reopen();
  assert.equal(marker(),SUPPORTED_SCHEMA_VERSION);
  assert.deepEqual(schema(),['w2_inbox_positions','w2_return_binding','w2_return_terminal']);
  assert.deepEqual(snapshot(),before,'additive open must not recreate legacy job, claim, event or notification');
  assert.equal(store.get(legacy).claim.claim_id,original.claim_id);
  assert.equal(store.readW2Inbox(legacy,owner),null,'legacy work acquires no new artifact promise');
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);

  assert.equal(submit(w2,frozen).w2_return.state,'pending');
  store.cancel(w2);
  assert.equal(store.readW2Inbox(w2,owner).state,'terminal');
  // Synthetic missing-journal cut only. No old binary or live writer is being impersonated.
  allowFixtureTamper(store.db);
  store.db.prepare('DELETE FROM w2_return_terminal WHERE request_id=?').run(w2);
  const beforeRead=deliveries();
  const expected={state:'gap',reason:'terminal_journal_missing',
    horizon:{kind:'owner-report',seconds:frozen.seconds,minimum_seconds:frozen.minimum_seconds},mode:'inbox_only'};
  assert.throws(()=>store.readW2Inbox(w2,foreign),/invalid owner capability/u);
  assert.deepEqual(store.readW2Inbox(w2,owner),expected);
  assert.deepEqual(store.continuingEvents(w2,owner,{after:0,limit:30}).w2_return,expected);
  reopen();
  assert.equal(marker(),SUPPORTED_SCHEMA_VERSION);
  assert.deepEqual(store.readW2Inbox(w2,owner),expected);
  assert.deepEqual(deliveries(),beforeRead,'gap recovery and reopen must not enqueue a delivery');
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_return_terminal WHERE request_id=?').get(w2).n,0,
    'a read must not manufacture a terminal receipt from legacy rows');
  const {serveW2InboxProjection,readW2InboxViaOwner}=await import('../src/w2-owner-inbox.mjs');
  const {ownerOperation}=await import('../src/owner-http-problems.mjs');
  const readback=(requestId,owner)=>readW2InboxViaOwner((route,method,_body,headers)=>{
    const url=new URL(route,'http://fixture.invalid');
    let data;
    assert.equal(serveW2InboxProjection({store,requestId,operation:ownerOperation(url.pathname,method),
      parameters:url.searchParams,owner:headers['x-owner-capability'],res:{setHeader(){}},
      json:(_res,status,result)=>{assert.equal(status,200);data=result;}}),true);
    return data;
  },requestId,owner);
  assert.deepEqual((await readback(legacy,owner)).w2_return,{state:'not_requested'});
  assert.deepEqual((await readback(w2,owner)).w2_return,expected);
  await assert.rejects(readback(w2,foreign),/invalid owner capability/u);
  assert.deepEqual(deliveries(),beforeRead,'the actual owner inbox path never queues delivery');
});

test('the shipped W2 owner read uses one original-receipt GET, never a fallback or a delivery',async()=>{
  const {serveW2InboxProjection,readW2InboxViaOwner,formatW2Inbox}=await import('../src/w2-owner-inbox.mjs');
  const {ownerOperation,ownerProblem}=await import('../src/owner-http-problems.mjs');
  const requestId='fixture-w2-owner-existing', token='fictional-original-capability';
  const horizon={kind:'owner-report',seconds:60,minimum_seconds:60};
  const states=[
    null,{state:'pending',horizon},{state:'gap',reason:'terminal_journal_missing',horizon},
    {state:'terminal',horizon,event_sequence:1,outcome:'completed',receipt_id:'fixture-report-id',
      occurred_at:'2034-01-01T00:00:00.000Z',artifact:{state:'ready',kind:'owner-report',
        artifact_id:'art_fixture_readback',sha256:'a'.repeat(64),size:10,expires_at:'2034-01-01T00:01:00.000Z'}},
  ];
  let current=states[0], calls=0;
  const store=new Proxy({readW2Inbox:(id,owner)=>{
    assert.equal(id,requestId);assert.equal(owner,token,'use only the original saved capability');
    calls++;return current;
  }},{get(obj,key) {assert.equal(key,'readW2Inbox','no general owner report, fetch or delivery side effects');return obj[key];}});
  function fakeRequest(path,method,body,headers) {
    assert.deepEqual([method,body,Object.keys(headers)],['GET',null,['x-owner-capability']]);
    const url=new URL(path,'http://fixture.invalid');
    const cache=[];
    const reply={setHeader:(key,value)=>cache.push([key,value])};
    let data;
    assert.equal(serveW2InboxProjection({store,requestId,operation:ownerOperation(url.pathname,method),
      parameters:url.searchParams,owner:headers['x-owner-capability'],res:reply,
      json:(seen,status,result)=>{assert.equal(seen,reply);assert.equal(status,200);data=result;}}),true);
    assert.deepEqual(cache,[['Cache-Control','no-store']]);
    return data;
  }
  for(const state of states) {
    current=state;
    const got=await readW2InboxViaOwner(fakeRequest,requestId,token);
    assert.deepEqual(got,{kind:'w2-owner-inbox',request_id:requestId,w2_return:state??{state:'not_requested'}});
    assert.match(formatW2Inbox(got),/^W2 inbox:/u);
  }
  assert.equal(calls,states.length);
  const refuse=(path,query,useStore=store)=>serveW2InboxProjection({store:useStore,requestId,
    operation:ownerOperation(path,'GET'),parameters:new URLSearchParams(query),owner:token,
    res:{setHeader(){throw Error('must not send a rejected projection');}},json(){assert.fail('must not write body');}});
  for(const [path,query] of [
    ['/get','id='+requestId+'&projection=w2-inbox'],
    ['/owner/v1/job','id='+requestId+'&projection=w2-inbox&peek=1'],
    ['/owner/v1/job','id='+requestId+'&projection=w2-inbox&projection=w2-inbox'],
    ['/owner/v1/job','id=another-fictional-id&projection=w2-inbox'],
  ]) assert.throws(()=>refuse(path,query),/invalid owner inbox projection/u);
  assert.equal(refuse('/owner/v1/job','id='+requestId),false);
  assert.equal(calls,states.length);
  let fallbacks=0;
  await assert.rejects(readW2InboxViaOwner(async()=>{fallbacks++;return {request_id:requestId,report:{result:'fixture legacy body'}};},
    requestId,token),/exact W2 inbox response/u);
  await assert.rejects(readW2InboxViaOwner(async()=>({kind:'w2-owner-inbox',request_id:'another-fictional-id',w2_return:{state:'not_requested'}}),
    requestId,token),/exact W2 inbox response/u);
  await assert.rejects(readW2InboxViaOwner(async()=>({kind:'w2-owner-inbox',request_id:requestId,
    w2_return:{...states[3],artifact:{...states[3].artifact,path:'fixture path'}}}),requestId,token),/exact W2 inbox response/u);
  assert.equal(fallbacks,1,'an unqualified daemon response never falls back to the broad get');
  await assert.rejects(readW2InboxViaOwner(()=>assert.fail('missing authority cannot call the bridge'),requestId,''),/original owner receipt/u);
  assert.deepEqual(ownerProblem(400,{error:'invalid owner capability'}),ownerProblem(404,{error:'assignment not found'}));
});

test('W2 readback refuses stale server responses and validates the exact bytes before display',async()=>{
  const {serveW2ReportProjection,readW2ReportViaOwner}=await import('../src/w2-owner-inbox.mjs');
  const id='fixture-report-job', receiptId='fixture-receipt', artifactId='art_fixture-report';
  const authority='fictional-owner-reference';
  const w2_return={state:'terminal',outcome:'completed',horizon:{kind:'owner-report',seconds:60,minimum_seconds:60},
    event_sequence:1,receipt_id:receiptId,occurred_at:'2034-01-01T00:00:00.000Z',
    artifact:{state:'ready',kind:'owner-report',artifact_id:artifactId,size:body.length,sha256:digest,
      expires_at:'2034-01-01T00:01:00.000Z'}};
  const exactInbox=async(_path,_method,_payload,headers)=>{
    assert.equal(headers['x-owner-capability'],authority);
    return {kind:'w2-owner-inbox',request_id:id,w2_return};
  };
  const query=new URLSearchParams({id:artifactId,w2_job:id,w2_receipt:receiptId,w2_size:String(body.length),w2_sha256:digest,w2_offset:'0'});
  const exactArchive={bytes:body,sha256:digest,requestId:id,receiptId,offset:'0'};
  const read=fetch=>readW2ReportViaOwner(exactInbox,fetch,id,authority);
  let calls=0;
  assert.deepEqual(await read((path,options)=>{
    calls++;
    assert.equal(path,'/artifact?'+query);
    assert.deepEqual(options,{token:authority,responseType:'w2-report',maxResponseBytes:256*1024});
    return exactArchive;
  }),body);
  for(const denied of [
    {bytes:body,sha256:digest}, {...exactArchive,receiptId:'another-fixture-receipt'},
    {...exactArchive,requestId:'another-fixture-job'}, {...exactArchive,bytes:Buffer.alloc(body.length)},
    {...exactArchive,offset:'262144'},
  ])await assert.rejects(read(()=>{calls++;return denied;}),/verified W2 report/u);
  assert.equal(calls,6,'there is no fallback retry');
  const response={writeHead:()=>assert.fail('cannot write response headers'),end:()=>assert.fail('cannot write bytes')};
  const store={readW2Report:()=>assert.fail('invalid reference must not reach Store')};
  assert.throws(()=>serveW2ReportProjection({store,method:'GET',parameters:new URLSearchParams('id='+artifactId+'&w2_receipt='+receiptId),
    owner:authority,res:response}),/invalid W2 report projection/u);
  assert.throws(()=>serveW2ReportProjection({store,method:'POST',parameters:query,owner:authority,res:response}),
    /invalid W2 report projection/u);
  for(const offset of ['1','-262144',String(body.length+262144),'0x0',''])
    assert.throws(()=>serveW2ReportProjection({store,method:'GET',parameters:new URLSearchParams({...Object.fromEntries(query),w2_offset:offset}),
      owner:authority,res:response}),/invalid W2 report projection/u,`offset ${offset} is refused`);
  assert.equal(serveW2ReportProjection({store,method:'GET',parameters:new URLSearchParams('id='+artifactId),
    owner:authority,res:response}),false,'legacy path is not made into a W2 read');
});

test('the original owner can recover W2 admission after reopen without submitting or reading a result',async t=>{
  const {mkdtempSync,rmSync}=await import('node:fs');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const {Store}=await import('../src/store.mjs');
  const {parseW2SubmitConsent}=await import('../src/w2-submit-consent.mjs');
  const {readW2AdmissionViaOwner,serveW2InboxProjection}=await import('../src/w2-owner-inbox.mjs');
  const {ownerOperation}=await import('../src/owner-http-problems.mjs');
  const root=mkdtempSync(join(tmpdir(),'w2-original-admission-fixture-'));
  const open=()=>new Store(join(root,'store.sqlite'),{now:()=>now});
  let store=open();
  t.after(()=>{store?.db.close();rmSync(root,{recursive:true,force:true});});
  const requestId='fixture-native-admission', owner='fixture-original-owner', foreign='fixture-foreign-owner';
  const consent=parseW2SubmitConsent(requestId,{minimum:'2678400',shorter:'60'});
  const horizon=normalizeW2Horizon(consent.w2_return);
  const assignment={schema_version:1,request_id:requestId,inputs:[],brief:'Offline original admission fixture',
    execution_scope:'read-only',expected_output:'fixture only'};
  const args=[assignment,{mode:'none'},null,owner,false,null,'normal',null,assignment,null,'dot','worker'];
  args[15]=consent.command_key;
  args[27]=horizon;
  store.submit(...args);
  const notices=()=>store.db.prepare('SELECT * FROM notifications ORDER BY rowid').all();
  const before=notices();
  store.db.close();store=null;store=open();
  let reads=0;
  const responder=(route,method,body,headers)=>{
    reads++;
    assert.deepEqual([route,method,body],['/owner/v1/job?id='+requestId+'&projection=w2-admission','GET',null]);
    const url=new URL(route,'http://fixture.invalid');
    let reply;
    const view=new Proxy({readW2Admission:store.readW2Admission.bind(store)},{get(current,key){
      assert.equal(key,'readW2Admission','no artifact, result, status or notification operation is allowed');
      return current[key];
    }});
    assert.equal(serveW2InboxProjection({store:view,requestId,operation:ownerOperation(url.pathname,method),
      parameters:url.searchParams,owner:headers['x-owner-capability'],
      res:{setHeader:(key,value)=>assert.deepEqual([key,value],['Cache-Control','no-store'])},
      json:(_res,status,value)=>{assert.equal(status,200);reply=value;}}),true);
    return reply;
  };
  assert.deepEqual((await readW2AdmissionViaOwner(responder,requestId,owner,consent)).w2_admission,
    {state:'admitted',horizon});
  await assert.rejects(readW2AdmissionViaOwner(responder,requestId,foreign,consent),/invalid owner capability/u);
  await assert.rejects(readW2AdmissionViaOwner(responder,requestId,owner,null),/original saved W2 owner receipt/u);
  const wrongConsent=parseW2SubmitConsent(requestId,{minimum:'2678400',shorter:'59'});
  await assert.rejects(readW2AdmissionViaOwner(responder,requestId,owner,wrongConsent),/saved W2 consent/u);
  await assert.rejects(readW2AdmissionViaOwner(async()=>({kind:'w2-owner-inbox',request_id:requestId}),
    requestId,owner,consent),/exact W2 admission receipt/u);
  assert.equal(reads,3,'no unauthorized fallback or replay');
  assert.deepEqual(notices(),before);
  assert.equal(store.db.prepare('SELECT count(*) n FROM owner_submit_commands').get().n,1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_return_terminal').get().n,0);
});

test('a W2 report larger than one chunk is read in 256 KiB chunks, each rechecked, and reassembled exactly',async()=>{
  const {createHash}=await import('node:crypto');
  const {serveW2ReportProjection,readW2ReportViaOwner,W2_REPORT_CHUNK_BYTES}=await import('../src/w2-owner-inbox.mjs');
  assert.equal(W2_REPORT_CHUNK_BYTES,256*1024);
  const body=Buffer.alloc(W2_REPORT_CHUNK_BYTES*2+17); for(let i=0;i<body.length;i++)body[i]=i%251;
  const digest=createHash('sha256').update(body).digest('hex');
  const id='fixture-chunked-job', receiptId='fixture-chunk-receipt', artifactId='fixture-chunk-artifact', authority='fictional-owner';
  const w2_return={state:'terminal',outcome:'completed',horizon:{kind:'owner-report',seconds:60,minimum_seconds:60},
    event_sequence:1,receipt_id:receiptId,occurred_at:'2034-01-01T00:00:00.000Z',
    artifact:{state:'ready',kind:'owner-report',artifact_id:artifactId,size:body.length,sha256:digest,expires_at:'2034-01-01T00:01:00.000Z'}};
  let storeReads=0;
  const store={readW2Report:(requestId,owner,ref)=>{storeReads++;assert.equal(ref.sha256,digest);return body;}};
  const offsets=[];
  const archive=(route,options)=>{
    assert.equal(options.maxResponseBytes,W2_REPORT_CHUNK_BYTES);
    const parameters=new URL(route,'http://fixture.invalid').searchParams, out={};
    offsets.push(parameters.get('w2_offset'));
    serveW2ReportProjection({store,method:'GET',parameters,owner:options.token,res:{
      writeHead:(status,h)=>{assert.equal(status,200);assert.ok(h['content-length']<=W2_REPORT_CHUNK_BYTES);
        Object.assign(out,{sha256:h['x-artifact-sha256'],requestId:h['x-dalan-w2-request'],receiptId:h['x-dalan-w2-receipt'],offset:h['x-dalan-w2-offset']});},
      end:bytes=>{out.bytes=Buffer.from(bytes);}}});
    return out;
  };
  const inbox=async()=>({kind:'w2-owner-inbox',request_id:id,w2_return});
  assert.deepEqual(await readW2ReportViaOwner(inbox,archive,id,authority),body);
  assert.deepEqual(offsets,['0',String(W2_REPORT_CHUNK_BYTES),String(2*W2_REPORT_CHUNK_BYTES)]);
  assert.equal(storeReads,3,'every chunk rechecks the exact receipt in the Store');
});

test('expiry-notice sweep is not starved by expired short-horizon rows (M-169)',t=>{
  const f=setup(t);
  f.db.exec(`ALTER TABLE assignments ADD COLUMN consumer TEXT;
    CREATE TABLE IF NOT EXISTS job_deletions(request_id TEXT);
    CREATE TABLE IF NOT EXISTS consumption_receipts(request_id TEXT,consumer TEXT);
    CREATE TABLE IF NOT EXISTS continuing_events(request_id TEXT,claim_id TEXT,epoch INTEGER,kind TEXT,at TEXT,source TEXT,reason TEXT,
      UNIQUE(request_id,kind,reason));`);
  const add=(id,occurredMs,seconds)=>f.tx(()=>{
    f.db.prepare('INSERT INTO assignments(request_id,status,consumer) VALUES(?,?,?)').run(id,'finished','fixture-consumer');
    f.db.prepare('INSERT INTO w2_return_binding(request_id,seconds,minimum_seconds) VALUES(?,?,?)').run(id,seconds,seconds);
    f.db.prepare('INSERT INTO w2_return_terminal(request_id,receipt_id,outcome,occurred_ms) VALUES(?,?,?,?)')
      .run(id,id+'-receipt','completed',occurredMs);
  });
  add('expired-short',now-25*DAY_MS,86400);
  add('normal-due',now-24*DAY_MS,30*86400);
  const appended=f.tx(()=>journal.appendW2ExpiryNotices(f.db,now,{limit:1}));
  assert.equal(appended,1,'the unexpired result reaching its 7-day point gets its notice');
  assert.deepEqual(f.db.prepare("SELECT request_id,reason FROM continuing_events WHERE kind='result_expiring'").all()
    .map(r=>({request_id:r.request_id,reason:r.reason})),[{request_id:'normal-due',reason:'7d'}]);
});

test('short byte horizon keeps separate 30-day metadata floor and owner/relationship (M-358)',t=>{
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind({kind:'owner-report',seconds:86400,minimum_seconds:30*86400});});
  const row=f.db.prepare('SELECT seconds,metadata_seconds,owner_hash,relationship FROM w2_return_binding WHERE request_id=?').get(job);
  assert.deepEqual({...row},{seconds:86400,metadata_seconds:30*86400,owner_hash:'fixture-journal-owner',relationship:'owner_inbox'});
  const record=journal.w2ReturnRecord(f.db,job);
  assert.equal(record.byte_retention_seconds,86400);
  assert.equal(record.metadata_retention_seconds,30*86400);
  assert.equal(record.owner_hash,'fixture-journal-owner');
  assert.equal(record.relationship,'owner_inbox');
  assert.match(journal.w2ReturnStatement(record),/at least 1 day/);
  assert.match(journal.w2ReturnStatement(record),/metadata and receipt wait at least 30 days/);
  assert.throws(()=>f.db.prepare('UPDATE w2_return_binding SET owner_hash=? WHERE request_id=?').run('other',job),/w2_return_binding_immutable/);
});

test('W2 archive bytes require the retained directory descriptors before reading', {skip:process.platform!=='linux'}, async t=>{
  const fs=(await import('node:fs')).default;
  const root='/fixture-retention', leaf=root+'/artifacts/'+artifact.artifact_id;
  const originalRoot=process.env.DALAN_WORKSPACE_ROOT;
  process.env.DALAN_WORKSPACE_ROOT=root;
  t.after(()=>{
    if(originalRoot===undefined)delete process.env.DALAN_WORKSPACE_ROOT;
    else process.env.DALAN_WORKSPACE_ROOT=originalRoot;
  });
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.insertArtifact();f.record();});
  f.db.prepare('UPDATE artifacts SET path=? WHERE id=?').run(leaf,artifact.artifact_id);
  const pinned={receiptId:receipt,artifactId:artifact.artifact_id,size:artifact.size,sha256:artifact.sha256};
  let linked=true,anchorsAvailable=true,twoLinks=false,reads=0,openCalls=0;
  const live=new Set(),opens=[];
  const paths=new Map([['/',11],['/proc/self/fd/11/fixture-retention',12],
    ['/proc/self/fd/12/artifacts',13],['/proc/self/fd/13/'+artifact.artifact_id,14],[leaf,14]]);
  t.mock.method(fs,'openSync',(name,flags)=>{
    openCalls++;
    assert.ok(paths.has(name),'only fixture path lookups are allowed');
    const child=/^\/proc\/self\/fd\/(\d+)\//u.exec(name);
    if(child)assert.ok(live.has(Number(child[1])),'the parent directory stays pinned through lookup');
    const fd=paths.get(name);
    if(fd<14) {
      assert.equal(flags & fs.constants.O_DIRECTORY,fs.constants.O_DIRECTORY);
      assert.equal(flags & fs.constants.O_NOFOLLOW,fs.constants.O_NOFOLLOW);
    }
    opens.push(name);
    if(!anchorsAvailable&&child)throw Object.assign(new Error('fixture descriptor path unavailable'),{code:'ENOENT'});
    live.add(fd);return fd;
  });
  t.mock.method(fs,'fstatSync',fd=>{
    assert.ok(live.has(fd));
    return {isDirectory:()=>fd<14&&!(fd===13&&linked),isSymbolicLink:()=>fd===13&&linked,
      isFile:()=>fd===14,nlink:fd===14&&twoLinks?2:1,size:body.length};
  });
  t.mock.method(fs,'readSync',(fd,out,offset,length,position)=>{
    assert.ok(live.has(fd));assert.equal(fd,14);reads++;
    return body.copy(out,offset,position,position+length);
  });
  t.mock.method(fs,'closeSync',fd=>assert.ok(live.delete(fd),'all descriptors close exactly once'));

  const read=(reference=pinned)=>journal.readW2Archive(f.db,job,reference,{at:now});
  assert.equal(read({...pinned,receiptId:'incorrect-fixture-receipt'}),null);
  assert.deepEqual(opens,[],'receipt qualification precedes all descriptor opens');
  assert.equal(read(),null,'an unqualified directory never provides an archive');
  assert.equal(reads,0);
  assert.equal(live.size,0);

  linked=false;
  assert.deepEqual(read(),body,'receipt-authorized fixture returns the exact digest-bound bytes');
  assert.equal(opens.includes(leaf),false,'the stored absolute path was never used to open the file');
  assert.equal(reads,1);
  assert.equal(live.size,0);

  twoLinks=true;
  assert.equal(read(),null,'a report file with a second hard link is refused before any byte read');
  assert.equal(reads,1);
  assert.equal(live.size,0);
  twoLinks=false;

  anchorsAvailable=false;
  assert.equal(read(),null,'no absolute fallback when the descriptor facility is unavailable');
  assert.equal(reads,1);
  assert.equal(live.size,0);

  f.db.prepare('UPDATE artifacts SET path=? WHERE id=?').run(root+'/artifacts/art_other_fictional',artifact.artifact_id);
  const before=openCalls;
  assert.equal(read(),null);
  assert.equal(openCalls,before,'the persisted path does not select an alternate leaf');
});

test('exact W2 archive refuses an unsupported platform before any byte open and gives owner-only guidance',async t=>{
  const fs=(await import('node:fs')).default;
  const {readAnchoredOwnerArchive,proveW2WakeArchive}=await import('../src/w2-artifact-retention.mjs');
  const {serveW2ReportProjection,readW2ReportViaOwner}=await import('../src/w2-owner-inbox.mjs');
  const {ownerAccessError}=await import('../src/requester-advice.mjs');
  const http=(await import('node:http')).default;
  const {EventEmitter}=await import('node:events');
  const {adminRequest,transient}=await import('../src/admin-http-client.mjs');
  const root='/fixture-w2-archive-root', prior=process.env.DALAN_WORKSPACE_ROOT;
  process.env.DALAN_WORKSPACE_ROOT=root;
  t.after(()=>{if(prior===undefined)delete process.env.DALAN_WORKSPACE_ROOT;else process.env.DALAN_WORKSPACE_ROOT=prior;});
  const f=setup(t);
  f.tx(()=>{f.insertJob();f.bind();f.insertArtifact();f.record();});
  f.db.prepare('UPDATE artifacts SET path=? WHERE id=?').run(root+'/artifacts/'+artifact.artifact_id,artifact.artifact_id);
  const open=t.mock.method(fs,'openSync',()=>{throw new Error('only a fake descriptor seam may be used');});
  const read=t.mock.method(fs,'readSync',()=>{throw new Error('fixture bytes must not be read');});
  const exact={receiptId:receipt,artifactId:artifact.artifact_id,size:artifact.size,sha256:artifact.sha256};
  const code='w2_archive_platform_unsupported';
  const load=(ref=exact)=>journal.readW2Archive(f.db,job,ref,{at:now,
    reader:row=>readAnchoredOwnerArchive(row,{platform:'win32'})});
  assert.equal(load({...exact,receiptId:'different-fixture-receipt'}),null);
  assert.equal(load({...exact,artifactId:'art_different_fixture'}),null);
  assert.throws(()=>load(),{code});
  const headers=[], replies=[];
  const res={writeHead:(...args)=>headers.push(args),end:reply=>replies.push(reply)};
  const params=new URLSearchParams({id:exact.artifactId,w2_job:job,w2_receipt:receipt,
    w2_size:String(exact.size),w2_sha256:exact.sha256,w2_offset:'0'});
  const store={readW2Report(id,owner,ref){
    assert.equal(id,job);
    if(owner!=='fixture-owner') throw ownerAccessError('fixture owner access');
    return load(ref);
  }};
  const serve=(owner,parameters=params)=>serveW2ReportProjection({store,owner,method:'GET',parameters,res});
  assert.throws(()=>serve('other-fixture-owner'),error=>error.owner_access_unavailable===true);
  assert.throws(()=>serve('fixture-owner',new URLSearchParams({...Object.fromEntries(params),w2_receipt:'incorrect'})),
    error=>error.owner_access_unavailable===true);
  assert.equal(headers.length,0,'wrong owner or reference gets no platform detail');
  assert.equal(serve('fixture-owner'),true);
  assert.equal(headers[0][0],501);
  const refused=JSON.parse(replies[0]);
  assert.equal(refused.code,code);
  assert.match(refused.error,/anchored|descriptor/);
  assert(!refused.error.includes(root));
  const transport=t.mock.method(http,'request',(options,reply)=>{
    assert.equal(options.path,'/artifact?'+params);
    assert.equal(options.headers['x-owner-capability'],'fixture-owner');
    const request=new EventEmitter();
    request.end=()=>queueMicrotask(()=>{
      const response=Object.assign(new EventEmitter(),{statusCode:501,headers:{}});
      reply(response);
      response.emit('data',Buffer.from(replies[0]));
      response.emit('end');
    });
    return request;
  });
  const w2_return=journal.readW2Return(f.db,job,{at:now,reader:()=>body});
  await assert.rejects(readW2ReportViaOwner(async()=>({kind:'w2-owner-inbox',request_id:job,w2_return}),
    (route,options)=>adminRequest('/fixture-socket',route,options),job,'fixture-owner'),
    error=>error.code===code&&error.http_status===501&&error.message===refused.error&&!transient(error));
  assert.equal(transport.mock.callCount(),1,'no fallback transport or retry');
  assert.deepEqual(proveW2WakeArchive({w2WakeArtifactRead:()=>load()},{
    request_id:job,status:'finished',report:{receipt_id:receipt,workspace_evidence:{owner_report_artifact:artifact}},
  },{request_id:job,kind:'t3'},{}),{ok:false,reason:'inbox_only:'+code});
  assert.equal(open.mock.callCount(),0);
  assert.equal(read.mock.callCount(),0);
});

test('macOS archive reads prove the opened file and refuse links, swaps and second hard links',async t=>{
  const fs=(await import('node:fs')).default;
  const os=(await import('node:os')).default;
  const path=(await import('node:path')).default;
  const {readAnchoredOwnerArchive}=await import('../src/w2-artifact-retention.mjs');
  const base=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'w2-darwin-read-')));
  t.after(()=>fs.rmSync(base,{recursive:true,force:true}));
  const root=path.join(base,'workspace'), prior=process.env.DALAN_WORKSPACE_ROOT;
  process.env.DALAN_WORKSPACE_ROOT=root;
  t.after(()=>{if(prior===undefined)delete process.env.DALAN_WORKSPACE_ROOT;else process.env.DALAN_WORKSPACE_ROOT=prior;});
  const id=artifact.artifact_id, folder=path.join(root,'artifacts'), leaf=path.join(folder,id);
  const row={id,path:leaf,size:body.length};
  const reset=()=>{
    fs.rmSync(root,{recursive:true,force:true});fs.rmSync(path.join(base,'elsewhere'),{recursive:true,force:true});
    fs.mkdirSync(folder,{recursive:true});fs.writeFileSync(leaf,body);
  };
  const darwin=(options={})=>{
    try {return readAnchoredOwnerArchive(row,{platform:'darwin',...options});}
    catch {return null;}
  };

  reset();
  assert.deepEqual(darwin(),body,'a normal macOS read returns the exact bytes from the opened descriptor');

  reset();
  const outside=path.join(base,'elsewhere');
  fs.renameSync(folder,outside);fs.symlinkSync(outside,folder);
  assert.equal(darwin(),null,'an ancestor swapped to a link before the open is refused');

  reset();
  fs.rmSync(leaf);fs.writeFileSync(path.join(base,'target'),body);fs.symlinkSync(path.join(base,'target'),leaf);
  assert.equal(darwin(),null,'a leaf that is a link is refused');

  reset();
  fs.linkSync(leaf,path.join(base,'second-link'));
  assert.equal(darwin(),null,'a file that already has a second hard link is refused');
  fs.rmSync(path.join(base,'second-link'));

  reset();
  assert.equal(darwin({afterOpen:()=>fs.linkSync(leaf,path.join(base,'planted-link'))}),null,
    'a hard link planted during the check is caught by the final link count');
  fs.rmSync(path.join(base,'planted-link'));

  reset();
  assert.equal(darwin({afterOpen:()=>{fs.renameSync(leaf,path.join(base,'moved'));fs.writeFileSync(leaf,body);}}),null,
    'a leaf swapped after the open leaves a different inode at the confined path and is refused');

  reset();
  assert.equal(darwin({afterOpen:()=>{
    fs.renameSync(folder,path.join(base,'elsewhere'));fs.symlinkSync(path.join(base,'elsewhere'),folder);
  }}),null,'an ancestor swapped to a link during the check is refused');

  reset();
  assert.equal(darwin({afterOpen:()=>{fs.rmSync(leaf);fs.symlinkSync(path.join(base,'target'),leaf);}}),null,
    'a leaf swapped to a link after the open is refused at the leaf check');

  reset();
  fs.rmSync(leaf);(await import('node:child_process')).execFileSync('mkfifo',[leaf]);
  assert.equal(darwin(),null,'a FIFO leaf is refused without hanging');

  reset();
  fs.rmSync(root,{recursive:true,force:true});fs.writeFileSync(root,'not a directory');
  assert.equal(darwin(),null,'an ancestor that is not a directory is refused');
  fs.rmSync(root);

  reset();
  assert.deepEqual(darwin(),body,'the same tree reads again once nothing has changed');
  assert.throws(()=>readAnchoredOwnerArchive(row,{platform:'win32'}),{code:'w2_archive_platform_unsupported'},
    'a platform with neither reader keeps the typed refusal');
});
