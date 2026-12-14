import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from './store.mjs';
import { defaultPath } from './paths.mjs';
import { readPage } from './read-api.mjs';

test('operator sees exact first admission versus attempt-fenced starts, not replay forecasts or heartbeat', () => {
  const home=mkdtempSync(join(tmpdir(),'dalan-admission-'));
  const dir=defaultPath(home,'.local/share/dot-bridge');
  mkdirSync(dir,{recursive:true});
  const dbPath=join(dir,'bridge.db');
  let now=Date.now()-20*60_000;
  const nowISO=()=>new Date(now).toISOString();
  // Expiry requeues here only because the owner opted these workers into recovery without stop proof
  // (worker_recover_without_stop_proof); stop-unproved-hold-test.mjs covers the default hold.
  const store=new Store(dbPath,{now:()=>now});
  store.limits={...store.limits,workerRecoverWithoutStopProof:{dot:true}};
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
