import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from './store.mjs';
import { defaultPath } from './paths.mjs';
import { readPage } from './read-api.mjs';
import { DatabaseSync } from 'node:sqlite';
import { setupAdmissionAccuracy, recordSubmitAdmission, readAdmissionAccuracy } from './admission-accuracy.mjs';

test('operator sees exact first admission versus attempt-fenced starts, not replay forecasts or heartbeat', () => {
  const home=mkdtempSync(join(tmpdir(),'dalan-admission-'));
  const dir=defaultPath(home,'.local/share/dot-bridge');
  mkdirSync(dir,{recursive:true});
  const dbPath=join(dir,'bridge.db');
  let now=Date.now()-20*60_000;
  const nowISO=()=>new Date(now).toISOString();
  const store=new Store(dbPath,{now:()=>now});
  const owner='synthetic-owner', subject='synthetic-worker', none={mode:'none'};
  const storeForecast=store.admissionForQueuedRequest.bind(store);
  let suppliedForecast, calls=0;
  store.admissionForQueuedRequest=id=>{
    calls++;
    // Isolate the forecast inputs; the real submit transaction, claim/start events and CLI remain under test.
    return {...storeForecast(id),...suppliedForecast,at:nowISO()};
  };
  const input=request_id=>({schema_version:1,request_id,brief:'Synthetic private product brief',inputs:[],expected_output:'A test result',execution_scope:'read-only'});
  const submit=(id, capture=true)=>{const p=input(id); return store.submit(p,none,null,owner,false,null,'normal',null,p,null,undefined,null,
    'host',null,null,null,null,null,null,null,null,null,null,undefined,undefined,capture);};
  const forecast=(start,p50)=>{suppliedForecast={start,latency:{started:{p50_ms:p50,insufficient_history:p50===null}}};};
  const grant=id=>store.claim(id,'test',subject,8);
  const mark=(id,c)=>store.recordToolActivity(id,subject,'dot','read_file',{workspace:true,claimId:c.claim_id});
  const project=()=>readPage(dbPath,'admission-accuracy',{since:null,now}).admission_accuracy;
  try {
    forecast('now',null);
    submit('fixture_now_on_time');
    const a=grant('fixture_now_on_time');
    now+=5*60_000;
    mark('fixture_now_on_time',a);
    // An on-time label is inclusive at exactly five minutes; retries cannot rewrite it.
    const before=calls;
    forecast('queued',9999);
    assert.equal(submit('fixture_now_on_time').duplicate,true);
    assert.equal(calls,before);

    forecast('now',null);
    submit('fixture_now_late');
    now+=5*60_000+1;
    mark('fixture_now_late',grant('fixture_now_late'));

    submit('fixture_now_expired');
    now+=20_000;
    store.cancel('fixture_now_expired','expired');

    submit('fixture_now_no_start');
    const heartbeat=grant('fixture_now_no_start');
    now+=6*60_000;
    store.recordToolActivity('fixture_now_no_start',subject,'dot','heartbeat',{claimId:heartbeat.claim_id});

    forecast('queued',100);
    const q='fixture_queued_pair';
    assert.equal(submit(q).admission.latency.started.p50_ms,100);
    const old=store.claim(q,'test',subject,8,undefined,'dot',undefined,5);
    now+=40;
    store.abandon(q,{actor:'system',reason:'lease_expired'});
    now+=20;
    const live=grant(q);
    // A stale start after abandonment cannot establish the job's true first start.
    store.lifecycle(q,'work_started','system',null,old);
    now+=140;
    mark(q,live);
    mark(q,live);
    forecast('queued',900);
    assert.equal(submit(q).duplicate,true);

    forecast('queued',null);
    submit('fixture_queued_no_history');
    mark('fixture_queued_no_history',grant('fixture_queued_no_history'));
    submit('fixture_queued_censored');
    now+=20_000;
    store.cancel('fixture_queued_censored','expired');
    submit('fixture_queued_unknown');
    const unknown=grant('fixture_queued_unknown');
    store.finish('fixture_queued_unknown',unknown.claim_id,'completed','Synthetic report','Synthetic report',subject);
    submit('fixture_legacy',false);

    const r=project();
    assert.equal(r.cohort.n,9);
    assert.equal(r.missing_forecast,1);
    assert.deepEqual(r.start_now,{jobs:4,within_five_minutes:1,late_started:1,deadline_elapsed_without_observed_start:1,
      denominator:3,observation_pending:0,censored_before_five_minutes:1,unknown_start:0,fraction_within_five_minutes:1/3});
    assert.deepEqual(r.queued,{jobs:4,insufficient_forecast:3,observed_start:2,censored_start:1,unknown_start:1,observation_pending:0,
      paired_n:1,median_predicted_start_p50_ms:100,median_observed_start_ms:200,median_signed_error_ms:100});

    const result=execFileSync(process.execPath,['bin/dalan.mjs','admission-accuracy','--json','--since','all','--worker','dot'],
      {env:{...process.env,HOME:home,DALAN_HOME:home},encoding:'utf8'});
    assert.equal(JSON.parse(result).admission_accuracy.queued.paired_n,1);
    assert(!result.includes('Synthetic private product brief'));
    // A pre-upgrade read neither creates the missing table nor invents retrospective forecasts.
    store.db.exec('DROP TABLE submit_admission_evidence');
    assert.equal(project().missing_forecast,9);
    assert.equal(store.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='submit_admission_evidence'").get().n,0);
  } finally { store.db.close(); rmSync(home,{recursive:true,force:true}); }
});

test('forecast evidence survives an assignments rebuild, unknown start values cannot fail recording, median is centred, skewed starts count',()=>{
  const db=new DatabaseSync(':memory:');
  const base=Date.UTC(2026,0,1), iso=ms=>new Date(base+ms).toISOString();
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE assignments(request_id TEXT PRIMARY KEY,created_at TEXT,status TEXT,cancelled_at TEXT,target_worker TEXT);
    CREATE TABLE lifecycle_events(request_id TEXT,claim_id TEXT,epoch INTEGER,worker TEXT,type TEXT,at TEXT,outcome TEXT,source TEXT);
    CREATE TABLE submit_admission_evidence(
      request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
      at TEXT NOT NULL, start TEXT NOT NULL CHECK(start IN ('now','queued')),
      queued_start_p50_ms INTEGER CHECK(queued_start_p50_ms >= 0));`);
  const job=(id,startedMs)=>{
    db.prepare('INSERT INTO assignments(request_id,created_at,status,cancelled_at,target_worker) VALUES(?,?,?,?,?)').run(id,iso(0),'claimed',null,'dot');
    db.prepare('INSERT INTO lifecycle_events VALUES(?,?,?,?,?,?,?,?)').run(id,'c-'+id,1,'dot','claimed',iso(0),null,'live');
    if(startedMs!==null) db.prepare('INSERT INTO lifecycle_events VALUES(?,?,?,?,?,?,?,?)').run(id,'c-'+id,1,'dot','work_started',iso(startedMs),null,'live');
  };
  job('q1',200); job('q2',600); job('skew',5000); job('odd',100);
  db.prepare('INSERT INTO submit_admission_evidence VALUES(?,?,?,?)').run('q1',iso(0),'queued',100);
  // Upgrading an existing home must migrate the old CASCADE/CHECK table in place, keeping its rows.
  setupAdmissionAccuracy(db);
  const forecast=(start,p50,at=0)=>({at:iso(at),start,latency:{started:{p50_ms:p50,insufficient_history:p50===null}}});
  recordSubmitAdmission(db,'q2',forecast('queued',300));
  recordSubmitAdmission(db,'skew',forecast('now',null,10_000));
  // A start value this build does not know is evidence to record, not a reason to fail the submit.
  recordSubmitAdmission(db,'odd',forecast('later',null));
  const r=readAdmissionAccuracy(db,{since:null,now:base+3_600_000});
  assert.equal(r.missing_forecast,1);
  assert.equal(r.start_now.jobs,1);
  assert.equal(r.start_now.within_five_minutes,1); // started before the forecast stamp (skew): counted, clamped to 0
  assert.equal(r.queued.paired_n,2);
  assert.equal(r.queued.median_predicted_start_p50_ms,200);
  assert.equal(r.queued.median_observed_start_ms,400);
  assert.equal(r.queued.median_signed_error_ms,200);
  // A table-rebuild migration drops assignments; forecast evidence must not cascade away with it.
  db.exec('DROP TABLE assignments');
  assert.equal(db.prepare('SELECT count(*) n FROM submit_admission_evidence').get().n,4);
  db.close();
});

test('R-099 the evidence-table rebuild is atomic and a leftover _next table cannot stop startup',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE submit_admission_evidence(
      request_id TEXT PRIMARY KEY, at TEXT NOT NULL, start TEXT NOT NULL CHECK(start IN ('now','queued')),
      queued_start_p50_ms INTEGER CHECK(queued_start_p50_ms >= 0));
    INSERT INTO submit_admission_evidence VALUES('a','2026-01-01T00:00:00.000Z','queued',100);
    CREATE TABLE submit_admission_evidence_next(stale INTEGER);`);
  setupAdmissionAccuracy(db);
  assert.deepEqual(db.prepare('SELECT request_id,queued_start_p50_ms FROM submit_admission_evidence').all().map(r=>({...r})),[{request_id:'a',queued_start_p50_ms:100}]);
  assert.equal(db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='submit_admission_evidence_next'").get().n,0);
  assert.doesNotThrow(()=>db.prepare("INSERT INTO submit_admission_evidence(request_id,at,start,queued_start_p50_ms) VALUES('b','x','later',NULL)").run(),'the rebuilt table has no start CHECK');
  // A failure part-way keeps the old table and every row, and leaves no savepoint open.
  const bad=new DatabaseSync(':memory:');
  bad.exec(`CREATE TABLE submit_admission_evidence(
      request_id TEXT PRIMARY KEY, at TEXT NOT NULL, start TEXT NOT NULL CHECK(start IN ('now','queued')),
      queued_start_p50_ms INTEGER CHECK(queued_start_p50_ms >= 0));
    INSERT INTO submit_admission_evidence VALUES('a','t','queued',1);
    CREATE VIEW submit_admission_evidence_next AS SELECT 1 AS x;`);
  assert.throws(()=>setupAdmissionAccuracy(bad));
  assert.equal(bad.prepare('SELECT count(*) n FROM submit_admission_evidence').get().n,1);
  assert.equal(bad.isTransaction,false);
  db.close(); bad.close();
});

test('recovers forecasts left after a legacy migration dropped the old table',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec("CREATE TABLE submit_admission_evidence_next(request_id TEXT PRIMARY KEY, at TEXT NOT NULL, start TEXT NOT NULL, queued_start_p50_ms INTEGER)");
    db.prepare("INSERT INTO submit_admission_evidence_next VALUES(?,?,?,?)").run('fixture','2026-12-17T00:00:00Z','queued',123);
    setupAdmissionAccuracy(db);
    setupAdmissionAccuracy(db);
    assert.equal(db.prepare("SELECT queued_start_p50_ms FROM submit_admission_evidence WHERE request_id='fixture'").get()?.queued_start_p50_ms,123);
    assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE name='submit_admission_evidence_next'").get(),undefined);
  } finally { db.close(); }
});

