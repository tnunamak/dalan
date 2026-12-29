import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { createLentRuns, programDirs } from './lent-run.mjs';
import { isolatedArgv, isolationFailure } from './lent-wrapper.mjs';
import { spawnSync } from 'node:child_process';
import { withClosedFds } from './linux-confinement.mjs';
import { createLentTools } from './lent-tools.mjs';
import { createLentEnvironments } from './lent-env.mjs';
import { assertUnverifiedReviewTarget, checkSuppliedLentResume, checkSuppliedLentResumeArgs } from '../scripts/qualify-lent-resume.mjs';

const worker = 'fixture-installed', requestId = 'req_lent_original_fixture', tool = 'fixture_harmless';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const T = 1_800_000_000_000;
const stamp = ms => new Date(T + ms).toISOString();

test('later bridge follows one original lent run through timeout and exact manager stop', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lent-qualification-'));
  const file = path.join(root, 'run.sqlite'), first = new DatabaseSync(file), later = new DatabaseSync(file);
  t.after(() => { first.close(); later.close(); fs.rmSync(root, { recursive:true, force:true }); });
  const launches = [], queries = [], units = new Map();
  let ms = 0;
  const systemd = {
    unitName: id => `fake-lent-${id}.service`,
    launch: async plan => {
      launches.push(plan.unit);
      units.set(plan.unit, { LoadState:'loaded', ActiveState:'active', Result:'success' });
    },
    show: async unit => { queries.push(unit); return units.get(unit) ?? null; },
    stop: async () => assert.fail('fixture must only observe timeout, never request a stop'),
    resetFailed: async unit => { assert.ok(launches.includes(unit)); },
  };
  const env = createLentEnvironments({ file:path.join(root, 'empty.json') });
  const options = db => ({ store:{db}, root:path.join(root, 'runs'), environments:env,
    systemd, now:() => T + ms, source:{ record: value => value } });
  const make = db => {
    const lent = createLentRuns(options(db));
    return { lent, tools:createLentTools({store:{db}, lent, environments:env, now:() => T + ms}) };
  };
  const start = (lent, over = {}) => lent.start({
    worker, requestId, tool, schemaHash:'fixture-schema', key:'original-key', argsDigest:'fixture-inert-digest',
    envName:'default', argv:['not-a-real-executable'], wallMs:2000, ...over,
  });
  const { lent:a, tools:before } = make(first);
  const { run_id:original } = start(a);
  for (let i=0; i<20 && a.row(original).state !== 'working'; i++) await setImmediate();
  const firstFollow = await before.follow(a.row(original));
  assert.deepEqual([firstFollow.run_id, firstFollow.state, firstFollow.in_flight], [original,'working',true]);
  const row = a.row(original), targetUnit = row.unit;
  assert.deepEqual(launches, [targetUnit]);
  const earlier = before.runsFor(requestId)[0];
  assert.equal(earlier.state, 'in_flight');
  assert.equal(earlier.out_log_sha256, null);
  assert.equal(before.owner.get(original).manifest, null);
  assert.ok(!fs.existsSync(path.join(row.dir, 'manifest.json')));

  // Reconstruct the bridge from disk as if the first turn had gone away.
  const { lent:b, tools:after } = make(later);
  await b.recover();
  assert.deepEqual(start(b), { run_id:original, state:'working', replayed:true });
  assert.deepEqual(launches, [targetUnit]);
  const unrelated = { LoadState:'loaded', ActiveState:'inactive', Result:'timeout' };
  units.set('unrelated.service', unrelated);
  ms = 2500;
  units.delete(targetUnit); // unreadable manager, not proof of stop
  await b.reconcile(original);
  assert.equal(b.row(original).state, 'working');
  units.set(targetUnit, { LoadState:'loaded', ActiveState:'deactivating', Result:'timeout' });
  await b.reconcile(original);
  assert.equal(b.row(original).state, 'working');
  assert.equal(after.owner.get(original).manifest, null);
  assert.ok(queries.every(unit => unit === targetUnit), 'only the original manager unit can settle it');

  ms = 2600;
  units.set(targetUnit, { LoadState:'loaded', ActiveState:'failed', Result:'timeout' });
  const final = await after.follow(b.row(original));
  assert.deepEqual([final.run_id, final.state, final.cause, final.ended_at, final.in_flight],
    [original,'timed_out','wall_limit',stamp(ms),undefined]);
  const manifest = fs.readFileSync(path.join(row.dir, 'manifest.json'));
  assert.equal(digest(manifest), b.row(original).manifest_sha256);
  assert.equal(after.owner.get(original).manifest.run_id, original);
  assert.equal(after.owner.get(original).manifest.cause, 'wall_limit');
  assert.equal(earlier.state, 'in_flight', 'old view did not get rewritten as terminal');

  // A later unrelated verification-looking run must have its own identity and
  // cannot replace either the original start receipt or the original manifest.
  const { run_id:other } = start(b,{key:'separate-fixture-verification',tool:'fixture_verification'});
  for (let i=0; i<20 && b.row(other).state !== 'working'; i++) await setImmediate();
  assert.notEqual(other, original);
  assert.deepEqual(launches,[targetUnit,b.row(other).unit]);
  assert.equal(after.owner.get(other).manifest, null);
  assert.deepEqual(start(b), { run_id:original, state:'timed_out', replayed:true });
  assert.deepEqual(fs.readFileSync(path.join(row.dir, 'manifest.json')), manifest);
  assert.equal(after.runsFor(requestId).find(r => r.run_id === original).out_log_sha256, digest(''));
});

