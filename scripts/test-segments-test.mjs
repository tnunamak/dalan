// Exercise the real runner in an isolated package, including child-process cleanup.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { killIfAlive } from '../src/test-support/process.mjs';

const scratch = path.join(os.homedir(), '.tmp');
await fs.mkdir(scratch, { recursive: true });
const root = await fs.realpath(await fs.mkdtemp(path.join(scratch, 'segment-runner-')));
const source = await fs.readFile(new URL('./test-segments.mjs', import.meta.url), 'utf8');
const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const node = quote(process.execPath);
const failures = [];

async function fixture(name, commands, extraEnv = {}) {
  const dir = path.join(root, name);
  await fs.mkdir(path.join(dir, 'scripts'), { recursive: true });
  await fs.writeFile(path.join(dir, 'scripts/test-segments.mjs'), source);
  await fs.writeFile(path.join(dir, 'scripts/test-segments.json'), JSON.stringify(commands));
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ scripts: { test: 'node scripts/test-segments.mjs' } }));
  const env = { ...process.env, ...extraEnv };
  delete env.npm_config_script_shell;
  const child = spawn(process.execPath, ['scripts/test-segments.mjs'], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const ended = once(child, 'close').then(([code, signal]) => ({ code, signal, output }));
  return { dir, child, ended };
}

