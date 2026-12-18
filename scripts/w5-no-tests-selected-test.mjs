#!/usr/bin/env node
// ACC-06b / v3 W5.3 failure table: a check that ran but selected no tests is not a test result. The owner declares the exit
// code that means "no tests selected" (no_tests_exit_code); the bridge never guesses it from output. Such a run settles as not
// run with reason no_tests_selected and its phase, keeps its observations, and never counts as a failed or passed test.
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'no-tests-'));
process.env.HOME=home;
process.env.DOT_BRIDGE_WORKSPACE_ROOT=path.join(home,'work');
const {normalizeCheck,normalizeOwnerCheck}=await import('../src/projects.mjs');
const {hostCheckBlocker,verificationHostedReason}=await import('../src/workspace.mjs');
const {checkRunOutcome}=await import('../src/delegated-result-fields.mjs');
const {isTestFailureReason}=await import('../src/lifecycle.mjs');

const argv=['/runtime/node','--test','./t.test.mjs'];
const ran=code=>({hosted:{error:null,stop:{verified:true},timedOut:false,cancelled:false},check:{name:'check',exit:{code},timedOut:false,cancelled:false}});

test('the owner may declare no_tests_exit_code from 1 to 124, and nothing else', () => {
  assert.equal(normalizeCheck({argv,no_tests_exit_code:3},'c').no_tests_exit_code,3);
  assert.equal('no_tests_exit_code' in normalizeCheck({argv},'c'),false,'undeclared: the spec is unchanged');
  for(const bad of [0,125,-1,2.5,'3',null]) assert.throws(()=>normalizeCheck({argv,no_tests_exit_code:bad},'c'),/invalid no_tests_exit_code/);
  assert.throws(()=>normalizeOwnerCheck({argv,no_tests_exit_code:0},'c'),/review no_tests_exit_code in owner configuration/);
});

test('a check phase that exits with the declared code selected no tests', () => {
  const spec={no_tests_exit_code:3};
  const {hosted,check}=ran(3);
  assert.equal(hostCheckBlocker(hosted,check,spec),'no_tests_selected');
  assert.equal(hostCheckBlocker(...Object.values(ran(1)),spec),null,'another failing exit is still a test failure');
  assert.equal(hostCheckBlocker(...Object.values(ran(0)),spec),null,'a pass is a pass');
  assert.equal(hostCheckBlocker(hosted,check,{}),null,'undeclared: exit 3 is an ordinary failure');
  assert.equal(hostCheckBlocker(hosted,null,spec),null,'an install that exits 3 is not affected');
  assert.equal(hostCheckBlocker(hosted,{...check,timedOut:true},spec),null,'a timed-out run is not "no tests"');
  assert.equal(hostCheckBlocker({...hosted,error:'budget exceeded: wall'},check,spec),'budget exceeded: wall','a budget stop keeps its own reason');
  assert.equal(hostCheckBlocker({...hosted,stop:{verified:false}},check,spec),'host_stop_unverified');
});

test('readers report no_tests_selected as not run, never as a failed or passed test', () => {
  const row={status:'failed',phase:'check',exit_code:3,timed_out:0,stop_verified:1,evidence:JSON.stringify({phase:'check',blocker:'no_tests_selected'})};
  assert.equal(checkRunOutcome({...row,blocker:'no_tests_selected'}),'not_run');
  assert.equal(checkRunOutcome(row),'not_run','the blocker in the receipt alone is enough');
  assert.equal(isTestFailureReason('check_id=c;check_run_id=x;blocker=no_tests_selected'),false,'not counted as a failed test');
  assert.equal(checkRunOutcome({status:'completed',phase:'check',exit_code:1,timed_out:0,stop_verified:1}),'ran','an ordinary failure still ran');
});

process.on('exit',()=>fs.rmSync(home,{recursive:true,force:true}));

// r091 W5: after a verified stop, a timeout or cancel of the owner check is its own typed not-run reason,
// never host unavailability and never a test failure.
test('a hosted verification timeout or cancel names its own reason', () => {
  const phase={name:'check',exit:{code:null}};
  assert.equal(verificationHostedReason({timedOut:true,cancelled:false,error:null},phase),'verification_timed_out');
  assert.equal(verificationHostedReason({timedOut:false,cancelled:true,error:null},phase),'verification_cancelled');
  assert.equal(verificationHostedReason({timedOut:false,cancelled:false,error:'boom'},phase),'host_execution_unavailable');
  assert.equal(verificationHostedReason({timedOut:false,cancelled:false,error:null},null),'host_execution_unavailable');
  assert.equal(verificationHostedReason({timedOut:false,cancelled:false,error:null},{name:'check',exit:{code:1}}),null,'an observed exit is the result');
});