function supplied() {
  const run = '0123456789abcdef';
  const target = { installedWorker:worker, requestId, runId:run, tool,
    assertion:`unverified-lent-resume/${worker}/${requestId}/${run}/${tool}` };
  const identity = { worker, request_id:requestId, run_id:run };
  const manifest = Buffer.from(JSON.stringify({ ...identity, tool, state:'succeeded', exit_code:0,
    signal:null, cause:null, started_at:stamp(0), ended_at:stamp(30) }));
  const inputs = { schema:'owner-lent-resume-observations-v1',
    first:{...identity,kind:'worker_follow',tool,turn_id:'turn-a',observed_at:stamp(10),ref:'first-observation',state:'working',in_flight:true},
    boundary:{...identity,kind:'installed_turn_ended',turn_id:'turn-a',observed_at:stamp(20),ref:'turn-observation'},
    later:{...identity,kind:'worker_follow',tool,turn_id:'turn-b',observed_at:stamp(40),ref:'later-observation',
      ended_at:stamp(30),state:'succeeded',exit:{code:0}},
    original:{...identity,kind:'owner_original_run',tool,ref:'owner-observation',observed_at:stamp(50),ended_at:stamp(30),
      state:'succeeded',verification:false,manifest_sha256:digest(manifest)},
  };
  return {target,inputs,manifest};
}

test('offline review binds a caller assertion without claiming consent or authority', () => {
  const {target,inputs,manifest} = supplied();
  assert.throws(() => assertUnverifiedReviewTarget({ ...target, installedWorker:undefined }), /name the worker/);
  assert.throws(() => checkSuppliedLentResume({...target,assertion:'yes'},inputs,manifest), /unverified caller assertion/);
  assert.throws(() => checkSuppliedLentResume({...target,runId:'1234567890abcdef'},inputs,manifest), /unverified caller assertion/);
  const record = checkSuppliedLentResume(target,inputs,manifest);
  assert.equal(record.state,'caller_assertions_consistent_unverified');
  assert.equal(record.worker,worker);
  assert.equal(record.owner_consent,'unverified');
  assert.equal(record.authorizes_run,false);
  assert.match(record.limitation,/no installed worker was contacted/);
});

test('offline review refuses missing turn proof, a replayed observation, verifier and changed original bytes', () => {
  for (const change of [
    o => { o.boundary = null; },
    o => { o.later.turn_id = o.first.turn_id; },
    o => { o.later.ref = o.first.ref; },
    o => { o.boundary.observed_at = stamp(33); },
    o => { o.later.run_id = '1234567890abcdef'; },
    o => { o.later.state = 'working'; o.later.in_flight = true; },
    o => { o.original.verification = true; },
    o => { o.original.manifest_sha256 = '0'.repeat(64); },
  ]) {
    const {target,inputs,manifest} = supplied();
    change(inputs);
    assert.throws(() => checkSuppliedLentResume(target,inputs,manifest));
  }
});


