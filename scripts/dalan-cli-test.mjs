import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { followTarget } from '../src/follow-current.mjs';
import { requesterEvidenceOffer } from '../src/requester-evidence-offer.mjs';
import { defaultPath, ownerReceiptFile } from '../src/paths.mjs';

test('publication resolve checks its arguments before contacting the bridge', t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-cli-resolve-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const requestId='resolve_fixture', op=`${requestId}~1`;
  const receipts=path.join(defaultPath(home,'.local/share/dot-bridge'),'receipts');
  fs.mkdirSync(receipts,{recursive:true,mode:0o700});
  fs.writeFileSync(ownerReceiptFile(receipts,requestId),JSON.stringify({request_id:requestId,token:'fixture'}),{mode:0o600});
  const env={...process.env,HOME:home,DALAN_HOME:home};
  const run=(...rest)=>spawnSync(process.execPath,['bin/dalan.mjs','publication','resolve',op,'accept_observed',...rest],{env,encoding:'utf8'});
  for(const rest of [['--reason','checked','extra'],['--reason','first','--reason','second'],['--reason','checked','--unknown'],['--reason','--json'],['--reason','checked','--json','--json']]) {
    const output=run(...rest);
    assert.equal(output.status,1,output.stderr);
    assert.match(output.stderr,/usage: dalan publication show/,output.stderr);
  }
  const accepted=run('--reason','checked','--json');
  assert.equal(accepted.status,1,accepted.stderr);
  assert.doesNotMatch(accepted.stderr,/usage: dalan publication show/,accepted.stderr);
  assert.match(accepted.stderr,/cannot reach the bridge/,accepted.stderr);
});

test('dalan prints help and lists workers without a deprecation notice',()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-cli-'));
  try {
    for(const args of [['--help'],['worker','list','--json']]) {
      const run=spawnSync(process.execPath,['bin/dalan.mjs',...args],{env:{...process.env,HOME:home},encoding:'utf8'});
      assert.equal(run.status,0,run.stderr);
      assert.doesNotMatch(run.stderr,/deprecated/);
    }
  } finally {fs.rmSync(home,{recursive:true,force:true});}
});

test('CLI output does not contain the identity provider runtime warning',()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-cli-'));
  try {
    const result=spawnSync(process.execPath,['bin/dalan.mjs','worker','list','--json'],{encoding:'utf8',env:{...process.env,HOME:home}});
    assert.equal(result.status,0,result.stderr);
    assert.doesNotMatch(result.stdout+result.stderr,/oidc-provider WARNING: Unsupported runtime/);
  } finally { fs.rmSync(home,{recursive:true,force:true}); }
});

test('an existing broken install cannot silently fall back to the invoking CLI',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-follow-fixture-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const ownBin=path.join(home,'invoking.mjs'),current=path.join(home,'current');
  fs.writeFileSync(ownBin,'// inert fixture\n');
  const env={DALAN_HOME:home};
  const select=(argv=[],extra={})=>followTarget({ownBin,env:{...env,...extra},argv});
  assert.equal(select(),null,'a missing pointer is a bootstrap install');
  fs.symlinkSync(path.join(home,'missing'),current);
  assert.throws(()=>select(),{code:'DALAN_CURRENT_UNAVAILABLE'});
  assert.throws(()=>select(['status']),/dalan doctor --readiness/,'the refusal points to read-only diagnosis, not a different binary');
  for(const argv of [['--help'],['-h'],['help'],['--version'],['-v'],['doctor'],['service','status'],['setup']])
    assert.equal(select(argv),null,`repair command runs this copy despite the broken pointer: ${argv.join(' ')}`);
  for(const argv of [
    ['submit','--help'],['submit','-h'],['submit','--json','--help'],['submit','--json','-h'],
    ['submit','--brief','fixture text','-h'],['apply','--release','-h'],
    ['note','--help'],['answer','--help'],['tell','--help'],
    ['note','--json','-h'],['answer','--stdin','--json','-h'],['tell','--worker','fixture','-h'],
    ['tell','--work','-fixture-id','--help'],
  ]) {
    assert.equal(select(argv),null,`recognized command help works with a broken pointer: ${argv.join(' ')}`);
    const run=spawnSync(process.execPath,['bin/dalan.mjs',...argv],
      {env:{...process.env,DALAN_HOME:home,DALAN_FOLLOWED:'0',DALAN_NO_FOLLOW:'0'},encoding:'utf8'});
    assert.equal(run.status,0,run.stderr);
    assert.ok(run.stdout.includes(`Usage: dalan ${argv[0]} `),run.stdout);
    assert.equal(run.stderr,'');
  }
  for(const argv of [
    ['note','-fixture-id','text','--help'],['answer','-fixture-id','question','text','-h'],
    ['note','-fixture-id','-h'],['answer','-fixture-id','question','--help'],['tell','--work','-fixture-id','text','--help'],
    ['submit','--brief','-h'],['apply','--dir','-h'],['tell','--worker','-h'],
    ['unknown-command','--help'],
  ])
    assert.throws(()=>select(argv),{code:'DALAN_CURRENT_UNAVAILABLE'},`not a recognized help request: ${argv.join(' ')}`);
  // M-434: an explicit --home that names the selected home still follows its current pointer; only another home stays in this package.
  assert.throws(()=>select(['--home',home]),{code:'DALAN_CURRENT_UNAVAILABLE'},'--home naming the selected home follows current');
  assert.throws(()=>select([`--home=${home}`]),{code:'DALAN_CURRENT_UNAVAILABLE'},'--home=<selected home> follows current');
  assert.equal(select(['--home',path.join(home,'other')]),null,'a different explicit home keeps its existing semantics');
  assert.equal(select([`--home=${path.join(home,'other')}`]),null,'a different explicit home (= form) keeps its existing semantics');
  assert.equal(select([], {DALAN_FOLLOWED:'1'}),null,'the followed CLI does not recurse');
  assert.equal(select([], {DALAN_NO_FOLLOW:'1'}),null,'the explicit local CLI mode is unchanged');
  fs.unlinkSync(current);
  fs.mkdirSync(path.join(current,'bin'),{recursive:true});
  const target=path.join(current,'bin','dalan.mjs');
  fs.mkdirSync(target);
  assert.throws(()=>select(),{code:'DALAN_CURRENT_UNAVAILABLE'});
  fs.rmdirSync(target);
  fs.writeFileSync(target,'// inert installed CLI\n');
  assert.equal(select(),fs.realpathSync(target));
});

