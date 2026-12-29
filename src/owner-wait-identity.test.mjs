import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {EventEmitter} from 'node:events';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {handleFrame} from './mcp-stdio.mjs';
import {DatabaseSync} from 'node:sqlite';
import {runInNewContext} from 'node:vm';
import {buildTestSummary} from './build-test-summary.mjs';
import {implementationPatchNote} from './implementation-completion-words.mjs';
import {holdsWorkerWords,REPORT_NOTICE} from './owner-report-return.mjs';
import {requesterWaitDisposition} from './requester-result-view.mjs';
import {describeHostCheckObservations} from './delegated-result-fields.mjs';
import {attemptWork,migrateSameJobAttempts} from './same-job-attempts.mjs';

test('the authenticated wait serializer joins original request and sealed receipt without inferred usage',()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const i=source.indexOf('function waitSummary('),j=source.indexOf('function notifyAttachedWaiter(',i);
  assert.ok(i>=0&&j>i);
  const request='req_owner_fixture',receipt='report_owner_fixture',exact='owner report ☕\r\n';
  const delegated_result={verification:{state:'not_run'},landing:{state:'not_requested'},obligations:[]};
  let row={status:'finished',report:{summary:'fixture',result:exact,receipt_id:receipt,outcome:'completed',delegated_result}};
  let checking=false;
  const context={store:{get:id=>{assert.equal(id,request);return row;},verificationSettling:()=>checking,requesterResultStatus:(_id,status)=>checking&&status==='finished'?'checking':status,failureFields:()=>({}),continuingAttribution:()=>({selected_worker:'dot'}),ownerQuestionFields:()=>({})},
    verificationFields:()=>({}),requesterReadyLook:()=>({}),needsDecision:()=>false,missingPullRequest:()=>({}),requesterWaitDisposition,buildTestSummary,implementationPatchNote,PROVIDER_REFUSAL:'refused_by_provider',lifecycleAdvice:()=>[],artifactIdsFor:()=>[],artifactHostProjection:{},request,
    hostCheckSummary:(id,report)=>{assert.equal(id,request);assert.equal(report,row.report);return {checks:[],checks_summary:'fixture checks'};}};
  const project=()=>runInNewContext(source.slice(i,j)+'\nwaitSummary(request)',context);
  checking=true;
  const pending=project();
  assert.equal(pending.status,'checking');
  assert.equal(Object.hasOwn(pending,'report_result'),false);
  assert.equal(Object.hasOwn(pending,'test_summary'),false);
  checking=false;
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

test('a reminder of an open question is Dalan\'s own text; the question itself is marked as the worker\'s',()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const i=source.indexOf('function waitSummary('),j=source.indexOf('function notifyAttachedWaiter(',i);
  const context={store:{get:()=>({status:'claimed'}),verificationSettling:()=>false,failureFields:()=>({}),continuingAttribution:()=>({}),ownerQuestionFields:()=>({}),requesterResultStatus:(_id,status)=>status},
    requesterReadyLook:()=>({}),requesterWaitDisposition,buildTestSummary,implementationPatchNote,PROVIDER_REFUSAL:'refused_by_provider',REPORT_NOTICE,lifecycleAdvice:()=>[],artifactIdsFor:()=>[],artifactHostProjection:{}};
  const reply=body=>runInNewContext(source.slice(i,j)+'\nwaitSummary("job",attention)',{...context,attention:{body:JSON.stringify({epoch:1,owner_note_seq:0,...body})}});
  const reminder=reply({note:'Question q on job job has been waiting.',question_id:'q',question_reminder:true});
  assert.equal(reminder.blocker_text,'Question q on job job has been waiting.');
  assert.equal(holdsWorkerWords(reminder),false,JSON.stringify(reminder));
  const question=reply({note:'QUESTION: Which folder?',question_id:'q'});
  assert.equal(question.blocker_text_is,REPORT_NOTICE);
  assert.equal(holdsWorkerWords(question),true);
});