test('offline CLI rejects malformed options or missing assertion before either evidence read',()=>{
  const {target,inputs,manifest}=supplied();
  const from=Object.freeze({'fixture-observations.json':Buffer.from(JSON.stringify(inputs)),'fixture-manifest.json':manifest});
  const files=['--observations','fixture-observations.json','--manifest','fixture-manifest.json'];
  const selectors=['--installed-worker',worker,'--request',requestId,'--run',target.runId,'--tool',tool];
  const assertion=['--assert-unverified',target.assertion];
  const reads=[];
  const read=path=>{reads.push(path);assert(Object.hasOwn(from,path));return from[path];};
  for(const [args,reason] of [
    [[...selectors,...files],/unverified caller assertion/],
    [[...selectors,...files,'--assert-unverified','unverified-lent-resume/wrong'],/unverified caller assertion/],
    [[...selectors,...files,'--consent','old-label'],/invalid or repeated option/],
    [[...selectors,...files,...assertion,...assertion],/invalid or repeated option/],
    [[...selectors,...files,...assertion,'--tool'],/invalid or repeated option/],
    [[...selectors,...files,...assertion,'--unknown','value'],/invalid or repeated option/],
    [[...selectors,...files,...assertion,'--unknown','--other'],/invalid or repeated option/],
    [[...selectors,...assertion,'--manifest','fixture-manifest.json'],/both explicit evidence files/],
  ]) {
    assert.throws(()=>checkSuppliedLentResumeArgs(args,{read}),reason);
    assert.deepEqual(reads,[]);
  }
  const checked=checkSuppliedLentResumeArgs([...files,...assertion,...selectors],{read});
  assert.deepEqual(reads,['fixture-observations.json','fixture-manifest.json']);
  assert.equal(checked.state,'caller_assertions_consistent_unverified');
  assert.equal(checked.owner_consent,'unverified');
  assert.equal(checked.authorizes_run,false);
});

test('a sealed run needs no user-manager namespace support and keeps the unit limits and cancel target', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),'lent-isolation-')), db = new DatabaseSync(':memory:');
  t.after(() => { db.close(); fs.rmSync(root,{recursive:true,force:true}); });
  const file = path.join(root,'lent-exec.json'), isolation = {home:'hidden',network:'off'};
  fs.writeFileSync(file,JSON.stringify({environments:{closed:{isolation,path:'/usr/bin:/home/example/bin'}}}));
  let spec, stopped;
  const systemd = { unitName:id=>id+'.service', launch:async plan=>{spec=plan;}, stop:async unit=>{stopped=unit;return true;},
    show:async()=>({LoadState:'loaded',ActiveState:'active',Result:'success'}) };
  const lent = createLentRuns({store:{db},root,environments:createLentEnvironments({file}),systemd,source:{record:value=>value}});
  const {run_id} = lent.start({worker,requestId,tool,schemaHash:'fixture',key:'closed',argsDigest:'fixture',
    envName:'closed',argv:['/bin/true'],wallMs:2000});
  for(let i=0;i<20 && lent.row(run_id).state!=='working';i++)await setImmediate();
  assert.ok(!spec.properties.some(p=>/^(ProtectHome|PrivateNetwork|BindPaths|BindReadOnlyPaths)=/.test(p)));
  for(const p of ['RuntimeMaxSec=2','MemoryMax=8589934592','KillMode=control-group'])assert.ok(spec.properties.includes(p),p);
  const launch=JSON.parse(fs.readFileSync(spec.argv.at(-1)));
  assert.deepEqual(launch.expect.isolation,isolation);
  assert.ok(launch.expect.programs.includes('/home/example/bin'));
  await lent.cancel(run_id);
  assert.equal(stopped,spec.unit);
});

test('the isolation command has one private process tree, socket filter and publisher cover', t => {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'lent-box-'))), dir=path.join(home,'run');
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const bin=path.join(home,'bin'), publisher=path.join(home,'publisher');
  fs.mkdirSync(bin);
  const options={home,programs:[bin,bin,'relative'],hide:[publisher]};
  const build=(home,network)=>isolatedArgv({...options,isolation:{home,network}},dir,['command','a b']);
  const argv=build('hidden','off');
  assert.deepEqual(argv.slice(-3),['--','command','a b']);
  assert.ok(!argv.includes('--dev-bind'));
  for(const option of ['--unshare-net','--unshare-pid','--disable-userns','--unshare-ipc'])assert.ok(argv.includes(option));
  const has=(...args)=>argv.some((_,i)=>args.every((arg,j)=>argv[i+j]===arg));
  assert.ok(has('--seccomp','3')&&has('--proc','/proc')&&has('--tmpfs',publisher));
  assert.ok(has('--ro-bind',bin,bin)&&has('--ro-bind',dir,dir));
  assert.deepEqual(argv.flatMap((arg,i)=>arg==='--bind'?[argv[i+1]]:[]),['out','src','out.log','exit.json'].map(name=>path.join(dir,name)));
  assert.ok(!build('hidden','on').includes('--unshare-net'));
  assert.ok(build('visible','off').includes('--unshare-net'));
  options.programs=[home];
  assert.throws(()=>build('hidden','off'),/protected path/);
  assert.match(isolationFailure({home,isolation:{home:'hidden'}},{statDev:()=>{throw new Error();}}),/could not be checked/);
});

