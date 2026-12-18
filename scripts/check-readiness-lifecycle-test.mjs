#!/usr/bin/env node
// An early server exit must preserve the startup error instead of awaiting a spent exit event.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {admitImplementation, observeHostChecks} from '../src/check-readiness.mjs';
import {assignmentNamedCheck, normalizeOwnerCheck} from '../src/projects.mjs';

const scratch=path.join(os.homedir(),'.tmp');
fs.mkdirSync(scratch,{recursive:true});
const root=fs.mkdtempSync(path.join(scratch,'rd-'));
const preload=path.join(root,'startup-failure.mjs'),portFile=path.join(root,'requested-port');
try {
  fs.writeFileSync(preload,`import cp from 'node:child_process';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
const spawn=cp.spawn;
cp.spawn=function(command,args=[],options={}) {
  if(command===process.execPath&&args[0]==='src/server.mjs') {
    fs.writeFileSync(${JSON.stringify(portFile)},String(options.env?.DOT_BRIDGE_PORT));
    return spawn(command,['-e',"console.error('READINESS_STARTUP_FAILURE_CONTROL');process.exit(23)"],options);
  }
  return spawn(command,args,options);
};
syncBuiltinESMExports();\n`);
  for (const target of ['check-readiness-e2e.mjs','metadata-e2e.mjs']) {
  const result=spawnSync(process.execPath,['--import',preload,new URL('./'+target,import.meta.url).pathname],{
    env:{...process.env,TMPDIR:root},encoding:'utf8',timeout:15000,
  });
  assert.ifError(result.error);
  assert.equal(result.signal,null);
  assert.equal(result.status,1,`${target}: startup failure must exit normally with its original error, not an unsettled-await exit: ${result.stderr}`);
  assert.match(result.stderr,/READINESS_STARTUP_FAILURE_CONTROL/);
  assert.doesNotMatch(result.stderr,/unsettled top-level await/);
  assert.doesNotMatch(result.stderr,/SyntaxError/,'the injected child must fail deliberately, not from invalid control code');
  assert.equal(fs.readFileSync(portFile,'utf8'),'0',`${target}: child owns its ephemeral public port`);
  console.log(`PASS ${target} preserves early startup failure and requests a child-owned port`);
  }

  const readinessTask={execution_scope:'implementation',scope_paths:['.'],
    inputs:[{github_repo:'fixture/readiness',base_sha:'a'.repeat(40)}]};
  const approved=()=>null;
  const noInspection=()=>assert.fail('unavailable or out-of-scope readiness must not ask for authority or inspect the pin');
  const executable='fixture-static-readiness-binary';
  fs.writeFileSync(path.join(root,executable),'not executed by readiness', {mode:0o700});
  fs.symlinkSync(executable,path.join(root,'fixture-readiness-symlink'));
  const registered=binaries=>({default:{id:'default',prerequisites:{binaries}}});
  const observe=(specs,options={})=>observeHostChecks(readinessTask,{specs,binDirs:[root],refuse:approved,...options});
  const a=observe(registered([executable]));
  assert.deepEqual(a,{repository:'fixture/readiness',base_sha:'a'.repeat(40),scope:'repository_wide',
    execution:'host',test_result:'not_run',checks:[{check_id:'default',status:'prerequisites_observed'}],omitted_checks:0});
  assert.equal(observe(registered(['fixture-absent-binary'])).checks[0].status,'prerequisite_absent');
  assert.equal(observe(registered(['fixture-readiness-symlink'])).checks[0].status,'prerequisites_observed','a symlink to an executable (merged /usr) is present');
  fs.symlinkSync('fixture-missing-target',path.join(root,'fixture-broken-symlink'));
  assert.equal(observe(registered(['fixture-broken-symlink'])).checks[0].status,'prerequisite_absent','a broken symlink is absent');
  console.log('PASS exact static host prerequisites distinguish a regular executable, absence and resolved symlinks');

  for (const execution of ['worker','none']) {
    const seen=observe(registered([executable]),{execution,refuse:noInspection,readPinned:noInspection});
    assert.equal(seen.checks[0].status,'host_unavailable');
    assert.equal(seen.test_result,'not_run');
  }
  const narrow={...readinessTask,scope_paths:['src']};
  assert.equal(observeHostChecks(narrow,{specs:registered([executable]),refuse:noInspection,readPinned:noInspection})
    .checks[0].status,'not_observed');
  assert.throws(()=>admitImplementation(narrow),error=>error.message.startsWith('BLOCKED: no check can run: scope_paths') &&
    error.host_check_observation?.checks[0].status==='not_observed');
  assert.equal(observe(registered([executable]),{unobserved:'checkout_prepared_not_observed',refuse:noInspection}).checks[0].status,'not_observed');
  assert.deepEqual(observe(registered([executable]),{refuse:()=>'fictional internal policy diagnostic'}).checks,
    [{check_id:'default',status:'not_observed',reason:'host_policy_not_observed'}]);
  console.log('PASS host mode, scope, policy and prepared metadata never imply a check result');

  for (const [command,value] of [['readiness_argv',['fixture-command-not-to-run']],['install_argv',['fixture-command-not-to-run']],
    ['setup',{argv:['fixture-command-not-to-run']}],['companion',{argv:['fixture-command-not-to-run']}]]) {
    const spec={...registered([executable]).default,[command]:value};
    assert.deepEqual(observe({default:spec},{readPinned:noInspection}).checks,
      [{check_id:'default',status:'not_observed',reason:'setup_not_observed'}]);
  }
  const withNamed={...readinessTask,checks:['node scripts/fixture-test.mjs']};
  const namedSpec={id:'named/1',test_paths:['scripts/fixture-test.mjs'],prerequisites:{binaries:[executable]}};
  const withNamedPath=kind=>observeHostChecks(withNamed,{binDirs:[root],mirror:'fixture-pinned-mirror',refuse:approved,
    authorizeNamed:(repo,id,_spec,job)=>{
      assert.equal(repo,readinessTask.inputs[0].github_repo);assert.equal(id,'named/1');assert.equal(job,withNamed);
      return {spec:namedSpec};
    },readPinned:(mirror,sha,file)=>{
      assert.deepEqual([mirror,sha,file],['fixture-pinned-mirror',readinessTask.inputs[0].base_sha,'scripts/fixture-test.mjs']);
      return kind;
    }});
  assert.equal(withNamedPath('regular').checks[0].status,'prerequisites_observed');
  assert.equal(withNamedPath('unknown').checks[0].status,'not_observed');
  assert.equal(withNamedPath('regular').checks[1].status,'not_observed');
  console.log('PASS named checks require the exact pinned regular path and never run readiness or setup commands');

  // M-161: a named check inherits the owner default's setup, prepared dependencies and first-party build,
  // so it runs in the same prepared environment instead of failing as a plain test failure.
  const ownerDefault=normalizeOwnerCheck({argv:['npm','test'],dependencies:'prepared-npm',
    setup:{argv:['node','scripts/owner-setup.mjs'],inputs:['package-lock.json']},
    first_party_build:{argv:['node','scripts/build.mjs'],output_paths:['dist/bundle.js']}},'default');
  const inherited=assignmentNamedCheck(withNamed,'named/1',ownerDefault);
  assert.equal(inherited.dependencies,'prepared-npm');
  assert.deepEqual(inherited.setup,ownerDefault.setup);
  assert.deepEqual(inherited.first_party_build,ownerDefault.first_party_build);
  const plain=assignmentNamedCheck(withNamed,'named/1',normalizeOwnerCheck({argv:['npm','test']},'default'));
  assert.equal(plain.dependencies,null);
  assert.equal('setup' in plain,false);
  assert.equal('first_party_build' in plain,false);
  // R-025: the inherited setup passes the owner-check rule; a setup beside install_argv, or an invalid one, makes no named check.
  assert.equal(assignmentNamedCheck(withNamed,'named/1',{...ownerDefault,install_argv:['npm','ci']}),null,'setup and install_argv together');
  assert.equal(assignmentNamedCheck(withNamed,'named/1',{...ownerDefault,setup:{argv:['node','s.mjs'],inputs:['../escape']}}),null,'an invalid setup input');
    // R-024: M-250 keeps one strict rule for setup inputs ('./x' and 'a//b' are refused by the loader and the runtime alike); '.' names no file and is
  // refused too, and the refusal says the form an input takes.
  const withInputs=inputs=>normalizeOwnerCheck({argv:['npm','test'],setup:{argv:['node','s.mjs'],inputs}},'default');
  assert.deepEqual(withInputs(['package.json','a/b']).setup.inputs,['package.json','a/b']);
  // lb91-077: the refusal names setup.inputs and every input rejection (leading -, backslash, trailing /, absolute path too).
  for(const bad of [['.'],['./package.json'],['a//b'],['-x'],['a\\b'],['dir/'],['/etc/passwd']])
    assert.throws(()=>withInputs(bad),error=>error.code==='owner_check_invalid'&&/review setup\.inputs \(inputs must be .*written plainly, such as package-lock\.json: no leading -, no backslash, no trailing \/, no absolute path, no \.\/ prefix, no \/\/, no \. or \.\. segment\)/.test(error.message),JSON.stringify(bad));
  // lb91-077: a bad argv or an unknown setup key with valid inputs is not sent to fix the inputs.
  assert.throws(()=>normalizeOwnerCheck({argv:['npm','test'],setup:{argv:[],inputs:['package.json']}},'default'),
    error=>error.code==='owner_check_invalid'&&/review setup\.argv /.test(error.message)&&!/inputs must be/.test(error.message),'a bad setup argv');
  assert.throws(()=>normalizeOwnerCheck({argv:['npm','test'],setup:{argv:['node','s.mjs'],inputs:['package.json'],extra:1}},'default'),
    error=>error.code==='owner_check_invalid'&&/only the argv and inputs keys/.test(error.message)&&!/inputs must be/.test(error.message),'an unknown setup key');
  console.log('PASS named checks inherit owner default setup, dependencies and first_party_build');
} finally {fs.rmSync(root,{recursive:true,force:true});}