test('wait check provenance uses the sealed diff and observed check input, not attempt or install metadata',()=>{
  const source=readFileSync(new URL('./server.mjs',import.meta.url),'utf8');
  const a=source.indexOf('function hostCheckSummary('),b=source.indexOf('function waitSummary(',a);
  assert.ok(a>=0&&b>a);
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE check_jobs (id TEXT,request_id TEXT,check_id TEXT,claim_id TEXT,status TEXT,started_at INTEGER);
      CREATE TABLE check_runs (id TEXT,phase TEXT,exit_code INTEGER,timed_out INTEGER,duration_ms INTEGER,diff_sha256 TEXT,evidence TEXT);`);
    migrateSameJobAttempts(db);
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
    const project=()=>JSON.parse(JSON.stringify(runInNewContext(source.slice(a,b)+'\nhostCheckSummary(request,report)',{store:{db,attemptWork:job=>attemptWork(db,job)},request,report,describeHostCheckObservations})));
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

test('local MCP wait verifies the requested job and bounded owner receipt before rendering a report',async t=>{
  const request_id='req_owner_wait_fixture',receipt_id='report_123e4567-e89b-42d3-a456-426614174000';
  const exact='An inert owner report ☕\r\n'.repeat(1500);
  const result_cost='Cost: waited not reported; worked not reported; tokens not reported; allowance not reported.';
  const finished={status:'finished',request_id,receipt_id,owner_report_exact:true,report_summary:'fixture',report_result:exact,result_cost};
  const spawn=childProcess.spawn;
  let child,invocations=0;
  childProcess.spawn=(file,args)=>{
    assert.equal(file,process.execPath);
    assert.deepEqual(args.slice(1),['wait',request_id,'--timeout','1','--json']);
    invocations++;
    child=new EventEmitter();
    child.stdin=new EventEmitter(); child.stdin.end=()=>{};
    child.stdout=new EventEmitter(); child.stderr=new EventEmitter();
    child.kill=()=>{assert.fail('inert wait fixture must not kill a child');};
    return child;
  };
  syncBuiltinESMExports();
  t.after(()=>{childProcess.spawn=spawn;syncBuiltinESMExports();});
  const wait=async (reply,code,stderr)=>{
    const pending=handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',
      params:{name:'dalan_wait',arguments:{request_id,timeout_seconds:1}}});
    if(reply!==undefined)child.stdout.emit('data',JSON.stringify(reply)+'\n');
    if(stderr!==undefined)child.stderr.emit('data',JSON.stringify(stderr)+'\n');
    child.emit('close',code,null);
    return (await pending).result;
  };
  const done=await wait(finished,0);
  assert.equal(done.isError,undefined);
  assert.equal(done.structuredContent.request_id,request_id);
  assert.equal(done.structuredContent.receipt_id,receipt_id);
  assert.equal(done.structuredContent.result_cost,result_cost);
  assert.equal(done.structuredContent.report_result,exact,'qualified exact report exceeds the ordinary cap without truncation');

  const {request_id:_id,receipt_id:_receipt,...anonymous}=finished;
  const {receipt_id:_missing,...noReceipt}=finished;
  const {request_id:_missingJob,...noJob}=finished;
  for(const [label,reply,code,expected] of [
    ['anonymous report',anonymous,0,'wait_identity_mismatch'],
    ['no receipt',noReceipt,0,'wait_reply_invalid'],
    ['no job ID',noJob,0,'wait_identity_mismatch'],
    ['other job',{...finished,request_id:'req_different_fixture'},0,'wait_identity_mismatch'],
    ['typed receipt',{...finished,receipt_id:{id:receipt_id}},0,'wait_reply_invalid'],
    ['blank receipt',{...finished,receipt_id:'   '},0,'wait_reply_invalid'],
    ['malformed receipt',{...finished,receipt_id:receipt_id+'\n'},0,'wait_reply_invalid'],
    ['oversized receipt',{...finished,receipt_id:'a'.repeat(129)},0,'wait_reply_invalid'],
    ['nested foreign report',{...finished,report:{request_id:'req_different_fixture',result:'foreign fixture'}},0,'wait_reply_invalid'],
    ['finished body on timeout exit',finished,124,'wait_reply_invalid'],
    ['report on a timeout reply',{...finished,status:'timeout'},124,'wait_reply_invalid'],
  ]) {
    const denied=await wait(reply,code);
    assert.equal(denied.isError,true,label);
    assert.equal(denied.structuredContent.request_id,request_id,label);
    assert.equal(denied.structuredContent.code,expected,label);
    assert.equal(Object.hasOwn(denied.structuredContent,'receipt_id'),false,label);
    assert.doesNotMatch(JSON.stringify(denied),/An inert owner report|foreign fixture|req_different_fixture/u,label);
  }

  for(const [reply,code] of [
    [{status:'timeout'},124],
    [{status:'cancelled',request_id,cancelled_reason:'fixture cancelled'},4],
    [{status:'question',request_id,blocker_text:'Choose a fixture',report_summary:null},3],
  ]) {
    const received=await wait(reply,code);
    assert.equal(received.isError,undefined);
    assert.deepEqual(received.structuredContent,reply);
  }
  const diagnostic=await wait(undefined,1,{code:'fixture_wait_error',error:'cannot wait for this fixture'});
  assert.equal(diagnostic.isError,true);
  assert.equal(diagnostic.structuredContent.code,'fixture_wait_error');
  const contradicted=await wait(undefined,1,{status:'finished',report:{result:'untrusted fixture'}});
  assert.equal(contradicted.structuredContent.code,'wait_reply_invalid');
  assert.doesNotMatch(JSON.stringify(contradicted),/untrusted fixture/u);
  assert.equal(invocations,17,'one wait per frame, with no secondary process or action on refusal');
});
