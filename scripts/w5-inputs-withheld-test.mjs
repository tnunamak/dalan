#!/usr/bin/env node
// v3 W5.3 failure table (a missing prerequisite is never an apparent test failure): a worker check on a tree that lacks files the
// bridge withheld as sensitive cannot say whether the change works. It still runs, and its output and exit code stay as
// observations, but it cannot establish a full pass. Submit warns before bytes leave.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'inputs-withheld-'));
process.env.HOME=home;
process.env.DOT_BRIDGE_WORKSPACE_ROOT=path.join(home,'work');
const {hostCheckBlocker}=await import('../src/workspace.mjs');
const {checkRunOutcome,explainUnrunVerification}=await import('../src/delegated-result-fields.mjs');
const {messageFor}=await import('../src/destinations/t3.mjs');
const {legacyPromptFor}=await import('../src/destinations/resume.mjs');
const {ownerBuildRead}=await import('../src/owner-report-return.mjs');
const {buildTestSummary,completionFacts}=await import('../src/build-test-summary.mjs');
const {describeHostCheckObservations,withCheckOutcome}=await import('../src/delegated-result-fields.mjs');
const {checkOutcome,isTestFailureReason}=await import('../src/lifecycle.mjs');
const {workerCheckedDelivered,notRunFix,NOT_RUN_REASONS_WITH_FIXES}=await import('../src/forge-verification.mjs');
const {implementationSubmissionWarnings}=await import('../src/implementation-patch-guidance.mjs');

const ran=code=>[{error:null,stop:{verified:true},timedOut:false,cancelled:false},{name:'check',exit:{code},timedOut:false,cancelled:false}];
const row=(code,blocker)=>({status:blocker?'failed':'completed',phase:'check',exit_code:code,timed_out:0,stop_verified:1,...(blocker?{blocker,error:blocker}:{})});

test('a withheld input qualifies an observed exit without proving the delivered change', () => {
  const digest='a'.repeat(64), scope_excluded=[{path:'suite.env'}];
  for(const code of [1,0]) {
    const blocker=hostCheckBlocker(...ran(code),{},1);
    assert.equal(blocker,null,`exit ${code}`);
    const c={...row(code,blocker),check_id:'spec',diff_sha256:digest,stop_verified:true,
      evidence:{inputs_withheld:{count:1},input_phase:'check',input_diff_sha256:digest}};
    const job={assignment:{execution_scope:'implementation',scope_excluded},report:{outcome:'completed',
      delegated_result:{verification:{state:'not_run',reason:'owner_plan_not_recorded'}},
      workspace_evidence:{diff_sha256:digest,patch_artifact:{kind:'patch',sha256:digest},checks:[c]}}};
    const expected=`ran, exit ${code}; 1 file was held back: suite.env${code?'; the failure may come from that file':''}`;
    assert.equal(checkRunOutcome(c),'ran');
    assert.equal(withCheckOutcome(c).check_summary,expected.replace(': suite.env',''));
    Object.assign(job,{request_id:'fixture_result',status:'finished'});
    job.report.summary='Finished';
    const item={kind:'t3',id:'fixture_notice',request_id:job.request_id};
    function checkAudience() {
      for(const text of [messageFor(item,job),legacyPromptFor(item,job),buildTestSummary(job),ownerBuildRead(job).test_summary]) {
        assert.ok(text.includes(expected.replace(': suite.env','')));
        assert.doesNotMatch(text,/suite\.env/);
      }
      assert.ok(ownerBuildRead(job,{exactOwner:true}).test_summary.includes(expected));
    }
    checkAudience();
    assert.equal(completionFacts(job).tests,'unconfirmed');
    assert.equal(workerCheckedDelivered(job),false);
    assert.equal(checkOutcome(c,c)[0],'check_skipped');
    assert.equal(checkOutcome(c,{...c,evidence:JSON.stringify(c.evidence)})[0],'check_skipped');
    for(const delegated of [null,job.report.delegated_result])
      assert.ok(describeHostCheckObservations([c],delegated,{scope_excluded}).checks_summary.includes(expected));
    c.evidence.input_diff_sha256=null;
    checkAudience(); // an unbound exit after setup is still reported
    assert.equal(completionFacts(job).tests,'unconfirmed');
    c.evidence.input_diff_sha256=digest;
    delete c.evidence.inputs_withheld;
    assert.equal(workerCheckedDelivered(job),code===0);
    assert.equal(completionFacts(job).tests,code?'failed':'passed');
  }
  const old=row(1,'inputs_withheld');
  assert.equal(checkRunOutcome(old),'not_run');
  assert.equal(isTestFailureReason('check_id=c;check_run_id=x;blocker=inputs_withheld'),false);
});

test('nothing withheld: unchanged', () => {
  for(const args of [[{}],[{},0]]) {
    assert.equal(hostCheckBlocker(...ran(1),...args),null);
    assert.equal(hostCheckBlocker(...ran(0),...args),null);
  }
  assert.equal(checkRunOutcome(row(1)),'ran');
});

