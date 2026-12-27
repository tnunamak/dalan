#!/usr/bin/env node
// v3 W5.3 failure table (a missing prerequisite is never an apparent test failure): a worker check on a tree that lacks files the
// bridge withheld as sensitive cannot say whether the change works. It still runs, and its output and exit code stay as
// observations, but it settles not_run with reason inputs_withheld, never failed or passed. Submit warns before bytes leave.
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
const {isTestFailureReason}=await import('../src/lifecycle.mjs');
const {notRunFix,NOT_RUN_REASONS_WITH_FIXES}=await import('../src/forge-verification.mjs');
const {implementationSubmissionWarnings}=await import('../src/implementation-patch-guidance.mjs');

const ran=code=>[{error:null,stop:{verified:true},timedOut:false,cancelled:false},{name:'check',exit:{code},timedOut:false,cancelled:false}];
const row=(code,blocker)=>({status:blocker?'failed':'completed',phase:'check',exit_code:code,timed_out:0,stop_verified:1,...(blocker?{blocker,error:blocker}:{})});

test('a check that ran on a tree with withheld files is not run, whatever its exit', () => {
  for(const code of [1,0]) {
    const blocker=hostCheckBlocker(...ran(code),{},2);
    assert.equal(blocker,'inputs_withheld',`exit ${code}`);
    assert.equal(checkRunOutcome(row(code,blocker)),'not_run');
    assert.equal(isTestFailureReason(`check_id=c;check_run_id=x;blocker=${blocker}`),false,'not counted as a failed test');
  }
  assert.equal(row(1,'inputs_withheld').exit_code,1,'the exit code stays as an observation');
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
  assert.match(fix,/withheld/);assert.match(fix,/could not test the change/);assert.doesNotMatch(fix,/\{/);
  const verification=explainUnrunVerification({state:'not_run',reason:'owner_plan_not_recorded'},{execution:'host',checks:[{check_id:'verify',status:'failed',phase:'check',error:'inputs_withheld',finish_observation:1}]});
  assert.equal(verification.reason,'inputs_withheld');
  assert.equal(verification.checks[0].reason,'inputs_withheld');
});

test('submit warns, with a count, when files will be withheld from the worker', () => {
  const excluded=[{path:'a/.env',reason:'sensitive'},{path:'secrets/k.pem',reason:'sensitive'}];
  const warn=implementationSubmissionWarnings({execution_scope:'implementation',brief:'x',scope_excluded:excluded});
  assert.equal(warn.length,1);
  assert.equal(warn[0].code,'inputs_withheld');
  assert.match(warn[0].message,/2 /);assert.match(warn[0].message,/inputs_withheld/);
  assert.doesNotMatch(warn[0].message,/\.env|k\.pem/,'no withheld path in the warning');
  assert.deepEqual(implementationSubmissionWarnings({execution_scope:'implementation',brief:'x'}),[]);
  assert.deepEqual(implementationSubmissionWarnings({execution_scope:'implementation',brief:'x',scope_excluded:[]}),[]);
});

test('the warning says when the withheld path is a link, and what brings the checks back', () => {
  const link={path:'docs/current.md',reason:'symlink (the workspace never follows symlinks)'}, secret={path:'a/.env',reason:'sensitive'};
  const message=(...scope_excluded)=>implementationSubmissionWarnings({execution_scope:'implementation',brief:'x',scope_excluded})[0].message;
  assert.match(message(link),/because Dalan never follows links\./);assert.doesNotMatch(message(link),/sensitive|docs\/current/);
  assert.match(message(link),/normal file in place of a link/);
  assert.match(message(link,secret),/^2 .*as sensitive or, for 1, because Dalan never follows links/);
  assert.match(message(secret),/as sensitive\./);assert.doesNotMatch(message(secret),/link/);
});

// One tracked link anywhere leaves every job on this repository without its checks on the owner's computer.
test('this repository tracks no link', t => {
  const tree=spawnSync('git',['ls-files','-s'],{cwd:new URL('..',import.meta.url),encoding:'utf8',maxBuffer:1<<25});
  if(tree.status!==0) return t.skip('no Git checkout');
  assert.deepEqual(tree.stdout.split('\n').filter(line=>line.startsWith('120000')),[]);
});

process.on('exit',()=>fs.rmSync(home,{recursive:true,force:true}));
