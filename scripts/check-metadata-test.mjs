#!/usr/bin/env node
// Check metadata: prerequisites, readiness_argv and test links per ecosystem, and the regression-test rule.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { detectCheck, availableChecks, normalizeCheck, ownerCheck } from '../src/projects.mjs';
import { regressionTestRule, isTestScopePath, probePrerequisites, versionAtLeast } from '../src/check-readiness.mjs';
import { HOST_BUDGET_CEILINGS, runHostBudget } from '../src/host-budget.mjs';
import { Workspace as CheckWorkspace } from '../src/workspace.mjs';
import { attemptWork } from '../src/same-job-attempts.mjs';
import { withCheckBusy } from '../src/lifecycle.mjs';

const home=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-check-metadata-'));
process.env.DOT_BRIDGE_CHECKS_FILE=path.join(home,'none.json');
function fixture(files) { const dir=fs.mkdtempSync(path.join(home,'repo-'));for(const [f,t] of Object.entries(files)) fs.writeFileSync(path.join(dir,f),typeof t==='string'?t:JSON.stringify(t));return dir; }
const detect=files=>detectCheck('o/r',fixture(files));
try {
  await test('a malformed owner check reports the invalid definition', () => {
    const checksFile=path.join(home,'checks.json');
    process.env.DALAN_CHECKS_FILE=checksFile;
    try {
      fs.writeFileSync(checksFile,JSON.stringify({'fixture/repo':{checks:{broken:{argv:false}}}}),{mode:0o600});
      assert.equal(ownerCheck('fixture/repo','missing'),null);
      assert.throws(()=>ownerCheck('fixture/repo','broken'),/owner_check_invalid: check "broken" is invalid/);
    } finally { delete process.env.DALAN_CHECKS_FILE; }
  });
  await test('check validation distinguishes absent, null and malformed install commands', () => {
    assert.throws(()=>normalizeCheck(null,'fixture'),/invalid/);
    for(const install_argv of [false,'',[]]) assert.throws(()=>normalizeCheck({argv:['true'],install_argv},'fixture'),/invalid/);
    assert.equal(normalizeCheck({argv:['true'],install_argv:null},'fixture').install_argv,null);
  });

  await test('an occupied host slot records retryable without a failed check or a test receipt', async t => {
    const priorMode=process.env.NODE_ENV, priorWait=process.env.HOST_CHECK_BUSY_WAIT_MS;
    const child=new EventEmitter();
    child.stdin=Object.assign(new EventEmitter(),{write:()=>true,end:()=>{}});
    child.stdout=new EventEmitter();
    child.stderr=new EventEmitter();
    process.env.NODE_ENV='test';
    process.env.HOST_CHECK_BUSY_WAIT_MS='0';
    // The runner looks for npm beside Node. Where this file runs as a check itself, Node is mounted without it, so bring a pair.
    const priorExec=process.execPath, node=path.join(home,'toolchain/bin/node');
    fs.mkdirSync(path.join(home,'toolchain/lib/node_modules/npm'),{recursive:true});
    fs.mkdirSync(path.dirname(node),{recursive:true});
    fs.copyFileSync(priorExec,node);fs.chmodSync(node,0o755);
    process.execPath=node;
    const spawn=t.mock.method(childProcess,'spawn',file=>{
      assert.equal(file,'/usr/bin/systemd-run');
      return child;
    });
    syncBuiltinESMExports();
    t.after(()=>{
      process.execPath=priorExec;
      spawn.mock.restore();
      syncBuiltinESMExports();
      if(priorMode===undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV=priorMode;
      if(priorWait===undefined) delete process.env.HOST_CHECK_BUSY_WAIT_MS; else process.env.HOST_CHECK_BUSY_WAIT_MS=priorWait;
    });
    const work=runHostBudget({
      dir:home,enabled:true,budgets:HOST_BUDGET_CEILINGS,
      phases:[{name:'check',argv:['/usr/bin/true']}],
    });
    child.stderr.emit('data',Buffer.from('Failed to start transient service unit: Unit fixture.service was already loaded or has a fragment file'));
    child.emit('close',1,null);
    const hosted=await work;
    assert.equal(hosted.check_busy,true);
    assert.equal(hosted.stop.verified,false,'a contention message is not stop evidence');
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    db.exec(`CREATE TABLE check_jobs(id TEXT PRIMARY KEY,request_id TEXT,claim_id TEXT,check_id TEXT,status TEXT,error TEXT,finished_at TEXT,delegated_finish_facts TEXT);
      CREATE TABLE lifecycle_events(type TEXT,reason TEXT); CREATE TABLE check_runs(id TEXT);
      INSERT INTO check_jobs(id,request_id,claim_id,check_id,status) VALUES('fixture-check','fixture-request','fixture-claim','default','running');
      INSERT INTO lifecycle_events(type) VALUES('check_started');`);
    const store={db,transaction:fn=>{
      db.exec('BEGIN');
      try {const value=fn();db.exec('COMMIT');return value;}catch(error){db.exec('ROLLBACK');throw error;}
    },endCheckWait(){},lifecycle:(_request,type,_actor,reason)=>db.prepare("INSERT INTO lifecycle_events VALUES(?,?)").run(type,reason)};
    const receipt={requestId:'fixture-request',claimId:'fixture-claim',checkId:'default',checkRunId:'fixture-check'};
    const recordBusy=ids=>CheckWorkspace.prototype.recordHostBudgetBusy.call({store},hosted,ids);
    assert.throws(()=>recordBusy({...receipt,claimId:'stale-claim'}),/check_busy_receipt_not_current/);
    assert.equal(db.prepare('SELECT status FROM check_jobs').get().status,'running');
    const result=recordBusy(receipt);
    assert.deepEqual(recordBusy(receipt),result,'a replay of the same row does not add another terminal event');
    assert.equal(result.status,'busy');
    assert.equal(result.retryable,true);
    assert.equal(result.reason,'check_busy');
    assert.equal('exit_code' in result,false);
    assert.equal(db.prepare('SELECT status FROM check_jobs').get().status,'busy');
    assert.deepEqual(db.prepare('SELECT type,reason FROM lifecycle_events ORDER BY rowid').all().map(row=>({...row})),[
      {type:'check_started',reason:null},{type:'check_skipped',reason:'check_id=default;check_run_id=fixture-check;check_busy'},
    ]);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM check_runs').get().count,0);
    const row={status:'busy',check_run_id:'fixture-check'};
    assert.deepEqual(withCheckBusy(row),{...row,reason:'check_busy',retryable:true});
    const done={status:'completed',check_run_id:'fixture-done'};
    assert.equal(withCheckBusy(done),done);
  });

  await test('automatic finish defers busy and retries only the automatic run bound to this claim and diff', async t => {
    const db=new DatabaseSync(':memory:');
    t.after(()=>db.close());
    db.exec(`CREATE TABLE check_jobs(id TEXT PRIMARY KEY,request_id TEXT,claim_id TEXT,check_id TEXT,diff_sha256 TEXT,status TEXT,error TEXT,finished_at TEXT,started_at TEXT,delegated_finish_facts TEXT);
      CREATE TABLE check_runs(id TEXT,phase TEXT); CREATE TABLE lifecycle_events(id INTEGER PRIMARY KEY,request_id TEXT,claim_id TEXT,type TEXT,reason TEXT);`);
    const request='fixture-request',claim='fixture-claim',checkId='default',diff='fixture-diff';
    const store={db,transaction:fn=>fn(),assertClaim:()=>{},endCheckWait(){},
      lifecycle:(id,type,_actor,reason,{claim_id})=>db.prepare('INSERT INTO lifecycle_events(request_id,claim_id,type,reason) VALUES(?,?,?,?)').run(id,claim_id,type,reason),
      get:()=>({status:'claimed',execution:'host',assignment:{execution_scope:'implementation',inputs:[{github_repo:'fixture/repo'}]}}),
      assignmentMetadata(id){return this.get(id);},
    };
    const { checkBeforeFinish,recordHostBudgetBusy }=CheckWorkspace.prototype;
    const insert=(id,status='running',error=null,owner=claim)=>db.prepare("INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,error,started_at) VALUES(?,?,?,?,?,?,?,'fixture')").run(id,request,owner,checkId,diff,status,error);
    const direct=(id)=>recordHostBudgetBusy.call({store},{check_busy:true},{requestId:request,claimId:claim,checkId,checkRunId:id});
    const workspace=check=>({store,check,autoChecked:new Map(),activeChecks:new Set(),checkEffects:new Map(),
      ensure:()=>({dir:'/fixture',input:{github_repo:'fixture/repo'}}),
      diff:()=>({paths:['fixture.txt'],sha256:diff}),diffFilter:()=>null,diffScope:()=>null,finishCheckChoice:()=>checkId,workerCheckOperation:()=>undefined,
    });
    const finish=async(ws,options)=>checkBeforeFinish.call(ws,request,claim,'owner','dot',options);
    const expected=id=>({checks_pending:true,reason:'check_busy',retryable:true,check_run_id:id});
    let immediate=0;
    const strict=workspace(()=>{if(++immediate===1){insert('strict-busy');return direct('strict-busy');}return {status:'completed',check_run_id:'strict-next'};});
    assert.deepEqual(await finish(strict,{deferPending:false}),expected('strict-busy'));
    assert.deepEqual(await finish(strict,{deferPending:false}),{check_id:checkId,started:'strict-next'});
    assert.equal(immediate,2);

    let attempts=0,settled;
    const delayed=workspace(()=>{
      if(++attempts>1)return {status:'completed',check_run_id:'after-delay'};
      insert('delayed');
      delayed.activeChecks.add(request);
      delayed.checkEffects.set(request,new Promise(resolve=>{settled=resolve;}));
      return {status:'running',check_run_id:'delayed'};
    });
    assert.deepEqual(await finish(delayed,{deferPending:true,waitMs:0}),{checks_pending:true,check_run_id:'delayed'});
    const busy=direct('delayed');
    delayed.checkEffects.delete(request);delayed.activeChecks.delete(request);settled(busy);
    assert.deepEqual(await finish(delayed,{deferPending:true}),{check_id:checkId,started:'after-delay'});
    assert.equal(attempts,2);

    const settledBeforeRead=workspace(()=>{
      insert('settled');direct('settled');
      return {status:'running',check_run_id:'settled'};
    });
    assert.deepEqual(await finish(settledBeforeRead,{deferPending:true}),expected('settled'));

    let failed=0;
    const stale=workspace(()=>{failed++;insert('actual-failed','failed');return {status:'failed',check_run_id:'actual-failed'};});
    assert.deepEqual(await finish(stale,{deferPending:true}),{check_id:checkId,started:'actual-failed'});
    insert('manual-busy','busy','check_busy');insert('other-claim-busy','busy','check_busy','other-claim');
    assert.equal(await finish(stale,{deferPending:true}),null);
    assert.equal(failed,1,'neither a manual busy row nor one from another claim releases the failed automatic attempt');
  });

  await test('workspace results never advertise a busy row as evidence for the current diff', () => {
    const rows=[
      {check_run_id:'busy',status:'busy',diff_sha256:'current'},
      {check_run_id:'complete',status:'completed',diff_sha256:'current'},
    ];
    // No job here ever changed worker: the ledger reads find nothing.
    const db={prepare:sql=>({get:()=>undefined,all:()=>sql.includes('FROM check_jobs')?rows:[]})};
    const result=CheckWorkspace.prototype.result.call({
      store:{mayAct:()=>true,get:()=>({status:'claimed',assignment:{inputs:[{github_repo:'fixture/repo'}]}}),
        assignmentMetadata(id){return this.get(id);},
        assertClaim:()=>{},db,attemptWork:id=>attemptWork(db,id)},
      ensure:()=>({dir:'/fixture',input:{base_sha:'fixture-base'}}),diffFilter:()=>null,diffScope:()=>null,
      diff:()=>({patch:'',sha256:'current',bytes:0,omissions:[]}),availableChecksResponse:()=>({}),
    },'request','claim','owner');
    assert.deepEqual(result.checks.map(check=>[check.id,check.applies_to_current_diff,check.matches_current_diff,check.reason,check.retryable]),[
      ['busy',false,false,'check_busy',true],['complete',true,true,undefined,undefined],
    ]);
  });

  // npm: node runtime from engines, lockfile when npm ci is used, test paths from the script.
  let c=detect({'package.json':{scripts:{test:'node --test test/ scripts/a-e2e.mjs'},engines:{node:'>=22.5'}},'package-lock.json':'{}'});
  assert.deepEqual(c.prerequisites,{binaries:[],lockfile:'package-lock.json',runtime:'node>=22.5'});
  assert.deepEqual(c.test_paths,['test','scripts/a-e2e.mjs']);assert.equal(c.test_paths_reason,null);assert.equal(c.readiness_argv,null);
  c=detect({'package.json':{scripts:{test:'jest'}}});
  assert.deepEqual(c.prerequisites,{binaries:[],lockfile:null,runtime:null});
  assert.equal(c.test_paths,null);assert.match(c.test_paths_reason,/names no files or directories/);
  c=detect({'package.json':{scripts:{test:'vitest run --config ../x.js https://x.test/y.js'}}});assert.equal(c.test_paths,null,'flags values, parent paths and URLs are not test paths');
  // pnpm and yarn: manager binary plus its lockfile.
  c=detect({'package.json':{scripts:{test:'vitest'}},'pnpm-lock.yaml':''});assert.deepEqual(c.prerequisites,{binaries:['pnpm'],lockfile:'pnpm-lock.yaml',runtime:null});
  c=detect({'package.json':{scripts:{test:'jest'}},'yarn.lock':''});assert.deepEqual(c.prerequisites,{binaries:['yarn'],lockfile:'yarn.lock',runtime:null});
  // pytest: testpaths from pytest.ini or pyproject; unknown otherwise.
  c=detect({'pytest.ini':'[pytest]\ntestpaths = tests unit\n'});assert.deepEqual(c.prerequisites.binaries,['uv']);assert.deepEqual(c.test_paths,['tests','unit']);
  c=detect({'pyproject.toml':'[tool.pytest.ini_options]\ntestpaths = ["tests", "integration"]\n'});assert.deepEqual(c.test_paths,['tests','integration']);
  c=detect({'pyproject.toml':'[project]\nname="x"\n'});assert.equal(c.test_paths,null);assert.match(c.test_paths_reason,/no pytest testpaths/);
  // cargo, go, make.
  c=detect({'Cargo.toml':''});assert.deepEqual(c.prerequisites,{binaries:['cargo'],lockfile:null,runtime:null});assert.deepEqual(c.test_paths,['tests']);
  c=detect({'go.mod':'module x\n'});assert.deepEqual(c.prerequisites.binaries,['go']);assert.deepEqual(c.test_paths,['./...']);
  c=detect({Makefile:'test:\n\ttrue\n'});assert.deepEqual(c.prerequisites.binaries,['make']);assert.equal(c.test_paths,null);assert.match(c.test_paths_reason,/Makefile/);
  // Overrides: declared metadata is kept; undeclared stays unknown with a reason, never an empty list.
  c=detect({'.dot-bridge.json':{checks:{default:{argv:['make','ci'],prerequisites:{binaries:['make'],lockfile:true,runtime:'python>=3.11'},readiness_argv:['make','-n','ci'],test_paths:['./spec/','t']}}}});
  assert.deepEqual(c.prerequisites,{binaries:['make'],lockfile:true,runtime:'python>=3.11'});assert.deepEqual(c.readiness_argv,['make','-n','ci']);assert.deepEqual(c.test_paths,['spec','t']);
  c=detect({'.dot-bridge.json':{checks:{default:{argv:['true']}}}});
  assert.equal(c.prerequisites,null);assert.equal(c.prerequisites_reason,'not declared');assert.equal(c.test_paths,null);assert.equal(c.test_paths_reason,'not declared');
  c=detect({'.dot-bridge.json':{checks:{default:{argv:['true'],prerequisites:{}}}}});assert.equal(c.prerequisites,null,'an empty declaration is unknown');
  for(const bad of [{prerequisites:'x'},{prerequisites:{binaries:['a/b']}},{prerequisites:{binaries:'sh'}},{prerequisites:{lockfile:'../x'}},{prerequisites:{runtime:'node'}},{readiness_argv:[]},{readiness_argv:'x'},{test_paths:[]},{test_paths:['/abs']},{test_paths:['a/../b']},{test_paths:['not/in/argv.test.mjs']}])
    assert.throws(()=>availableChecks('o/r',fixture({'.dot-bridge.json':{checks:{default:{argv:['true'],...bad}}}})),/invalid/,JSON.stringify(bad));

  const basicCheck = { argv:['true'] };
  assert.equal(normalizeCheck({...basicCheck,dependencies:'prepared-npm'},'prepared').dependencies,'prepared-npm');
  assert.equal(normalizeCheck(basicCheck,'undeclared').dependencies,null);
  for (const [id,dependencies] of [['wrong-manager','pnpm'],['wrong-type',true]])
    assert.throws(()=>normalizeCheck({...basicCheck,dependencies},id),{message:`invalid dependencies ${id}`});

  // Named checks use a closed argv; flags, shell forms and noncanonical paths are not commands.
  const { namedCheckPath, assignmentNamedCheck } = await import('../src/projects.mjs');
  assert.equal(namedCheckPath('node scripts/a-test.mjs'), 'scripts/a-test.mjs');
  for (const bad of [
    'node --test scripts/a-test.mjs', 'node x.js;true', 'node x.js && true', 'node *.mjs',
    'node /a.mjs', 'node a/../b.mjs', 'node a.txt', 'node --version.js',
    'node a//b.mjs', 'node ./a.mjs', 'node  a.mjs', 'node a.mjs\n',
  ]) assert.equal(namedCheckPath(bad), null, bad);
  const namedDefault = { install_argv: ['npm','ci'], timeout_ms: 12345, output_bytes: 4096, prerequisites: {binaries:['node']} };
  const namedInput = { execution_scope: 'implementation', checks: ['node scripts/a-test.mjs'] };
  const named = assignmentNamedCheck(namedInput, 'named/1', namedDefault);
  assert.equal(named.id, 'named/1');
  assert.deepEqual(named.argv, ['node','scripts/a-test.mjs']);
  assert.deepEqual(named.test_paths, ['scripts/a-test.mjs']);
  assert.deepEqual(named.install_argv, namedDefault.install_argv);
  assert.equal(named.timeout_ms, namedDefault.timeout_ms);
  assert.equal(assignmentNamedCheck(namedInput, 'named/2', namedDefault), null);
  assert.equal(assignmentNamedCheck(namedInput, 'named/1', null), null);
  // R-025: a present-but-null setup/first_party_build is invalid, not silently dropped.
  assert.equal(assignmentNamedCheck(namedInput, 'named/1', { timeout_ms: 12345, output_bytes: 4096, setup: null }), null);
  assert.equal(assignmentNamedCheck(namedInput, 'named/1', { ...namedDefault, first_party_build: null }), null);
  const setupArgv = ['npm', 'ci'];
  const withSetup = assignmentNamedCheck(namedInput, 'named/1',
    { timeout_ms: 12345, output_bytes: 4096, setup: { argv: setupArgv, inputs: ['package-lock.json'] } });
  assert.notEqual(withSetup.setup.argv, setupArgv);
  withSetup.setup.argv.push('--ignore-scripts');
  assert.deepEqual(setupArgv, ['npm', 'ci']);
  // The named spec is independent of the default spec: mutating its inherited arrays/object must not touch the default.
  assert.notEqual(named.install_argv, namedDefault.install_argv);
  named.install_argv.push('--ignore-scripts');
  assert.deepEqual(namedDefault.install_argv, ['npm', 'ci']);
  assert.notEqual(named.prerequisites.binaries, namedDefault.prerequisites.binaries);
  named.prerequisites.binaries.push('git');
  assert.deepEqual(namedDefault.prerequisites.binaries, ['node']);
  const companion = { repo: 'owner/repo', path: 'decl.json', digest: 'a'.repeat(64) };
  const withCompanion = assignmentNamedCheck(namedInput, 'named/1', { timeout_ms: 12345, output_bytes: 4096, companion });
  assert.deepEqual(withCompanion.companion, companion);
  assert.notEqual(withCompanion.companion, companion);
  withCompanion.companion.path = 'other.json';
  assert.equal(companion.path, 'decl.json');
  const copyArgv = ['true'], copyInstall = ['npm', 'ci'], copyReadiness = ['true'];
  const copied = normalizeCheck({ argv: copyArgv, install_argv: copyInstall, readiness_argv: copyReadiness }, 'copy');
  assert.notEqual(copied.argv, copyArgv);
  assert.notEqual(copied.install_argv, copyInstall);
  assert.notEqual(copied.readiness_argv, copyReadiness);

  const { submissionNamedCheckPaths, validateNamedCheckTargets } = await import('../src/submission-policy.mjs');
  const { hostCheckAuthorization } = await import('../src/host-execution-policy.mjs');
  assert.deepEqual(submissionNamedCheckPaths(namedInput), ['scripts/a-test.mjs']);
  const failNamed = e => e.code==='invalid_named_check' && e.check_index===1;
  assert.throws(()=>submissionNamedCheckPaths({...namedInput,checks:['node --test x.js']}),failNamed);
  assert.throws(()=>submissionNamedCheckPaths(namedInput,{policyPaths:['scripts']}),failNamed);
  assert.throws(()=>submissionNamedCheckPaths({...namedInput,checks:Array(9).fill('node x.js')}),{code:'invalid_named_check'});
  assert.throws(()=>validateNamedCheckTargets(['scripts/a-test.mjs'],{files:[],regularFiles:[]},new Set()),failNamed);
  assert.throws(()=>validateNamedCheckTargets(['scripts/a-test.mjs'],{files:['scripts/a-test.mjs'],regularFiles:[]},new Set()),failNamed);
  assert.doesNotThrow(()=>validateNamedCheckTargets(['scripts/a-test.mjs'],{files:[],regularFiles:[]},new Set(['scripts/a-test.mjs'])));
  assert.match(hostCheckAuthorization('dalan-named-check-fixture/nonexistent','named/1',null,namedInput).refusal,
    /^host_check_not_allowlisted: allow \(repo, named\)/);

  // Each named check keeps its own refusal; a good check makes the aggregate runnable.
  const { summarizeCheckAvailability } = await import('../src/workspace.mjs');
  const namedSpecs = [
    ['named/1', { argv: ['node', 'scripts/first-test.mjs'], timeout_ms: 1000 }],
    ['named/2', { argv: ['node', 'scripts/second-test.mjs'], timeout_ms: 1000 }],
  ];
  const firstBlocked = 'fixture: the first test is excluded';
  const secondBlocked = 'fixture: the second test is excluded';
  const mixed = summarizeCheckAvailability([], namedSpecs, null, null, id => id === 'named/1' ? firstBlocked : null);
  assert.equal(mixed.runnable, true);
  assert.equal(mixed.reason, null);
  assert.match(mixed.namedDetails['named/1'], /not runnable: fixture: the first test is excluded/);
  assert.doesNotMatch(mixed.namedDetails['named/2'], /not runnable/);
  const both = summarizeCheckAvailability([], namedSpecs, null, null, id => id === 'named/1' ? firstBlocked : secondBlocked);
  assert.equal(both.runnable, false);
  assert.equal(both.reason, firstBlocked);
  assert.match(both.namedDetails['named/2'], /not runnable: fixture: the second test is excluded/);
  const owner = summarizeCheckAvailability(['default'], namedSpecs, null, null, () => firstBlocked);
  assert.equal(owner.runnable, true);
  assert.equal(owner.reason, null);

  const commonRefusal='fixture: host not ready';
  let probes=0;
  const blocked=summarizeCheckAvailability([],namedSpecs,commonRefusal,'missing fixture',()=>{
    probes++;
    throw Error('global host refusal must not probe named authorization');
  });
  assert.equal(probes,0);
  assert.equal(blocked.runnable,false);
  assert.equal(blocked.reason,commonRefusal);
  for(const [id] of namedSpecs) assert.ok(blocked.namedDetails[id].endsWith('(not runnable: '+commonRefusal+')'),id);

  const defaultMissing='named_check_default_missing: configure a default check before declaring checks';
  const noChecks='host_check_not_allowlisted: no permitted owner-configured check is runnable';
  for(const [reason,expected] of [[defaultMissing,defaultMissing],[null,noChecks]]) {
    assert.deepEqual(summarizeCheckAvailability([],[],null,reason,()=>{throw Error('no named checks to probe');}),
      {namedDetails:{},runnable:false,reason:expected});
  }

  // Exercise the public metadata method against a temporary checkout; this only
  // describes checks and never launches them or installs fixture dependencies.
  const { Workspace }=await import('../src/workspace.mjs');
  const checkDir=fixture({'.dot-bridge.json':{checks:{default:{argv:['node','scripts/first-test.mjs']}}}});
  const response=Workspace.prototype.availableChecksResponse.call({
    dependenciesUnsupported:()=>null,
    checkDetails:()=>({default:'fixture owner check'}),
  },{execution_scope:'implementation',inputs:[{github_repo:'dalan-named-check-fixture/nonexistent'}],
    scope_paths:['scripts/first-test.mjs','scripts/second-test.mjs'],
    checks:['node scripts/first-test.mjs','node scripts/second-test.mjs']}, checkDir);
  for(const [id,name] of [['named/1','first-test.mjs'],['named/2','second-test.mjs']]) {
    assert.ok(response.available_checks.includes(id),id);
    assert.ok(response.available_check_details[id].includes(name),id);
  }
  assert.equal(response.host_execution_available,false,'unregistered fixture repository cannot execute');
  assert.equal(typeof response.host_execution_unavailable_reason,'string');

  await test('owner check timeout follows the host wall ceiling', () => {
    const spec={argv:['true'],timeout_ms:1500000,host_budget:{...HOST_BUDGET_CEILINGS,wall_ms:1800000}};
    assert.equal(normalizeCheck(spec,'long').timeout_ms,1500000);
    assert.equal(normalizeCheck({...spec,timeout_ms:HOST_BUDGET_CEILINGS.wall_ms},'long').timeout_ms,HOST_BUDGET_CEILINGS.wall_ms);
    assert.throws(()=>normalizeCheck({...spec,timeout_ms:HOST_BUDGET_CEILINGS.wall_ms+1},'long'),/invalid timeout long/);
  });

  await test('one invalid owner budget is diagnosed by check and does not hide runnable siblings', () => {
    const checkHome=fs.mkdtempSync(path.join(home,'owner-catalog-'));
    const config=path.join(checkHome,'.config','dalan');
    fs.mkdirSync(config,{recursive:true});
    const checksFile=path.join(config,'checks.json'), savedHome=process.env.HOME, savedChecks=process.env.DALAN_CHECKS_FILE;
    process.env.HOME=checkHome;
    process.env.DALAN_CHECKS_FILE=checksFile;
    try {
      const repo='fixture/check-isolation';
      const budget={cpu_ms:120000,wall_ms:1000,memory_bytes:134217728,processes:16,disk_write_bytes:1048576,output_bytes:1024};
      const good={argv:['true'],host_budget:budget};
      const bad={argv:['node','--test','{test_files}'],test_path_globs:['*.test.mjs'],host_budget:{...budget,cpu_ms:3600000}};
      const write=checks=>fs.writeFileSync(checksFile,JSON.stringify({[repo]:{checks}}),{mode:0o600});
      write({default:good,lint:good,tests:bad});
      fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({
        version:1,checks:['default','lint','tests'].map(check_id=>({repo,check_id})),
      }),{mode:0o600});
      const dir=fixture({'.dot-bridge.json':{checks:{tests:good}},'example.test.mjs':''});
      const invalid=new Map();
      assert.deepEqual(availableChecks(repo,dir,invalid),['default','lint']);
      assert.match(invalid.get('tests').reason,/^owner_check_invalid: check "tests" is invalid; host_budget\.cpu_ms: expected 50\.\.1800000/);
      assert.doesNotMatch(invalid.get('tests').reason,/3600000|test_files/);
      assert.throws(()=>detectCheck(repo,dir,'tests'),{code:'owner_check_invalid'},'never fall back to the repository definition');
      assert.equal(hostCheckAuthorization(repo,'default').spec?.id,'default');
      assert.equal(hostCheckAuthorization(repo,'lint').spec?.id,'lint');
      assert.equal(hostCheckAuthorization(repo,'tests').refusal,invalid.get('tests').reason);
      const metadata=Workspace.prototype.availableChecksResponse.call({
        dependenciesUnsupported:()=>null,
        checkDetails:()=>({default:'fixture owner check',lint:'fixture lint'}),
      },{execution_scope:'implementation',inputs:[{github_repo:repo}],scope_paths:['.']},dir,'worker');
      assert.equal(metadata.available_check_errors.tests,invalid.get('tests').reason);
      assert.deepEqual(metadata.available_check_runnable.tests,{runnable:false,reason:'owner_check_invalid'});
      assert.equal(metadata.available_checks_error,undefined);
      assert.equal(Workspace.prototype.finishCheckChoice(repo,dir,['lib.mjs']),'default');
      assert.equal(Workspace.prototype.finishCheckChoice(repo,dir,['example.test.mjs']),'tests','report a refusal for the selected check, not a different test');

      write({default:{...good,host_budget:{...budget,cpu_ms:3600000}},lint:good});
      assert.deepEqual(availableChecks(repo,dir),['lint','tests'],'a broken default does not fall back to detection or remove other checks');
      assert.equal(Workspace.prototype.finishCheckChoice(repo,dir,['lib.mjs']),'default','an automatic default remains explicitly required');
      assert.match(hostCheckAuthorization(repo,'default').refusal,/owner_check_invalid: check "default".*host_budget\.cpu_ms/);
    } finally {
      if(savedHome===undefined) delete process.env.HOME; else process.env.HOME=savedHome;
      if(savedChecks===undefined) delete process.env.DALAN_CHECKS_FILE; else process.env.DALAN_CHECKS_FILE=savedChecks;
    }
  });

  await test('finish refuses a selected invalid check without substituting default', async () => {
    const checkHome=fs.mkdtempSync(path.join(home,'finish-invalid-'));
    const config=path.join(checkHome,'.config','dalan');
    fs.mkdirSync(config,{recursive:true});
    const checksFile=path.join(config,'checks.json'), savedHome=process.env.HOME, savedChecks=process.env.DALAN_CHECKS_FILE;
    process.env.HOME=checkHome; process.env.DALAN_CHECKS_FILE=checksFile;
    try {
      const repo='fixture/finish-invalid';
      const budget={cpu_ms:100,wall_ms:1000,memory_bytes:134217728,processes:16,disk_write_bytes:1048576,output_bytes:1024};
      const good={argv:['true'],host_budget:budget};
      const template={argv:['node','--test','{test_files}'],test_path_globs:['*.test.mjs'],host_budget:budget};
      const dir=fixture({'example.test.mjs':'','unmatched.test.mjs':'','README.md':''});
      const write=checks=>fs.writeFileSync(checksFile,JSON.stringify({[repo]:{checks}}),{mode:0o600});
      write({default:good,lint:good,tests:{...template,host_budget:{...budget,cpu_ms:0}}});
      fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({
        version:1,checks:['default','lint'].map(check_id=>({repo,check_id})),
      }),{mode:0o600});
      assert.equal(hostCheckAuthorization(repo,'lint').spec?.id,'lint');
      const early=hostCheckAuthorization(repo,'tests').refusal;
      assert.match(early,/^host_check_not_allowlisted:/);

      const calls=[],events=[];
      const input={github_repo:repo,base_sha:'a'.repeat(40)};
      const ws={
        store:{
          get:()=>({status:'claimed',execution:'host',assignment:{execution_scope:'implementation',inputs:[input]}}),
          assignmentMetadata(id){return this.get(id);},
          db:{prepare:()=>({get:()=>undefined})},
          transaction:fn=>fn(),
          assertClaim:()=>{},
          lifecycle:(_id,type,_actor,reason)=>events.push([type,reason]),
        },
        checkEffects:new Map(),activeChecks:new Set(),autoChecked:new Map(),
        ensure:()=>({dir,input}),diff:()=>({paths:['example.test.mjs'],sha256:'fixture-diff'}),
        diffFilter:()=>null,diffScope:()=>null,finishCheckChoice:Workspace.prototype.finishCheckChoice,workerCheckOperation:()=>undefined,
        check:(_id,_claim,_subject,id)=>{
          calls.push(id);
          return id==='tests'?{status:'capability_not_available',reason:early}:{status:'completed',check_run_id:'unexpected-default'};
        },
      };
      assert.equal(await Workspace.prototype.checkBeforeFinish.call(ws,'request','claim','owner'),null);
      assert.deepEqual(calls,['tests'],'an earlier allowlist refusal does not invite a substitute');
      assert.deepEqual(events,[['check_skipped','tests: '+early]]);

      // The valid-looking sibling cannot stand in for a rejected part of the owner's scope.
      const mixed={...template,test_path_globs:['example.test.mjs','[unsupported]']};
      write({default:good,lint:good,tests:mixed});
      const mixedInvalid=new Map();
      assert.equal(Workspace.prototype.finishCheckChoice(repo,dir,['unmatched.test.mjs'],mixedInvalid),'tests');
      assert.deepEqual(mixedInvalid.get('tests').test_path_globs,['example.test.mjs']);
      assert.equal(mixedInvalid.get('tests').unknown_test_scope,true);
      assert.equal(Workspace.prototype.finishCheckChoice(repo,dir,['README.md']),'default');
      calls.length=0;events.length=0;ws.autoChecked.clear();
      ws.diff=()=>({paths:['unmatched.test.mjs'],sha256:'fixture-mixed'});
      assert.equal(await Workspace.prototype.checkBeforeFinish.call(ws,'request','claim','owner'),null);
      assert.deepEqual(calls,['tests'],'the changed test must not silently run the default');
      assert.deepEqual(events,[['check_skipped','tests: '+early]]);
      ws.diff=()=>({paths:['example.test.mjs'],sha256:'fixture-diff'});

      for(const globs of [Array(17).fill('*.test.mjs'),['[unsupported]']]) {
        const malformed={...template,test_path_globs:globs};
        write({default:good,lint:good,tests:malformed});
        const invalid=new Map();
        assert.equal(Workspace.prototype.finishCheckChoice(repo,dir,['example.test.mjs'],invalid),'tests');
        assert.match(invalid.get('tests').reason,/^owner_check_invalid: check "tests" is invalid; review test_path_globs/);
        assert.deepEqual(invalid.get('tests').test_path_globs,[],'never use malformed or over-budget globs');
        assert.equal(Workspace.prototype.finishCheckChoice(repo,dir,['README.md']),'default');
        calls.length=0;events.length=0;ws.autoChecked.clear();
        assert.equal(await Workspace.prototype.checkBeforeFinish.call(ws,'request','claim','owner'),null);
        assert.deepEqual(calls,['tests']);
        assert.deepEqual(events,[['check_skipped','tests: '+early]]);
        write({default:good,lint:good,tests:malformed,'z-explicit':template});
        assert.equal(Workspace.prototype.finishCheckChoice(repo,dir,['example.test.mjs']),'z-explicit','unresolved metadata does not hide a valid explicit match');
      }
    } finally {
      if(savedHome===undefined) delete process.env.HOME; else process.env.HOME=savedHome;
      if(savedChecks===undefined) delete process.env.DALAN_CHECKS_FILE; else process.env.DALAN_CHECKS_FILE=savedChecks;
    }
  });

  // Regression-test rule: positives (refused).
  const impl=(expected_output,scope_paths)=>({execution_scope:'implementation',expected_output,scope_paths});
  for(const text of ['A patch with a regression test','Add regression tests.','patch + Regression-Test','Write a failing regression test first, then fix'])
    assert.match(regressionTestRule(impl(text,['src/a.js'])),/^regression_test_scope: /,text);
  assert.match(regressionTestRule(impl('regression test',['src/a.js','docs']),['tests']),/linked test paths: tests/);
  // Negatives (allowed): no ask, negated ask, other scope, a test path in scope.
  assert.equal(regressionTestRule(impl('A patch',['src/a.js'])),null);
  assert.equal(regressionTestRule(impl('a patch, do not add a regression test',['src/a.js'])),null);
  assert.equal(regressionTestRule(impl('without a regression test',['src/a.js'])),null);
  assert.equal(regressionTestRule({execution_scope:'read-only',expected_output:'regression test',scope_paths:['src/a.js']}),null);
  for(const p of ['test','tests/x.py','pkg/__tests__','spec/a.rb','src/a.test.ts','src/a.spec.js','pkg/a_test.go','pkg/test_a.py','scripts/x-test.mjs','scripts/x-e2e.mjs','./tests/'])
    assert.equal(regressionTestRule(impl('a regression test',['src/a.js',p])),null,p);
  for(const p of ['src/a.js','scripts/build.mjs','latest.js','docs/testing.md','src/contest/a.js']) assert.equal(isTestScopePath(p),false,p);
  // Linked paths: equal, inside, or an ancestor of the linked path; './...' (Go) admits any directory, never a plain source file.
  assert.equal(isTestScopePath('checks/unit/a.py',['checks/unit']),true);
  assert.equal(isTestScopePath('checks',['checks/unit']),true);
  assert.equal(isTestScopePath('.',['checks/unit']),true);
  assert.equal(isTestScopePath('src/a.go',['./...']),false);
  assert.equal(isTestScopePath('internal/foo',['./...']),true);
  assert.equal(isTestScopePath('internal/foo',null),false);
  assert.equal(regressionTestRule(impl('a regression test',['internal/foo/bar.go','internal/foo']),['./...']),null);
  // Colocated tests found in the tree at base_sha admit their directory; conventions match anywhere in a path.
  const tree=['cmd/app/main.go','internal/foo/bar.go','internal/foo/bar_test.go','internal/baz/baz.go','src/a.js','src/a.test.js','py/pkg/mod.py','py/pkg/mod_test.py','lib/x.spec.ts'];
  assert.equal(regressionTestRule(impl('a regression test',['internal/foo/bar.go','internal/foo']),null,tree),null,'go colocated');
  assert.equal(regressionTestRule(impl('a regression test',['src/a.js','src']),null,()=>tree),null,'js colocated, lazy tree');
  assert.equal(regressionTestRule(impl('a regression test',['py/pkg']),null,tree),null,'py *_test.py colocated');
  assert.equal(regressionTestRule(impl('a regression test',['lib']),null,tree),null,'*.spec.* colocated');
  assert.match(regressionTestRule(impl('a regression test',['internal/baz/baz.go','internal/baz']),null,tree),/^regression_test_scope/,'directory without tests');
  assert.match(regressionTestRule(impl('a regression test',['internal/foo/bar.go']),null,tree),/^regression_test_scope/,'a source file alone');
  for(const p of ['pkg/x_test.go','a/b/c.test.mjs','deep/x.spec.js','m/test_a.py','m/a_test.py','x/test/y.js','x/tests/y.js','x/__tests__/y.js','x/spec/y.rb']) assert.equal(isTestScopePath(p),true,p);
  assert.equal(isTestScopePath('src/a.go',null),false);

  // Probe against injected host facts.
  const bin=fs.mkdtempSync(path.join(home,'bin-'));fs.writeFileSync(path.join(bin,'tool'),'#!/bin/sh\n',{mode:0o755});fs.writeFileSync(path.join(bin,'plain'),'x',{mode:0o644});
  const spec=prerequisites=>({id:'default',prerequisites,prerequisites_reason:'not declared',readiness_argv:null});
  const probe=(prerequisites,extra={})=>probePrerequisites(spec(prerequisites),{mirror:home,sha:'a'.repeat(40),binDirs:[bin],nodeVersion:'24.1.0',...extra});
  assert.deepEqual(probe({binaries:['tool'],lockfile:null,runtime:'node>=24'}).unmet,[]);
  assert.match(probe({binaries:['tool','absent','plain'],lockfile:null,runtime:null}).unmet.join('|'),/binary absent not found.*\|binary plain not found/);
  assert.match(probe({binaries:null,lockfile:null,runtime:'node>=25'}).unmet[0],/node 24\.1\.0 is older than required >=25/);
  assert.deepEqual(probe({binaries:null,lockfile:null,runtime:'node>=24.1'}).unmet,[]);
  assert.equal(probe({binaries:null,lockfile:null,runtime:'python>=3.11'}).skipped[0].what,'runtime python>=3.11');
  assert.deepEqual(probe(null).skipped,[{what:'prerequisites of default',reason:'not declared'}]);
  assert.match(probe({binaries:null,lockfile:'x.lock',runtime:null}).unmet[0],/lockfile x\.lock missing/);
  assert.equal(versionAtLeast('24.0.0','24'),true);assert.equal(versionAtLeast('23.9','24'),false);assert.equal(versionAtLeast('24.10.0','24.9'),true);
  console.log('check-metadata-test: PASS');
} finally { fs.rmSync(home,{recursive:true,force:true}); }