test('follow and correct-active pass single-dash IDs through as data, not options',async()=>{
  const handle='sg_'+'a'.repeat(22),prior='-fixture-prior',id='-fixture-next';
  const seen=[];
  const work=async (name,args)=>{
    seen.push([name,args.prior_request_id,args.assignment.request_id,args.assignment.brief]);
    return {structuredContent:{subagent_id:handle,request_id:id,prior_request_id:prior,withdraw_prior:true,require_active_prior:true}};
  };
  for(const correct of [false,true]) {
    const result=await requesterEvidenceOffer([handle,prior,'--request-id',id,'--brief','fixture text','--json'],{follow:!correct,correct,work});
    assert.equal(result.exitCode,0,JSON.stringify(result));
    assert.equal(result.value.request_id,id);
  }
  for(const invalid of [
    ['-short','--request-id',id,'--brief','fixture text'],
    [prior,'--request-id','--execution','--brief','fixture text'],
    [prior,'--request-id',id,'--brief','fixture text','--unknown-option'],
  ]) {
    const result=await requesterEvidenceOffer([handle,...invalid,'--json'],{follow:true,work});
    assert.equal(result.exitCode,2);
    assert.equal(result.value.request_certainty,'not_sent');
  }
  assert.deepEqual(seen,[
    ['dalan_work_follow',prior,id,'fixture text'],
    ['dalan_work_correct',prior,id,'fixture text'],
  ]);
});

test('dalan version flags print the package version',()=>{
  const pkg=JSON.parse(fs.readFileSync(new URL('../package.json',import.meta.url),'utf8'));
  for(const flag of ['--version','-v']) {
    const env={...process.env,DALAN_NO_FOLLOW:'1'};
    const run=spawnSync(process.execPath,['bin/dalan.mjs',flag],{encoding:'utf8',env});
    assert.equal(run.status,0,run.stderr);
    assert.equal(run.stdout.trim(),pkg.version);
    // The installed command runs from any directory, so the version must not depend on the working directory.
    const elsewhere=spawnSync(process.execPath,[path.resolve('bin/dalan.mjs'),flag],{cwd:os.tmpdir(),encoding:'utf8',env});
    assert.equal(elsewhere.status,0,elsewhere.stderr);
    assert.equal(elsewhere.stdout.trim(),pkg.version);
  }
});

test('dalan doctor on macOS names no Linux sandbox backend',()=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-cli-'));
  try {
    // Pretend to be macOS; the host executor's backends exist on Linux only.
    const preload=path.join(home,'darwin.cjs');
    fs.writeFileSync(preload,"Object.defineProperty(process,'platform',{value:'darwin'});\n");
    for(const args of [['doctor'],['doctor','--json']]) {
      const run=spawnSync(process.execPath,['-r',preload,path.resolve('bin/dalan.mjs'),...args],{encoding:'utf8',env:{...process.env,HOME:home}});
      assert.equal(run.status,0,run.stderr);
      assert.match(run.stdout,/unavailable on macOS: host checks are not available; jobs can still be delegated with --execution none \(no host checks\)/);
      assert.doesNotMatch(run.stdout,/linux-bwrap|bwrap-pasta/);
    }
  } finally { fs.rmSync(home,{recursive:true,force:true}); }
});