test('admission record: backfill unknown, attempt row, owner/worker read, digest identity', async () => {
  const { readAdmissionRecord } = await import('./admission-accuracy.mjs');
  const { policyDigest } = await import('./submission-policy.mjs');
  const db=new DatabaseSync(':memory:');
  db.exec("CREATE TABLE assignments(request_id TEXT PRIMARY KEY, created_at TEXT, target_worker TEXT, status TEXT, cancelled_at TEXT)");
  db.prepare("INSERT INTO assignments(request_id,created_at,target_worker,status,cancelled_at) VALUES('old','2026-01-01T00:00:00Z','dot','queued',NULL)").run();
  setupAdmissionAccuracy(db); setupAdmissionAccuracy(db); // idempotent
  const backfilled=readAdmissionRecord(db,'old');
  assert.equal(backfilled.verdict,'unknown'); assert.equal(backfilled.scope_diff,null);
  assert.equal(backfilled.reasons[0].code,'unknown_pre_record');
  const digest=policyDigest({sensitive_paths:['a'],exceptions:[],sandbox_source_exemptions:[]});
  assert.equal(digest,policyDigest({sandbox_source_exemptions:[],exceptions:[],sensitive_paths:['a']}));
  assert.notEqual(digest,policyDigest({sensitive_paths:['a'],exceptions:[{id:'x'}],sandbox_source_exemptions:[]}));
  recordSubmitAdmission(db,'attempt1',null,{verdict:'reject',disposition:'not_stored',
    reasons:[{verdict:'reject',code:'sensitive_path',field:'scope_paths',message:'m',fix:'f'}],
    policy_version:1,policy_digest:digest,assignment_schema_version:2,evaluated_at:'2026-01-02T00:00:00Z',
    scope_diff:{requested:{scope_paths:['secret/x']},effective:{scope_paths:[],scope_excluded:['secret/x']},
      added:[],removed:['secret/x'],rewritten:[],unchanged_count:0,omitted:{requested:0,effective:0}}});
  const owner=readAdmissionRecord(db,'attempt1');
  assert.equal(owner.verdict,'reject'); assert.equal(owner.policy_digest,digest);
  assert.deepEqual(owner.scope_diff.removed,['secret/x']);
  const worker=readAdmissionRecord(db,'attempt1',{worker:true});
  assert.equal(worker.policy_digest,undefined); assert.equal(JSON.stringify(worker).includes('secret/x'),false);
  assert.throws(()=>recordSubmitAdmission(db,'attempt1',null,{verdict:'admissible',disposition:'stored',reasons:[]}));
});

