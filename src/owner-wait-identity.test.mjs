import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {runInNewContext} from 'node:vm';
import {describeHostCheckObservations} from './delegated-result-fields.mjs';

test('the authenticated wait serializer joins original request and sealed receipt without inferred usage',()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const i=source.indexOf('function waitSummary('),j=source.indexOf('function notifyAttachedWaiter(',i);
  assert.ok(i>=0&&j>i);
  const request='req_owner_fixture',receipt='report_owner_fixture',exact='owner report ☕\r\n';
  const delegated_result={verification:{state:'not_run'},landing:{state:'not_requested'},obligations:[]};
  let row={status:'finished',report:{summary:'fixture',result:exact,receipt_id:receipt,outcome:'completed',delegated_result}};
  const context={store:{get:id=>{assert.equal(id,request);return row;},failureFields:()=>({}),continuingAttribution:()=>({selected_worker:'dot'})},
    PROVIDER_REFUSAL:'refused_by_provider',lifecycleAdvice:()=>[],artifactIdsFor:()=>[],request,
    hostCheckSummary:(id,report)=>{assert.equal(id,request);assert.equal(report,row.report);return {checks:[],checks_summary:'fixture checks'};}};
  const project=()=>runInNewContext(source.slice(i,j)+'\nwaitSummary(request)',context);
  const finished=project();
  assert.equal(finished.status,'finished');
  assert.equal(finished.request_id,request);
  assert.equal(finished.receipt_id,receipt);
  assert.equal(finished.report_result,exact);
  assert.equal(finished.delegated_result,delegated_result);
  assert.equal(finished.selected_worker,'dot');
  assert.equal(Object.hasOwn(finished,'observed_tokens'),false);
  assert.equal(finished.checks_summary,'fixture checks');   // a finished job says which owner checks ran
  delete row.report.delegated_result;
  assert.equal(Object.hasOwn(project(),'delegated_result'),false,'legacy finished report without the additive field');
  row={status:'cancelled'};
  const cancelled=project();
  assert.equal(cancelled.request_id,request);
  assert.equal(Object.hasOwn(cancelled,'receipt_id'),false);
  assert.equal(Object.hasOwn(cancelled,'delegated_result'),false);
  assert.equal(Object.hasOwn(cancelled,'checks_summary'),false);
});

test('wait check provenance uses the sealed diff and observed check input, not attempt or install metadata',()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const a=source.indexOf('function hostCheckSummary('),b=source.indexOf('function waitSummary(',a);
  assert.ok(a>=0&&b>a);
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE check_jobs (id TEXT,request_id TEXT,check_id TEXT,claim_id TEXT,status TEXT,started_at INTEGER);
      CREATE TABLE check_runs (id TEXT,phase TEXT,exit_code INTEGER,timed_out INTEGER,duration_ms INTEGER,diff_sha256 TEXT,evidence TEXT);`);
    const request='fixture-request',shown='a'.repeat(64),prior='b'.repeat(64);
    const job=db.prepare('INSERT INTO check_jobs VALUES (?,?,?,?,?,?)');
    const run=db.prepare('INSERT INTO check_runs VALUES (?,?,?,?,?,?,?)');
    const observed=input_diff_sha256=>JSON.stringify({input_phase:'check',input_diff_sha256});
    function seed(order,check,claim,phase,receipt,{id=request,exit=0,status='completed'}={}) {
      const key=String(order);
      job.run(key,id,check,claim,status,order);
      if(phase) run.run(key,phase,exit,0,100,shown,receipt);
    }
    seed(1,'profile','fixture-old-claim','check',observed(prior));
    seed(2,'profile','fixture-report-claim','check',observed(shown));
    seed(3,'setup','fixture-report-claim','install',JSON.stringify({input_phase:'install',input_diff_sha256:shown}));
    seed(4,'after-setup','fixture-report-claim','check',observed(null));
    seed(5,'not-started','fixture-report-claim',null,null,{status:'failed'});
    seed(6,'old-receipt','fixture-report-claim','check','malformed fixture');
    seed(7,'other-job','fixture-other-claim','check',observed(shown),{id:'other-fixture-request'});
    const snapshot={diff_sha256:shown,patch_artifact:{kind:'patch',sha256:shown}};
    const report={claim_id:'fixture-report-claim',workspace_evidence:snapshot};
    const project=()=>JSON.parse(JSON.stringify(runInNewContext(source.slice(a,b)+'\nhostCheckSummary(request,report)',{store:{db},request,report,describeHostCheckObservations})));
    const result=project();
    assert.deepEqual(result.checks.map(c=>[c.check_id,c.phase,c.diff_relation,c.claim_relation]),[
      ['profile','check','earlier','prior_claim'], ['profile','check','delivered','report_claim'],
      ['setup','install','unavailable','report_claim'], ['after-setup','check','unavailable','report_claim'],
      ['not-started',null,'unavailable','report_claim'], ['old-receipt','check','unavailable','report_claim'],
    ]);
    assert.match(result.checks_summary,/profile passed in 0\.1 s \(earlier diff; prior claim\)/);
    assert.match(result.checks_summary,/profile passed in 0\.1 s \(delivered diff\)/);
    assert.match(result.checks_summary,/setup install phase completed in 0\.1 s \(diff unavailable\)/);
    assert.doesNotMatch(JSON.stringify(result),/fixture-.*-claim|other-job/);
    report.workspace_evidence={diff_sha256:shown,patch_artifact:{kind:'upload',sha256:shown}};
    assert.ok(project().checks.every(c=>c.diff_relation==='unavailable'),'an upload is not a bridge-observed diff');
    report.workspace_evidence={...snapshot,patch_artifact:{kind:'patch',sha256:prior}};
    assert.ok(project().checks.every(c=>c.diff_relation==='unavailable'),'mismatched patch metadata is not proof');
  } finally {db.close();}
});