async function waitForFile(file) {
  const end = Date.now() + 10000;
  while (Date.now() < end) {
    try { return await fs.readFile(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await delay(20);
  }
  throw new Error(`fixture did not become ready: ${file}`);
}

async function isRunning(pid) {
  try { process.kill(pid, 0); } catch (error) { if (error.code === 'ESRCH') return false; throw error; }
  // Linux may retain an orphan's zombie until init reaps it; a zombie cannot execute.
  if (process.platform === 'linux') {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8').catch(error => { if (error.code === 'ENOENT'||error.code==='ESRCH') return null; throw error; });
    return stat !== null && stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  }
  return true;
}

async function check(name, fn) {
  try { await fn(); console.log(`PASS runner: ${name}`); }
  catch (error) { failures.push(name); console.error(`FAIL runner: ${name}: ${error.stack}`); }
}

try {
  await check('a suite run from a git hook keeps fixture git writes out of the caller checkout, and fails when one lands there', async () => {
    const git = (cwd, ...args) => execFileSync('git', args, {cwd, encoding:'utf8', env:{...process.env, GIT_DIR:undefined, GIT_CONFIG_GLOBAL:'/dev/null'}}).trim();
    const identity = main => ['core.bare','user.name'].map(key => spawnSync('git',['config','--file',path.join(main,'.git/config'),'--get',key],{encoding:'utf8'}).stdout.trim());
    // The caller is a linked worktree, as when a pre-commit hook or `git rebase --exec` runs the suite: git exports GIT_DIR there.
    const caller = async name => {
      const main = path.join(root, `${name}-main`); await fs.mkdir(main);
      git(main, 'init', '-q'); git(main, '-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-q', '--allow-empty', '-m', 'base');
      git(main, 'worktree', 'add', '-q', '--detach', path.join(root, name));
      const gitDir = path.join(main, '.git/worktrees', name);
      return {main, env:{GIT_DIR:gitDir, GIT_INDEX_FILE:path.join(gitDir,'index'), GIT_PREFIX:''}};
    };
    // What 31 suite tests do for their fixture repositories. With GIT_DIR inherited, both commands would rewrite the caller's config.
    const fixtureWrites = `cd "$TMPDIR" && git init -q --bare fixture.git && git init -q work && git -C work config user.name Test`;
    const hook = await caller('hook-run');
    const clean = await (await fixture('hook-run', [fixtureWrites], hook.env)).ended;
    assert.equal(clean.code, 0, clean.output);
    assert.deepEqual(identity(hook.main), ['false', ''], 'a fixture write reached the caller config');
    // A test that runs git in the checkout itself is caught after the run, so it cannot land silently.
    const stray = await caller('stray-run');
    const caught = await (await fixture('stray-run', ['git config user.name Test'], stray.env)).ended;
    assert.equal(caught.code, 1, caught.output);
    assert.match(caught.output, /SUITE CHANGED THE CALLER REPOSITORY'S GIT CONFIG .*user\.name: null -> "Test"/);
  });
  await check('qualification executes exact original ordinals across isolated lanes and serial fallback', async () => {
    const {runTestQualification, runQualificationLane, validateQualificationReceipts} = await import('./test-segments.mjs?qualification-fixture');
    const {createHash} = await import('node:crypto');
    const repeat = node + " -e 'console.log(process.cwd())'";
    const manifestFor = async (label, serialExit) => {
      const segments = [repeat,repeat,repeat,`${node} -e 'process.exit(77)'`,`${node} -e 'process.exit(${serialExit})'`];
      const manifest = JSON.stringify(segments);
      const manifestHash = createHash('sha256').update(manifest).digest('hex');
      const roots = ['source','copy-a','copy-b','copy-c'].map(name=>path.join(root,label,name));
      const [sourceRoot,...copies] = roots;
      const git = (...args) => execFileSync('git',args,{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null'}}).trim();
      await fs.mkdir(path.join(sourceRoot,'scripts'),{recursive:true});
      await fs.writeFile(path.join(sourceRoot,'scripts/test-segments.json'),manifest);
      await fs.writeFile(path.join(sourceRoot,'scripts/test-segments.mjs'),source);
      await fs.writeFile(path.join(sourceRoot,'package.json'),JSON.stringify({scripts:{test:'node scripts/test-segments.mjs'}}));
      git('-C',sourceRoot,'init','-q');
      git('-C',sourceRoot,'add','.');
      git('-C',sourceRoot,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',
        '-c','commit.gpgsign=false','-c','core.hooksPath=/dev/null','commit','-qm','fixture');
      const commit = git('-C',sourceRoot,'rev-parse','HEAD');
      for (const checkout of copies) git('clone','-q','--',sourceRoot,checkout);
      const governor = {cgroup:'/fixture',cpu_max:'200000 100000',memory_max:'10240000',pids_max:'32'};
      const plan = {commit,manifest_sha256:manifestHash,baseline_sha256:'a'.repeat(64),
        expected:[[0,0],[0,0],[0,0],[77,0],[0,0]],governor,output_dir:path.join(root,label,'out'),
        lanes:[{root:copies[0],network:'loopback',ordinals:[1]},
          {root:copies[1],network:'loopback',ordinals:[2,4]},
          {root:copies[2],network:'host',ordinals:[3]}]};
      return {plan,options:{manifest,segments,sourceRoot:roots[0],observeGovernor:async()=>governor,
        runLane:spec=>runQualificationLane({...spec,network:'host'})},manifestHash};
    };
    const pass = await manifestFor('qualification-pass',0);
    const result = await runTestQualification(pass.plan,pass.options);
    assert.equal(result.ok,true,JSON.stringify(result.failures));
    assert.deepEqual(result.records.map(r=>[r.segment,r.exit_code]),[[1,0],[2,0],[3,0],[4,77],[5,0]]);
    assert.equal(result.records[0].command_sha256,result.records[1].command_sha256);
    assert.notEqual(result.records[0].run_id,result.records[1].run_id);
    assert.deepEqual(result.serial_ordinals,[5]);
    const combined = (await fs.readFile(path.join(pass.plan.output_dir,'segments.jsonl'),'utf8')).trim().split('\n').map(JSON.parse);
    assert.equal(validateQualificationReceipts(combined,[1,2,3,4,5],pass.options.segments,pass.manifestHash),result.run_id);
    assert.deepEqual(combined.map(r=>r.lane_run_id),result.records.map(r=>r.run_id));
    assert.equal(new Set(combined.map(r=>r.lane_run_id)).size,4);
    assert.throws(()=>validateQualificationReceipts([{...combined[0],wall_ms:-1}],[1],
      pass.options.segments,pass.manifestHash),/invalid timing/);
    assert((await fs.readFile(path.join(pass.plan.output_dir,'lane-1.log'),'utf8')).includes(pass.plan.lanes[0].root));
    assert((await fs.readFile(path.join(pass.plan.output_dir,'lane-2.log'),'utf8')).includes(pass.plan.lanes[1].root));
    assert.throws(()=>validateQualificationReceipts([],[1],pass.options.segments,pass.manifestHash),/missing or extra/);
    assert.throws(()=>validateQualificationReceipts(result.records.slice(0,2),[1],pass.options.segments,pass.manifestHash),/missing or extra/);
    assert.throws(()=>validateQualificationReceipts([result.records[1]],[1],pass.options.segments,pass.manifestHash),/unexpected or duplicate ordinal/);
    await assert.rejects(runTestQualification({...pass.plan,governor:{...pass.plan.governor,pids_max:'33'}},pass.options),/governor differs/);
    await assert.rejects(runTestQualification({...pass.plan,manifest_sha256:'0'.repeat(64)},pass.options),/manifest mismatch/);
    const sharedNetwork = pass.plan.lanes.map(lane=>({...lane,network:'host'}));
    await assert.rejects(runTestQualification({...pass.plan,lanes:sharedNetwork},pass.options),/one shared-network lane/);
    const mismatched = {...pass.plan,output_dir:path.join(root,'changed-skip'),
      expected:pass.plan.expected.map((row,i)=>i===3?[0,0]:row)};
    const differentResult = await runTestQualification(mismatched,pass.options);
    assert.equal(differentResult.ok,false);
    assert(differentResult.failures.includes('outcome differs from serial baseline at ordinal 4'));
    await assert.rejects(fs.access(path.join(mismatched.output_dir,'segments.jsonl')), {code:'ENOENT'});
    const dirtyCheckout = pass.plan.lanes[2].root;
    const dependency = path.join(dirtyCheckout,'node_modules');
    const alternate = path.join(root,'alternate-deps');
    await fs.mkdir(alternate);
    await fs.symlink(alternate,dependency);
    await assert.rejects(runTestQualification(pass.plan,pass.options),/dependencies differ/);
    await fs.unlink(dependency);
    await fs.appendFile(path.join(dirtyCheckout,'package.json'),' ');
    await assert.rejects(runTestQualification(pass.plan,pass.options),/checkout is dirty/);
    await assert.rejects(runTestQualification({...pass.plan,commit:'0'.repeat(40)},pass.options),/approved commit/);
    const failed = await manifestFor('qualification-fail',7);
    const failedResult = await runTestQualification(failed.plan,failed.options);
    assert.equal(failedResult.ok,false);
    assert.equal(failedResult.records.at(-1).exit_code,7);
    assert(failedResult.failures.includes('serial: lane failed'));
  });

  await check('an unreadable skip report fails only its segment and redacts the read error', async () => {
    const preload = path.join(root, 'unreadable-skip.cjs');
    await fs.writeFile(preload, `const f=require('node:fs'),p=f.promises,read=p.readFile.bind(p);let rejected=false;
p.readFile=async (file,...args)=>{if(!rejected&&require('node:path').basename(String(file))==='skips.jsonl'){rejected=true;throw Object.assign(new Error('PRIVATE_FIXTURE_PATH'),{code:'EIO'});} return read(file,...args);};
require('node:module').syncBuiltinESMExports();`);
    for (const [childCode, expected] of [[0,1],[7,7]]) {
      const f = await fixture('unreadable-skip-'+childCode, [`${node} -e 'process.exit(${childCode})'`,
        `${node} -e 'console.log("LATER_SEGMENT_RAN")'`], {NODE_OPTIONS:`--require=${preload}`});
      const result = await f.ended;
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /^LATER_SEGMENT_RAN$/m);
      assert.match(result.output, new RegExp('SEGMENT 1/2: FAIL exit='+expected));
      assert.match(result.output, /SEGMENT 2\/2: PASS/);
      assert.match(result.output, /unreadable skip report: EIO/);
      assert.doesNotMatch(result.output, /PRIVATE_FIXTURE_PATH/);
    }
  });
  if(process.platform==='linux') await check('process disappearance between existence and stat probes is stopped; permission failures remain errors',async()=>{
    const originalKill=process.kill,originalReadFile=fs.readFile;
    try {
      process.kill=(pid,signal)=>{assert.equal(pid,123);assert.equal(signal,0);};
      for(const code of ['ENOENT','ESRCH']) {
        fs.readFile=async file=>{assert.equal(file,'/proc/123/stat');throw Object.assign(new Error('synthetic proc read'),{code});};
        assert.equal(await isRunning(123),false,code);
      }
      fs.readFile=async()=>{throw Object.assign(new Error('synthetic denied proc read'),{code:'EACCES'});};
      await assert.rejects(isRunning(123),{code:'EACCES'});
    } finally {
      process.kill=originalKill;fs.readFile=originalReadFile;
    }
  });
  if(process.platform!=='linux')console.log('SKIP runner process-stat race: Linux /proc is required');
  await check('one host-check suffix is shared by segments and renewed for each suite', async () => {
    const command = `${node} -e 'console.log("UNIT_SUFFIX="+process.env.DALAN_HOST_CHECK_UNIT_SUFFIX)'`;
    const first = await fixture('unit-suffix-first', [command, command], {DALAN_HOST_CHECK_UNIT_SUFFIX:'inherited'});
    const second = await fixture('unit-suffix-second', [command]);
    const a = await first.ended, b = await second.ended;
    assert.equal(a.code, 0, a.output); assert.equal(b.code, 0, b.output);
    const suffixes = output => [...output.matchAll(/^UNIT_SUFFIX=(.+)$/gm)].map(match => match[1]);
    const names = suffixes(a.output), other = suffixes(b.output);
    assert.equal(names.length, 2); assert.equal(other.length, 1);
    assert.match(names[0], /^suite-[a-zA-Z0-9-]+$/);
    assert.equal(names[0], names[1], 'segments retain the same reservation');
    assert.notEqual(names[0], other[0], 'independent suites never inherit a shared reservation');
  });
  await check('setup lock directories are shared within a suite, isolated between suites, and removed on exit', async () => {
    const command = `${node} -e 'const fs=require("node:fs"),path=require("node:path"),dir=process.env.DALAN_SETUP_LOCK_DIR; fs.writeFileSync(path.join(dir,"probe"),"owned"); console.log("SETUP_LOCK_DIR="+dir)'`;
    const first = await fixture('setup-lock-first', [command, command], {DALAN_SETUP_LOCK_DIR:root});
    const second = await fixture('setup-lock-second', [command]);
    const a = await first.ended, b = await second.ended;
    assert.equal(a.code, 0, a.output); assert.equal(b.code, 0, b.output);
    const dirs = output => [...output.matchAll(/^SETUP_LOCK_DIR=(.+)$/gm)].map(match => match[1]);
    const names = dirs(a.output), other = dirs(b.output);
    assert.equal(names.length, 2); assert.equal(other.length, 1);
    assert(path.isAbsolute(names[0]));
    assert.equal(names[0], names[1], 'segments share one setup reservation');
    assert.notEqual(names[0], other[0], 'independent suites have separate setup reservations');
    assert.notEqual(names[0], root, 'an inherited override cannot join another suite');
    await assert.rejects(fs.stat(names[0]), {code:'ENOENT'});
    await assert.rejects(fs.stat(other[0]), {code:'ENOENT'});
    assert((await fs.stat(root)).isDirectory(), 'cleanup preserves the inherited directory');
  });
  await check('home, temporary files and npm cache are private to each suite', async () => {
    const command = `${node} -e 'const os=require("node:os"),fs=require("node:fs"),home=os.homedir(),tmp=os.tmpdir(); console.log("SUITE_STATE="+JSON.stringify({home,tmp,homeMode:fs.statSync(home).mode&511,tmpMode:fs.statSync(tmp).mode&511,fixtureTmp:process.env.DOT_BRIDGE_TEST_TMP,cache:process.env.npm_config_cache,corepack:process.env.COREPACK_HOME,xdgCache:process.env.XDG_CACHE_HOME??null,temp:process.env.TEMP,tmpAlias:process.env.TMP,xdg:process.env.XDG_CONFIG_HOME??null}))'`;
    const first = await fixture('suite-home-first', [command], {HOME:root,XDG_CONFIG_HOME:root,COREPACK_HOME:root,XDG_CACHE_HOME:root,TEMP:root,TMP:root});
    const second = await fixture('suite-home-second', [command], {HOME:root,XDG_CONFIG_HOME:root,COREPACK_HOME:root,XDG_CACHE_HOME:root,TEMP:root,TMP:root});
    const a = await first.ended, b = await second.ended;
    assert.equal(a.code, 0, a.output); assert.equal(b.code, 0, b.output);
    const state = output => JSON.parse(/^SUITE_STATE=(.+)$/m.exec(output)[1]);
    const x = state(a.output), y = state(b.output);
    assert.notEqual(x.home, root); assert.notEqual(x.home, y.home);
    assert.notEqual(x.tmp, y.tmp);
    assert.notEqual(x.corepack,y.corepack,'inherited mutable Corepack cache must be suite-owned');
    assert.notEqual(x.xdgCache,y.xdgCache);
    for (const state of [x, y]) {
      assert.equal(path.dirname(state.cache), state.tmp);
      assert.equal(path.dirname(state.corepack),state.tmp);assert.equal(path.dirname(state.xdgCache),state.tmp);
      assert.equal(state.temp,state.tmp);assert.equal(state.tmpAlias,state.tmp);
      assert.notEqual(state.corepack,root);assert.notEqual(state.xdgCache,root);
      assert.equal(state.fixtureTmp, state.tmp);
      assert.equal(state.homeMode, 0o700);
      assert.equal(state.tmpMode, 0o700);
      assert.equal(state.xdg, null, 'XDG defaults follow each fixture HOME');
      await assert.rejects(fs.stat(state.tmp), {code:'ENOENT'});
      await assert.rejects(fs.stat(state.home), {code:'ENOENT'});
    }
    assert((await fs.stat(root)).isDirectory(), 'caller home survives cleanup');
  });
  if (process.platform !== 'win32') await check('unsafe home scratch is refused before a segment runs', async () => {
    const target = path.join(root, 'scratch-target');
    await fs.mkdir(target, { mode: 0o700 });
    for (const kind of ['writable', 'symlink']) {
      const home = path.join(root, 'unsafe-home-' + kind);
      const scratch = path.join(home, '.tmp');
      await fs.mkdir(home, { mode: 0o700 });
      if (kind === 'writable') {
        await fs.mkdir(scratch);
        await fs.chmod(scratch, 0o777);
      } else {
        await fs.symlink(target, scratch, 'dir');
      }
      const f = await fixture('unsafe-scratch-' + kind, [`${node} -e 'console.log("UNSAFE_SEGMENT_RAN")'`], {HOME:home});
      const result = await f.ended;
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /unsafe suite home scratch directory/);
      assert.doesNotMatch(result.output, /^UNSAFE_SEGMENT_RAN$/m);
    }
  });

  await check('bootstrap failure removes roots allocated before setup completed', async () => {
    const record = path.join(root, 'bootstrap-root');
    const preload = path.join(root, 'bootstrap-failure.cjs');
    await fs.writeFile(preload, `const fs=require('node:fs'),p=fs.promises,m=p.mkdtemp.bind(p),mkdir=p.mkdir.bind(p);let allocated=false;p.mkdtemp=async(...args)=>{const dir=await m(...args);fs.writeFileSync(${JSON.stringify(record)},dir);allocated=true;return dir;};p.mkdir=(...args)=>allocated?Promise.reject(new Error('CONTROL_BOOTSTRAP_FAILURE')):mkdir(...args);require('node:module').syncBuiltinESMExports();`);
    let owned;
    try {
      const f = await fixture('bootstrap-failure', [`${node} -e 'throw Error("must not run")'`], {NODE_OPTIONS:`--require=${preload}`});
      const result = await f.ended;
      owned = (await fs.readFile(record,'utf8')).trim();
      assert.equal(result.code,1,result.output); assert.match(result.output,/CONTROL_BOOTSTRAP_FAILURE/);
      await assert.rejects(fs.stat(owned), {code:'ENOENT'});
    } finally { if(owned) await fs.rm(owned,{recursive:true,force:true}); }
  });
  await check('bootstrap waits for in-flight directory creation before removing roots', async () => {
    const tmp = path.join(root, 'bootstrap-race-tmp');
    const home = path.join(root, 'bootstrap-race-home');
    await fs.mkdir(tmp);
    await fs.mkdir(home);
    const preload = path.join(root, 'bootstrap-race.cjs');
    await fs.writeFile(preload, `const p = require('node:fs').promises;
const path = require('node:path');
const { setTimeout } = require('node:timers/promises');
const { mkdir, rm } = p;
let creating;
p.mkdir = (dir, options) => {
  if (path.basename(dir) === 'corepack') {
    creating = setTimeout(100).then(() => mkdir(dir, options));
    return creating;
  }
  if (path.basename(dir) === 'l') return Promise.reject(new Error('CONTROL_MKDIR_FAILURE'));
  return mkdir(dir, options);
};
p.rm = async (...args) => {
  if (creating) await rm(...args);
  await creating;
  if (!creating) await rm(...args);
};
require('node:module').syncBuiltinESMExports();`);
    const f = await fixture('bootstrap-race', [`${node} -e 'console.log("BOOTSTRAP_SEGMENT_RAN")'`],
      {HOME:home, TMPDIR:tmp, NODE_OPTIONS:`--require=${preload}`});
    const result = await f.ended;
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /CONTROL_MKDIR_FAILURE/);
    assert.deepEqual(await fs.readdir(tmp), []);
    assert.deepEqual(await fs.readdir(path.join(home, '.tmp')), []);
  });

  await check('real entry point reports both failures and still executes later commands', async () => {
    const f = await fixture('exits', [`${node} -e 'process.exit(7)'`, `${node} -e 'console.log("LATER_RAN")'`, `${node} -e 'process.exit(9)'`]);
    const result = await f.ended;
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /LATER_RAN/);
    assert.match(result.output, /=== SEGMENT 1\/3: .* ===/);
    assert.match(result.output, /=== SEGMENT 1\/3: FAIL exit=7 ===/);
    assert.match(result.output, /=== SEGMENT 2\/3: PASS ===/);
    assert.match(result.output, /=== SEGMENT 3\/3: FAIL exit=9 ===/);
    assert.match(result.output, /3 total, 1 passed, 2 failed/);
    assert.match(result.output, /FAIL #1\/3 exit=7/);
    assert.match(result.output, /FAIL #3\/3 exit=9/);
  });

  await check('segment lines carry wall-clock seconds and the slowest list is ordered slowest first', async () => {
    const preload = path.join(root, 'segment-clock.cjs');
    await fs.writeFile(preload, `
const childProcess = require('node:child_process');
const spawn = childProcess.spawn;
let now = 0;
Object.defineProperty(globalThis, 'performance', { value: { now: () => now } });
childProcess.spawn = (file, args, options) => {
  const child = spawn(file, args, options);
  const ticks = Number(args.at(-1).match(/^: (\\d+)$/)?.[1]);
  child.once('close', () => { now += ticks; });
  return child;
};
require('node:module').syncBuiltinESMExports();
`);
    const f = await fixture('timing', [': 300', ': 50', ': 150'], { NODE_OPTIONS: `--require=${preload}` });
    const result = await f.ended;
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /=== SEGMENT 1\/3: PASS === 0\.300s/);
    assert.match(result.output, /=== SEGMENT 2\/3: PASS === 0\.050s/);
    assert.match(result.output, /=== SEGMENT 3\/3: PASS === 0\.150s/);
    assert.match(result.output, /SLOWEST SEGMENTS:/);
    const slowest = result.output.slice(result.output.indexOf('SLOWEST SEGMENTS:'));
    assert.ok(slowest.indexOf('#1/3') < slowest.indexOf('#3/3') && slowest.indexOf('#3/3') < slowest.indexOf('#2/3'), slowest);
  });

  await check('a timed-out segment is stopped and the next command runs', async () => {
    const pidFile = path.join(root, 'timeout-pid');
    const program = 'require("node:fs").writeFileSync('+JSON.stringify(pidFile)+',String(process.pid));'+
      'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)';
    const f = await fixture('segment-timeout', [
      `${node} -e ${quote(program)}`, `${node} -e 'console.log("AFTER_SEGMENT_TIMEOUT")'`,
    ], {DALAN_TEST_SEGMENT_TIMEOUT_MS:'600'});
    const pid = Number(await waitForFile(pidFile));
    let timer;
    try {
      const outcome = await Promise.race([f.ended,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error('segment timeout never finished')),12000);
      })]);
      assert.equal(outcome.code,1,outcome.output);
      assert.match(outcome.output,/FAIL #1\/2 exit=124:.*segment timed out after 600ms/);
      assert.match(outcome.output,/AFTER_SEGMENT_TIMEOUT/);
      assert.equal(await isRunning(pid),false,'timed-out process survived');
    } finally {
      clearTimeout(timer);
      await killIfAlive(pid,'SIGKILL');
      f.child.kill('SIGTERM');
      await f.ended;
    }
  });

  await check('a segment spawn error is reported and does not skip the next command', async () => {
    const preload = path.join(root, 'spawn-error.cjs');
    await fs.writeFile(preload, `const cp=require('node:child_process'); const real=cp.spawn; cp.spawn=(file,args,options)=>args?.[1]==='INJECT_SPAWN_ERROR'?real('/nonexistent-segment-runner-shell',[],options):real(file,args,options); require('node:module').syncBuiltinESMExports();`);
    const f = await fixture('spawn-error', [`${node} -e 'console.log("FIRST_RAN")'`, 'INJECT_SPAWN_ERROR', `${node} -e 'console.log("AFTER_SPAWN_ERROR")'`], { NODE_OPTIONS: `--require=${preload}` });
    const result = await f.ended;
    assert.equal(result.code, 1, result.output);
    assert.match(result.output, /AFTER_SPAWN_ERROR/);
    assert.match(result.output, /3 total, 2 passed, 1 failed/);
    assert.match(result.output, /FAIL #2\/3.*ENOENT/);
  });

  await check('host journey exits are skips, never passes or failures', async () => {
    const hostJourney=spawnSync(process.execPath,[new URL('./require-host-checks.mjs',import.meta.url).pathname],{encoding:'utf8',env:{...process.env,HOME:root}});
    assert.equal(hostJourney.status,77,hostJourney.stderr);
    assert.match(hostJourney.stdout,/SKIP host executor journey/);
    const f = await fixture('skips', [`${node} -e 'process.exit(77)'`, `${node} -e 'console.log("STILL_RAN")'`, `${node} -e 'process.exit(8)'`]);
    const result=await f.ended;
    assert.equal(result.code,1,result.output);
    assert.match(result.output,/STILL_RAN/);
    assert.match(result.output,/3 total, 1 passed, 1 failed, 1 skipped/);
    assert.match(result.output,/SEGMENT 1\/3: SKIP/);
    assert.match(result.output,/SKIP #1\/3: /,'the final summary must name every skipped segment');
    assert(!result.output.includes('FAIL #1/3'));
    const allSkipped=await fixture('only-skips',[`${node} -e 'process.exit(77)'`]);
    const skipped=await allSkipped.ended;
    assert.equal(skipped.code,0,skipped.output);
    assert.match(skipped.output,/1 total, 0 passed, 0 failed, 1 skipped/);
  });

  await check('a segment that exits 0 after skipCheck is labelled PASS with its skipped checks, and the summary names each and counts a skipped group by its checks', async () => {
    const helper = quote(new URL('../src/test-support/skipped-check.mjs', import.meta.url).href);
    const skipper = `${node} --input-type=module -e ${quote(`import{skipCheck}from${helper};skipCheck('first check','fixtures absent');skipCheck('second group','fixtures absent',{count:22})`)}`;
    const f = await fixture('partial-skips', [skipper, `${node} -e 'console.log("PLAIN")'`, `${node} -e 'process.exit(77)'`]);
    const result = await f.ended;
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /^SKIP: first check — fixtures absent$/m);
    assert.match(result.output, /^SKIP: second group \(22 checks\) — fixtures absent$/m);
    assert.match(result.output, /=== SEGMENT 1\/3: PASS, 23 check\(s\) SKIPPED ===/);
    assert.match(result.output, /=== SEGMENT 2\/3: PASS ===/);
    assert.match(result.output, /=== SEGMENT 3\/3: SKIP ===/);
    assert.match(result.output, /3 total, 2 passed, 0 failed, 1 skipped, 23 checks skipped/);
    assert.match(result.output, /^SKIPPED CHECK #1\/3 count=1: first check — fixtures absent$/m);
    assert.match(result.output, /^SKIPPED CHECK #1\/3 count=22: second group \(22 checks\) — fixtures absent$/m);
    assert.match(result.output, /^SKIP #3\/3: /m);
  });

  for (const childExit of [0, 7, 77]) {
    await check('torn skip report fails but later segments run, child exit ' + childExit, async () => {
      const valid = JSON.stringify({name:'synthetic skipped group',reason:'synthetic fixture',count:2});
      const contents = valid + '\n' + '{"TORN_PRIVATE_MARKER":';
      const writer = `${node} -e ${quote(`require('node:fs').writeFileSync(process.env.DALAN_TEST_SKIP_REPORT,${JSON.stringify(contents)});process.exit(${childExit})`)}`;
      const later = `${node} -e 'console.log("AFTER_TORN_REPORT")'`;
      const f = await fixture('torn-skip-' + childExit, [writer, later]);
      const result = await f.ended;
      const expectedExit = childExit === 7 ? 7 : 1;
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /^AFTER_TORN_REPORT$/m);
      assert.match(result.output, /TEST SEGMENTS: 2 total, 1 passed, 1 failed, 0 skipped, 2 checks skipped/);
      const failure = result.output.split('\n').find(line => line.startsWith('FAIL #1/2 '));
      assert.ok(failure, result.output);
      assert.ok(failure.includes('exit=' + expectedExit), failure);
      assert.ok(failure.endsWith('(malformed skip report JSON at line(s): 2)'), failure);
      assert.match(result.output, /^SKIPPED CHECK #1\/2 count=2: synthetic skipped group — synthetic fixture$/m);
    });
  }

  await check('clean skip report preserves pass, grouped counts and a final line without newline', async () => {
    const contents = JSON.stringify({name:'first synthetic',reason:'fixture',count:2}) + '\n\n'
      + JSON.stringify({name:'last synthetic',reason:'fixture'});
    const writer = `${node} -e ${quote(`require('node:fs').writeFileSync(process.env.DALAN_TEST_SKIP_REPORT,${JSON.stringify(contents)})`)}`;
    const f = await fixture('clean-skip-report', [writer]);
    const result = await f.ended;
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /TEST SEGMENTS: 1 total, 1 passed, 0 failed, 0 skipped, 3 checks skipped/);
    assert.match(result.output, /^SKIPPED CHECK #1\/1 count=2: first synthetic — fixture$/m);
    assert.match(result.output, /^SKIPPED CHECK #1\/1 count=1: last synthetic — fixture$/m);
    assert.ok(!result.output.includes('malformed skip report'));
  });

  if (process.platform === 'linux') await check('normal shell exit retains suite roots if its process group does not stop', async () => {
    const rootsFile = path.join(root, 'normal-exit-roots.json');
    const preload = path.join(root, 'normal-exit-group.cjs');
    await fs.writeFile(preload, `
if (process.argv[1]?.endsWith('/scripts/test-segments.mjs')) {
  const fs = require('node:fs');
  const { readdir, readFile } = fs.promises;
  const kill = process.kill.bind(process);
  const fixturePid = '999999999';
  let clock = 0, group;
  Object.defineProperty(globalThis, 'performance', { value: { now: () => clock }, configurable: true });
  process.kill = (pid, signal) => {
    if (pid >= 0 || signal !== 0) return kill(pid, signal);
    if (group !== undefined) clock = 6000;
    group = -pid;
    return true;
  };
  fs.promises.readdir = async (dir, ...args) => dir === '/proc' ? [fixturePid] : readdir(dir, ...args);
  fs.promises.readFile = async (file, ...args) => {
    if (file !== '/proc/' + fixturePid + '/stat') return readFile(file, ...args);
    process.stdout.write('CONTROL_NORMAL_GROUP_STILL_RUNNING\\n');
    return fixturePid + ' (inert fixture) S 0 ' + group;
  };
  require('node:module').syncBuiltinESMExports();
}`);
    const captureRoots = `require('node:fs').writeFileSync(${JSON.stringify(rootsFile)}, JSON.stringify({home:process.env.HOME,tmp:process.env.TMPDIR}))`;
    const f = await fixture('normal-exit-group', [`${node} -e ${quote(captureRoots)}`, `${node} -e 'console.log("AFTER_UNVERIFIED_GROUP")'`], {
      NODE_OPTIONS: `--require=${preload}`,
    });
    const result = await f.ended;
    const owned = JSON.parse(await fs.readFile(rootsFile, 'utf8'));
    try {
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /CONTROL_NORMAL_GROUP_STILL_RUNNING/);
      assert.match(result.output, /segment process group did not stop before settlement deadline/);
      assert.doesNotMatch(result.output, /AFTER_UNVERIFIED_GROUP/);
      const retained = /^SUITE ROOTS RETAINED (.+)$/m.exec(result.output);
      assert.ok(retained, result.output);
      const diagnostic = JSON.parse(retained[1]);
      assert.equal(diagnostic.stopConfirmed, false);
      assert.equal(diagnostic.home, owned.home);
      assert.equal(diagnostic.tmp, owned.tmp);
      for (const dir of [owned.home, owned.tmp]) assert((await fs.stat(dir)).isDirectory());
    } finally {
      for (const dir of [owned.home, owned.tmp]) await fs.rm(dir, { recursive: true, force: true });
    }
  });

  if (process.platform !== 'win32') await check('an interrupt during normal settlement takes ownership of cleanup', async () => {
    const preload = path.join(root, 'normal-exit-interrupt.cjs');
    await fs.writeFile(preload, `
if (process.argv[1]?.endsWith('/scripts/test-segments.mjs')) {
  const kill = process.kill.bind(process);
  process.kill = (pid, signal) => {
    if (pid >= 0) return kill(pid, signal);
    if (signal === 0) {
      process.emit('SIGTERM');
      throw Object.assign(new Error('CONTROL_NORMAL_PROBE_FAILED'), { code: 'EIO' });
    }
    if (signal === 'SIGTERM') return true;
    if (signal === 'SIGKILL') {
      process.stdout.write('CONTROL_INTERRUPT_CLEANUP_SETTLED\\n');
      throw Object.assign(new Error('inert group stopped'), { code: 'ESRCH' });
    }
    return kill(pid, signal);
  };
}`);
    const f = await fixture('normal-exit-interrupt', [`${node} -e 'process.exit(0)'`, `${node} -e 'console.log("AFTER_INTERRUPT")'`], {
      NODE_OPTIONS: `--require=${preload}`,
    });
    const result = await f.ended;
    assert.equal(result.code, 128 + os.constants.signals.SIGTERM, result.output);
    assert.match(result.output, /CONTROL_INTERRUPT_CLEANUP_SETTLED/);
    assert.doesNotMatch(result.output, /AFTER_INTERRUPT|CONTROL_NORMAL_PROBE_FAILED|SUITE ROOTS RETAINED/);
  });

  if (process.platform !== 'win32') await check('normal shell exit cleans up its background descendants', async () => {
    const pidFile = path.join(root, 'normal-exit-child.pid');
    const childSource = `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); require('node:fs').writeSync(1, 'ready'); setInterval(() => {}, 1000)`;
    const parentSource = `const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childSource)}], { stdio: ['ignore', 'pipe', 'ignore'] });
child.once('error', () => { process.exitCode = 1; });
child.once('exit', () => { if (!process.exitCode) process.exitCode = 1; });
child.stdout.once('data', () => { child.removeAllListeners('exit'); child.stdout.destroy(); child.unref(); });`;
    const command = `${node} -e ${quote(parentSource)}`;
    const f = await fixture('normal-exit-background', [command]);
    let pid;
    try {
      pid = Number(await waitForFile(pidFile));
      const result = await f.ended;
      assert.equal(result.code, 0, result.output);
      assert.equal(await isRunning(pid), false, 'runner exited with a live background child');
    } finally {
      if (pid && await isRunning(pid)) killIfAlive(pid, 'SIGKILL');
      if (f.child.exitCode === null && f.child.signalCode === null) f.child.kill('SIGKILL');
      await f.ended;
    }
  });

  if (process.platform !== 'win32') await check('SIGKILL acceptance does not release a still-running owned group', async () => {
    const dir=path.join(root,'deferred-kill');
    await fs.mkdir(dir,{recursive:true});
    const pidFile=path.join(dir,'pid'),ready=path.join(dir,'ready'),later=path.join(dir,'later');
    const parent=path.join(dir,'parent.mjs'),stubborn=path.join(dir,'stubborn.mjs'),preload=path.join(dir,'defer-kill.cjs');
    await fs.writeFile(stubborn,`import fs from 'node:fs';for(const s of ['SIGINT','SIGTERM','SIGHUP'])process.on(s,()=>{});fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`);
    await fs.writeFile(parent,`import fs from 'node:fs';import{spawn}from'node:child_process';for(const s of ['SIGINT','SIGTERM','SIGHUP'])process.on(s,()=>process.exit(0));spawn(process.execPath,[${JSON.stringify(stubborn)}],{stdio:'inherit'});fs.writeFileSync(${JSON.stringify(ready)},String(process.ppid));setInterval(()=>{},1000);`);
    // Only the copied runner accepts SIGKILL without delivering it. The controller
    // delivers the real signal after two live-group observations, never on a timer.
    await fs.writeFile(preload,`if(process.argv[1]?.endsWith('/scripts/test-segments.mjs')){const kill=process.kill.bind(process);let accepted=false,probes=0,denied=false;process.kill=(pid,signal)=>{if(pid<0&&signal==='SIGKILL'){accepted=true;return true;}if(process.platform==='darwin'&&pid<0&&signal===0&&accepted&&!denied){denied=true;process.stdout.write('CONTROL_DARWIN_EPERM\\n');throw Object.assign(new Error('controlled group probe'),{code:'EPERM'});}const result=kill(pid,signal);if(pid<0&&signal===0&&accepted&&++probes===2)process.stdout.write('CONTROL_GROUP_STILL_RUNNING\\n');return result;};}`);
    const command=`trap 'exit 0' INT TERM HUP; ${node} ${quote(parent)} & wait`;
    const f=await fixture('deferred-kill',[command,`${node} -e ${quote(`require('fs').writeFileSync(${JSON.stringify(later)},'bad')`)}`],{NODE_OPTIONS:`--require=${preload}`});
    let pid,group,timer,observed='';
    let onData;
    try {
      group=Number(await waitForFile(ready));pid=Number(await waitForFile(pidFile));
      const exited=once(f.child,'exit').then(([code])=>{throw new Error(`runner exited before actual group termination: ${code}`);});
      const probed=new Promise(resolve=>{onData=data=>{observed+=data;if(observed.includes('CONTROL_GROUP_STILL_RUNNING'))resolve();};f.child.stdout.on('data',onData);});
      const bounded=new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('no bounded group observation')),20000);});
      f.child.kill('SIGHUP');
      await Promise.race([probed,exited,bounded]);
      assert.equal(await isRunning(pid),true,'the controller has not delivered the real SIGKILL');
      assert.equal(f.child.exitCode,null,'runner must retain ownership while the group is live');
      process.kill(-group,'SIGKILL');
      const result=await Promise.race([f.ended,bounded]);
      assert.equal(await isRunning(pid),false);
      assert.equal(result.code,128+os.constants.signals.SIGHUP,result.output);
      if(process.platform==='darwin')assert.match(result.output,/CONTROL_DARWIN_EPERM/,'a denied probe must not release a live group');
      assert.equal(await fs.stat(later).then(()=>true,()=>false),false);
    } finally {
      clearTimeout(timer);if(onData)f.child.stdout.off('data',onData);
      if(group)try{process.kill(-group,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
      if(pid&&await isRunning(pid))killIfAlive(pid,'SIGKILL');
      if(f.child.exitCode===null&&f.child.signalCode===null)f.child.kill('SIGKILL');
      await f.ended;
    }
  });

  // The deadline cases use distinct private roots and process groups. Run them
  // concurrently without shortening either real settlement deadline.
  if (process.platform === 'linux') await Promise.all(['late-negative', 'stalled'].map(async mode => {
    await check(`${mode} group probe cannot succeed past the settlement deadline`, async () => {
      const dir=path.join(root,`deadline-${mode}`);
      await fs.mkdir(dir,{recursive:true});
      const pidFile=path.join(dir,'pid'),ready=path.join(dir,'ready'),rootsFile=path.join(dir,'roots.json');
      const parent=path.join(dir,'parent.mjs'),stubborn=path.join(dir,'stubborn.mjs'),preload=path.join(dir,'probe.cjs');
      await fs.writeFile(stubborn,`import fs from 'node:fs';for(const s of ['SIGINT','SIGTERM','SIGHUP'])process.on(s,()=>{});fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);`);
      await fs.writeFile(parent,`import fs from 'node:fs';import{spawn}from'node:child_process';for(const s of ['SIGINT','SIGTERM','SIGHUP'])process.on(s,()=>process.exit(0));spawn(process.execPath,[${JSON.stringify(stubborn)}],{stdio:'inherit'});fs.writeFileSync(${JSON.stringify(rootsFile)},JSON.stringify({home:process.env.HOME,tmp:process.env.TMPDIR,lock:process.env.DALAN_SETUP_LOCK_DIR}));fs.writeFileSync(${JSON.stringify(ready)},String(process.ppid));setInterval(()=>{},1000);`);
      // A late negative result advances a controlled monotonic clock. A stalled
      // result has no timer of its own: the runner must own its deadline timer.
      await fs.writeFile(preload,`if(process.argv[1]?.endsWith('/scripts/test-segments.mjs')){const fs=require('node:fs');const kill=process.kill.bind(process),read=fs.promises.readdir;let accepted=false,clock=0;Object.defineProperty(globalThis,'performance',{value:{now:()=>clock},configurable:true});process.kill=(pid,signal)=>{if(pid<0&&signal==='SIGKILL'){accepted=true;return true;}return kill(pid,signal);};fs.promises.readdir=(dir,...args)=>{if(dir==='/proc'&&accepted){process.stdout.write('CONTROL_PROBE_ENTERED\\n');if(${JSON.stringify(mode)}==='late-negative'){clock+=6000;return Promise.resolve([]);}return new Promise(()=>{});}return read(dir,...args);};require('node:module').syncBuiltinESMExports();}`);
      const f=await fixture(`deadline-${mode}`,[`trap 'exit 0' INT TERM HUP; ${node} ${quote(parent)} & wait`],{NODE_OPTIONS:`--require=${preload}`});
      let pid,group,timer,owned;
      try {
        group=Number(await waitForFile(ready));pid=Number(await waitForFile(pidFile));
        owned=JSON.parse(await waitForFile(rootsFile));
        const exited=once(f.child,'exit');
        f.child.kill('SIGHUP');
        const [code]=await Promise.race([exited,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('probe timeout did not release the runner')),15000);})]);
        assert.equal(await isRunning(pid),true,'the negative probe is controlled, not actual group absence');
        for(const dir of [owned.home,owned.tmp,owned.lock]) assert((await fs.stat(dir)).isDirectory(), 'unconfirmed cleanup must retain '+dir);
        process.kill(-group,'SIGKILL');
        const result=await f.ended;
        assert.match(result.output,/CONTROL_PROBE_ENTERED/,'the delayed probe must execute');
        assert.equal(code,1,result.output);
        assert.match(result.output,/segment process group did not stop before settlement deadline/);
        assert.match(result.output,/SUITE ROOTS RETAINED/);
        assert(result.output.includes(owned.home)); assert(result.output.includes(owned.tmp));
        assert(result.output.includes(String(pid)), 'diagnostic includes the surviving PID');
      } finally {
        clearTimeout(timer);
        if(group)try{process.kill(-group,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
        if(pid&&await isRunning(pid))killIfAlive(pid,'SIGKILL');
        if(f.child.exitCode===null&&f.child.signalCode===null)f.child.kill('SIGKILL');
        await f.ended;
        if(owned) for(const dir of [owned.home,owned.tmp]) await fs.rm(dir,{recursive:true,force:true});
      }
    });
  }));

  if(process.platform!=='linux')console.log('SKIP runner delayed /proc probes: Linux /proc is required');
  if (process.platform !== 'win32') await Promise.all(['SIGINT', 'SIGTERM', 'SIGHUP'].map(async signal => {
    await check(`${signal} cleans descendants after their shell and parent exit, and starts no later segment`, async () => {
      const dir = path.join(root, `signal-${signal}`);
      await fs.mkdir(dir, { recursive: true });
      const pidFile = path.join(dir, 'grandchild.pid');
      const ready = path.join(dir, 'ready');
      const later = path.join(dir, 'later');
      const stubborn = path.join(dir, 'stubborn.mjs');
      const parent = path.join(dir, 'parent.mjs');
      await fs.writeFile(stubborn, `import fs from 'node:fs'; for(const s of ['SIGINT','SIGTERM','SIGHUP']) process.on(s,()=>{}); fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid)); setInterval(()=>{},1000);`);
      await fs.writeFile(parent, `import fs from 'node:fs'; import {spawn} from 'node:child_process'; for(const s of ['SIGINT','SIGTERM','SIGHUP']) process.on(s,()=>process.exit(0)); spawn(process.execPath,[${JSON.stringify(stubborn)}],{stdio:'inherit'}); fs.writeFileSync(${JSON.stringify(ready)},String(process.ppid)); setInterval(()=>{},1000);`);
      const command = `trap 'exit 0' INT TERM HUP; ${node} ${quote(parent)} & wait`;
      const f = await fixture(`signal-${signal}`, [command, `${node} -e ${quote(`require('fs').writeFileSync(${JSON.stringify(later)},'bad')`)}`]);
      let pid;
      let group;
      let timer;
      try {
        group = Number(await waitForFile(ready));
        pid = Number(await waitForFile(pidFile));
        f.child.kill(signal);
        const result = await Promise.race([f.ended, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('runner did not terminate')), 20000); })]);
        assert.equal(await isRunning(pid), false, 'runner exited with its TERM-ignoring grandchild still alive');
        assert.equal(result.code, 128 + os.constants.signals[signal], result.output);
        assert.equal(await fs.stat(later).then(() => true, () => false), false, 'next segment ran after interrupt');
      } finally {
        clearTimeout(timer);
        if (group) {
          try { process.kill(-group, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
        }
        // The group SIGKILL above may still be reaping pid: it can exit between isRunning and kill.
        if (pid && await isRunning(pid)) killIfAlive(pid, 'SIGKILL');
        if (f.child.exitCode === null && f.child.signalCode === null) f.child.kill('SIGKILL');
        await f.ended;
      }
    });
  }));
} finally { await fs.rm(root, { recursive: true, force: true }); }

assert.equal(failures.length, 0, `${failures.length} runner fixture(s) failed: ${failures.join('; ')}`);