test('an admission-record upgrade preserves the immutable original forecast', async () => {
  const { readAdmissionRecord } = await import('./admission-accuracy.mjs');
  const db=new DatabaseSync(':memory:');
  try {
    setupAdmissionAccuracy(db);
    const at='2026-12-18T01:00:00.000Z';
    const forecast={at,start:'queued',latency:{started:{p50_ms:120,insufficient_history:false}}};
    recordSubmitAdmission(db,'fixed',forecast);
    const changed={...forecast,at:'2026-12-18T02:00:00.000Z',start:'now'};
    assert.throws(()=>recordSubmitAdmission(db,'fixed',changed),{code:'admission_record_exists'});
    recordSubmitAdmission(db,'fixed',changed,{verdict:'admissible',disposition:'stored',reasons:[]});
    const recorded=db.prepare('SELECT at,start,queued_start_p50_ms FROM submit_admission_evidence WHERE request_id=?').get('fixed');
    assert.deepEqual({...recorded},{at,start:'queued',queued_start_p50_ms:120});
    assert.equal(readAdmissionRecord(db,'fixed').verdict,'admissible');
  } finally { db.close(); }
});

test('owner nonstored attempts cannot occupy or mutate the admitted evidence key; backfill is one-time',async()=>{
  const {readAdmissionRecord,recordNonstoredAdmission}=await import('./admission-accuracy.mjs');
  const db=new DatabaseSync(':memory:');
  try{
    db.exec('CREATE TABLE assignments(request_id TEXT PRIMARY KEY,created_at TEXT,target_worker TEXT)');
    db.prepare('INSERT INTO assignments(request_id,created_at,target_worker) VALUES(?,?,?)').run('legacy','2026-12-18T01:00:00.000Z','dot');
    setupAdmissionAccuracy(db);
    const id='corrected-attempt';
    const common={evaluated_at:'2026-12-18T02:00:00.000Z',policy_version:1,policy_digest:'sha256:'+'a'.repeat(64)};
    for(const verdict of ['clarify','reject','defer'])recordNonstoredAdmission(db,id,{...common,verdict,
      reasons:[{code:'missing_inputs',message:'never store the submitted fixture prose'}]});
    const condensed=db.prepare('SELECT * FROM submit_admission_attempts WHERE request_id=? ORDER BY rowid').all(id);
    assert.deepEqual(condensed.map(a=>a.verdict),['clarify','reject','defer']);
    assert.ok(condensed.every(a=>a.reason_codes==='["missing_inputs"]'));
    assert.ok(!JSON.stringify(condensed).includes('fixture prose'));
    assert.equal(readAdmissionRecord(db,id).verdict,'unknown');
    recordSubmitAdmission(db,id,{at:common.evaluated_at,start:'now'},{...common,verdict:'admissible',disposition:'stored'});
    assert.equal(readAdmissionRecord(db,id).policy_digest,common.policy_digest);
    assert.equal(readAdmissionRecord(db,id,{worker:true}).policy_digest,undefined);
    recordNonstoredAdmission(db,id,{...common,verdict:'reject',policy_digest:null});
    assert.equal(readAdmissionRecord(db,id).policy_digest,common.policy_digest);
    db.prepare('INSERT INTO assignments(request_id,created_at,target_worker) VALUES(?,?,?)').run('not-captured-after-upgrade',common.evaluated_at,'dot');
    setupAdmissionAccuracy(db);
    assert.equal(db.prepare('SELECT verdict FROM submit_admission_evidence WHERE request_id=?').get('not-captured-after-upgrade'),undefined);
    assert.equal(readAdmissionRecord(db,'legacy').verdict,'unknown');
  }finally{db.close();}
});