test('other stops keep their own reason when files are withheld', () => {
  const [hosted,check]=ran(1);
  assert.equal(hostCheckBlocker({...hosted,error:'budget exceeded: wall'},check,{},2),'budget exceeded: wall');
  assert.equal(hostCheckBlocker({...hosted,stop:{verified:false}},check,{},2),'host_stop_unverified');
  assert.equal(hostCheckBlocker(hosted,{...check,timedOut:true},{},2),null,'a timed-out run stays timed_out');
  assert.equal(hostCheckBlocker(hosted,null,{},2),null,'an install that fails is not a check');
  assert.equal(hostCheckBlocker(hosted,{...check,exit:{code:3}},{no_tests_exit_code:3},2),'no_tests_selected');
});

test('the typed reason and its fix reach the verification report', () => {
  assert.ok(NOT_RUN_REASONS_WITH_FIXES.includes('inputs_withheld'));
  const fix=notRunFix('inputs_withheld',{id:'r1',repo:'o/r'}).join(' ');
  assert.match(fix,/withheld/);assert.match(fix,/could not verify the full change/);assert.doesNotMatch(fix,/\{/);
  const verification=explainUnrunVerification({state:'not_run',reason:'owner_plan_not_recorded'},{execution:'host',checks:[{check_id:'verify',status:'failed',phase:'check',error:'inputs_withheld',finish_observation:1}]});
  assert.equal(verification.reason,'inputs_withheld');
  assert.equal(verification.checks[0].reason,'inputs_withheld');
});

test('submit warns, with a count, when files will be withheld from the worker', () => {
  const excluded=[{path:'a/.env',reason:'sensitive'},{path:'secrets/k.pem',reason:'sensitive'}];
  const warn=implementationSubmissionWarnings({execution_scope:'implementation',brief:'x',scope_excluded:excluded});
  assert.equal(warn.length,1);
  assert.equal(warn[0].code,'inputs_withheld');
  assert.match(warn[0].message,/2 /);assert.match(warn[0].message,/exit code/);
  assert.doesNotMatch(warn[0].message,/\.env|k\.pem/,'no withheld path in the warning');
  assert.deepEqual(implementationSubmissionWarnings({execution_scope:'implementation',brief:'x'}),[]);
  assert.deepEqual(implementationSubmissionWarnings({execution_scope:'implementation',brief:'x',scope_excluded:[]}),[]);
});

test('the warning says when the withheld path is a link, and how to include it', () => {
  const link={path:'docs/current.md',reason:'symlink (the workspace never follows symlinks)'}, secret={path:'a/.env',reason:'sensitive'};
  const message=(...scope_excluded)=>implementationSubmissionWarnings({execution_scope:'implementation',brief:'x',scope_excluded})[0].message;
  assert.match(message(link),/because Dalan never follows links\./);assert.doesNotMatch(message(link),/sensitive|docs\/current/);
  assert.match(message(link),/normal file in place of a link/);
  assert.match(message(link,secret),/^2 .*as sensitive or, for 1, because Dalan never follows links/);
  assert.match(message(secret),/as sensitive\./);assert.doesNotMatch(message(secret),/link/);
});

// One tracked link anywhere keeps workspace checks from proving a full pass.
test('this repository tracks no link', t => {
  const tree=spawnSync('git',['ls-files','-s'],{cwd:new URL('..',import.meta.url),encoding:'utf8',maxBuffer:1<<25});
  if(tree.status!==0) return t.skip('no Git checkout');
  assert.deepEqual(tree.stdout.split('\n').filter(line=>line.startsWith('120000')),[]);
});

process.on('exit',()=>fs.rmSync(home,{recursive:true,force:true}));

test('coverage gaps preserve a withheld exit without adding a test pass or failure',async()=>{
  const {withCheckCoverage}=await import('../src/check-coverage.mjs');
  const {withEvidence}=await import('../src/execution.mjs');
  const digest='c'.repeat(64), scope_excluded=[{path:'suite.env'}];
  for(const exit of [1,0,77]) {
    const saved=withCheckCoverage({...row(exit),check_id:'spec',diff_sha256:digest,
      evidence:{inputs_withheld:{count:1},input_phase:'check',input_diff_sha256:digest}},
      'SKIP #1/2: scripts/small.mjs\nSKIPPED CHECK #2/2 count=2: optional — unavailable\n');
    const check=withEvidence({...saved,evidence:JSON.stringify(saved.evidence)});
    const job={assignment:{execution_scope:'implementation',scope_excluded},report:{outcome:'completed',
      delegated_result:{verification:{state:'not_run',reason:'owner_plan_not_recorded'}},
      workspace_evidence:{diff_sha256:digest,patch_artifact:{kind:'patch',sha256:digest},checks:[check]}}};
    assert.equal(checkOutcome(saved,saved)[0],'check_skipped');
    assert.equal(checkRunOutcome(check),'ran');
    assert.equal(completionFacts(job).tests,'unconfirmed');
    assert.equal(workerCheckedDelivered(job),false);
    for(const text of [buildTestSummary(job),ownerBuildRead(job,{exactOwner:true}).test_summary,
      withCheckOutcome(check).check_summary,describeHostCheckObservations([check],null,{scope_excluded}).checks_summary]) {
      assert.ok(text.includes('ran, exit '+exit+'; 1 file was held back'),text);
      assert.match(text,/1 skipped segment.*2 skipped checks/);
    }
    assert.match(ownerBuildRead(job,{exactOwner:true}).test_summary,/small\.mjs.*optional/);
  }
});