test('the isolation launcher closes unrelated inherited handles before starting bubblewrap', {skip:process.platform!=='linux'}, () => {
  const [program,args]=withClosedFds('/usr/bin/bash',['-c','test -e /proc/self/fd/3 && test -e /proc/self/fd/4 && test ! -e /proc/self/fd/17'],{filterAndProof:true});
  const stdio=Array(18).fill('ignore');
  stdio[3]=stdio[4]=stdio[17]=1;
  const result=spawnSync(program,args,{stdio});
  assert.equal(result.status,0);
});

test('the isolated wrapper proves the box before exec or refuses without running the command', {skip:process.platform!=='linux'}, t => {
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'lent-wrapper-'))), dir=path.join(home,'run');
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  for(const sub of ['src','out'])fs.mkdirSync(path.join(dir,sub),{recursive:true});
  for(const name of ['exit.json','out.log'])fs.writeFileSync(path.join(dir,name),'');
  const wrapper=path.resolve(import.meta.dirname,'lent-wrapper.mjs'), file=path.join(dir,'launch.json');
  const expect={home,home_dev:fs.statSync(home).dev,isolation:{home:'hidden',network:'off'},variables:['PATH','HOME'],
    programs:programDirs(process.execPath,wrapper,'/usr/bin:/bin'),hide:[path.join(home,'publisher')]};
  fs.mkdirSync(expect.hide[0]);
  fs.writeFileSync(path.join(home,'private'),'private');
  fs.writeFileSync(path.join(expect.hide[0],'private'),'private');
  const argv=[process.execPath,'-e',`
    const fs=require('fs'), home=process.env.HOME;
    console.log('started');
    if (fs.existsSync(home+'/private') || fs.readdirSync(home+'/publisher').length || process.env.EXTRA || fs.existsSync('/run/user')) process.exit(9);
    if (Object.keys(require('os').networkInterfaces()).some(name=>name!=='lo')) process.exit(10);
    try { fs.writeFileSync('../launch.json','changed'); process.exit(11); } catch {}
    fs.writeFileSync('../out/proof','done'); fs.writeFileSync('here','done');
    process.exit(7);`];
  const run=()=>{
    fs.writeFileSync(file,JSON.stringify({expect,argv,cwd:path.join(dir,'src')}));
    const result=spawnSync(process.execPath,[wrapper,file],{env:{HOME:home,PATH:'/usr/bin:/bin',EXTRA:'private'},encoding:'utf8'});
    const log=fs.readFileSync(path.join(dir,'out.log'),'utf8'), exit=JSON.parse(fs.readFileSync(path.join(dir,'exit.json')));
    assert.equal(result.status,exit.code,result.stderr+log);
    return {exit,log};
  };
  const saved=expect.home_dev;
  expect.home_dev=undefined;
  // An unprovable home must never reach the executable.
  const refused=run();
  assert.equal(refused.exit.isolation_unavailable,true,refused.log);
  assert.equal(refused.exit.code,126);
  assert.doesNotMatch(refused.log,/started/);
  if(!fs.existsSync('/usr/bin/bwrap')) {
    assert.match(refused.log,/bubblewrap/);
    return t.skip('bubblewrap is not installed');
  }
  expect.home_dev=saved;
  fs.truncateSync(path.join(dir,'out.log'));
  const {exit,log}=run();
  if(exit.isolation_unavailable && /bwrap: .*namespace.*(?:not allowed|not permitted|Permission denied)|bwrap: No permissions to create a new namespace/i.test(log))
    return t.skip('bubblewrap could not create a nested box');
  assert.equal(exit.code,7,log);
  assert.match(log,/started/);
  for(const name of ['out/proof','src/here'])assert.equal(fs.readFileSync(path.join(dir,name),'utf8'),'done');
});