test('candidate Store admits the first witness atomically and replays it unchanged',async t=>{
  const {readAdmissionRecord}=await import('./admission-accuracy.mjs');
  const now=1_800_000_000_000;
  const store=new Store(':memory:',{now:()=>now}); t.after(()=>store.db.close());
  const payload={schema_version:1,request_id:'fixture-admission-candidate',brief:'Synthetic fixture',
    inputs:[],expected_output:'Synthetic evidence',execution_scope:'read-only'};
  const submit=(digest)=>{
    const args=[payload,{mode:'none'},null,'fixture-owner'];
    args[25]=true;
    args[34]={verdict:'admissible',disposition:'not_stored',policy_version:1,policy_digest:digest,
      assignment_schema_version:1,evaluated_at:new Date(now).toISOString(),
      scope_diff:{effective:{scope_paths:['allowed.md']},removed:['owner-only.md']}};
    return store.submit(...args);
  };
  assert.equal(submit('fixture-original-policy').duplicate,false);
  const original=readAdmissionRecord(store.db,payload.request_id);
  assert.equal(original.policy_digest,'fixture-original-policy');
  assert.equal(original.disposition,'stored');
  assert.equal(submit('fixture-retry-policy').duplicate,true);
  assert.deepEqual(readAdmissionRecord(store.db,payload.request_id),original);
  const worker=readAdmissionRecord(store.db,payload.request_id,{worker:true});
  assert.deepEqual(worker.effective_scope.scope_paths,['allowed.md']);
  assert.doesNotMatch(JSON.stringify(worker),/fixture-original-policy|owner-only/);
});