test('parsed command options do not reinterpret values as flags across command families',async()=>{
  const {parsedCommandOptions}=await import('../src/cli-options.mjs');
  const families=[
    ['submit',['--objective-key=--queue-anyway','--dry-run'],'--objective-key','--queue-anyway','--dry-run'],
    ['wake',['policy','--zone=--presence-required','--no-presence-required'],'--zone','--presence-required','--no-presence-required'],
    ['wake',['w24','record','installation','--evidence=--clarify','--json'],'--evidence','--clarify','--json'],
    ['inbox',['--installation=--mark-read','--all'],'--installation','--mark-read','--all'],
    ['approve',['fixture-job','--revision=--decline','--json'],'--revision','--decline','--json'],
    ['wait',['fixture-job','--producer-thread=--drained','--json'],'--producer-thread','--drained','--json'],
    ['tell',['--worker=--work','literal words','--json'],'--worker','--work','--json'],
    ...['accept','reject'].map(cmd=>[cmd,['fixture-job','--note=--actor-kind','--json'],'--note','--actor-kind','--json']),
  ];
  for(const [name,argv,key,value,realFlag] of families){
    const parsed=parsedCommandOptions(name,argv);
    assert.equal(parsed.value(key),value,name);
    assert.equal(parsed.has(value),false,name);
    assert.equal(parsed.has(realFlag),true,name);
  }
  const repeated=parsedCommandOptions('submit',['--tool=--use-tool','--tool','second','--use-tool','real']);
  assert.deepEqual(repeated.values('--tool'),['--use-tool','second']);
  assert.deepEqual(repeated.values('--use-tool'),['real']);
  assert.deepEqual(parsedCommandOptions('tell',['--worker=--work','message']).positionals,['message']);
});

test('parsed wake keeps evidence and zone data separate from control flags',async()=>{
  const source=fs.readFileSync(new URL('../src/wake-cli.mjs',import.meta.url),'utf8');
  const before=source.indexOf('export async function wakeCommand');
  const after=source.indexOf('const text=content',before);
  const fragment=source.slice(before,after).replace('export async function','async function');
  let tokenParser;
  try {({parsedCommandOptions:tokenParser}=await import('../src/cli-options.mjs'));} catch(error) {if(error.code!=='ERR_MODULE_NOT_FOUND')throw error;}
  const run=new Function('CAP_FLAGS','POLICY_USAGE','W24_USAGE','quietIntervals','parsedCommandOptions','requireWakeChange',fragment+'return wakeCommand;')(
    {'--max-per-chain':'chain'},'policy usage','w24 usage',()=>[],tokenParser,result=>result);
  const calls=[];
  const options={request:async(...args)=>{calls.push(args);return {ok:true};}};
  await run(['w24','record','installation','--evidence=--clarify','--json'],options);
  assert.deepEqual(calls.pop(),['/w2/wake/w24','POST',{part:'installation',evidence_ref:'--clarify'}]);
  await run(['policy','--zone=--presence-required','--no-presence-required'],options);
  assert.deepEqual(calls.pop(),['/w2/wake/policy','POST',{time_zone:'--presence-required',presence_required:false}]);
  await assert.rejects(run(['--clarify','on'],options),/usage:/);
  await assert.rejects(run(['on','--harness','--clarify'],options),{local_code:'missing_option_value'});
  assert.equal(calls.length,0);
});

test('parsed help and CLI scopes use option roles after validation',async()=>{
  const {resolveHelp}=await import('../src/cli-help.mjs');
  assert.equal(resolveHelp(['approve','fixture-job','--revision=--help']),null);
  assert.equal(resolveHelp(['approve','fixture-job','--revision','--help']),null);
  assert.equal(resolveHelp(['wake','w24','record','installation','--evidence=--help']),null);
  assert.equal(resolveHelp(['submit','--objective-key=--help']),null);
  assert.equal(resolveHelp(['wait','fixture-job','--producer-thread=--help']),null);
  assert.equal(resolveHelp(['inbox','--installation=--help']),null);
  assert.equal(resolveHelp(['accept','fixture-job','--note=--help']),null);
  assert.equal(resolveHelp(['approve','fixture-job','--revision','ordinary','--help'])?.code,0);
  const worker=fs.readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
  const range=(a,b)=>worker.slice(worker.indexOf(a),worker.indexOf(b,worker.indexOf(a)+a.length));
  for(const [a,b] of [
    ["case 'submit':","case 'get':"], ["async function inbox()","async function inboxNotice()"],
    ["case 'approve':","case 'grants':"], ["case 'wait':","case 'note':"], ["case 'tell':","case 'audit':"],
    ["case 'accept':","if(!json&&process.stdout.isTTY) { result=`Recorded"],
  ]) {
    const implementation=range(a,b);
    assert.ok(implementation.includes('parsedArgs'),a);
    assert.doesNotMatch(implementation,/\bargs\.(?:includes|indexOf|filter|flatMap)\(/,a);
  }
});
