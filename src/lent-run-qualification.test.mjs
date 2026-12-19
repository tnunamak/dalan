import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate } from 'node:timers/promises';
import { createLentRuns } from './lent-run.mjs';
import { createLentTools } from './lent-tools.mjs';
import { createLentEnvironments } from './lent-env.mjs';
import { publisherCredentialDirs } from './publisher-credential.mjs';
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

test('pre-intent metadata refusal closes preparation but an uncertain host launch stays held', async t => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lent-metadata-'));
  const db=new DatabaseSync(':memory:');
  t.after(()=>{db.close();fs.rmSync(root,{recursive:true,force:true});});
  // No actual credential directories, host manager or subprocess are accessed.
  const credentialDirs=new Set(publisherCredentialDirs());
  const stat=fs.statSync,write=fs.writeFileSync;
  t.mock.method(fs,'statSync',(name,...args)=>{
    if(credentialDirs.has(name))throw Object.assign(new Error('fixture directory absent'),{code:'ENOENT'});
    return stat(name,...args);
  });
  let target,mode,failed=0,launched=0;
  t.mock.method(fs,'writeFileSync',(name,...args)=>{
    if(name===target&&mode!=='host-unknown'){
      failed++;
      if(mode==='cancel')db.prepare("UPDATE lent_runs SET cancel_requested_at='2026-01-01T00:00:00.000Z' WHERE dir=?")
        .run(path.dirname(name));
      throw Object.assign(new Error('injected metadata write refusal'),{code:'EIO'});
    }
    return write(name,...args);
  });
  const errors=[];
  const lent=createLentRuns({
    store:{db},root,environments:createLentEnvironments({file:path.join(root,'fixture-env.json')}),
    source:{record:value=>value},
    systemd:{unitName:id=>'fixture-'+id,environmentNames:async()=>[],
      launch:async()=>{launched++;throw new Error('fixture launch state unknown');},
      show:async()=>null,stop:async()=>assert.fail('fixture never stops a host')},
    log:entry=>errors.push(entry)
  });
  const run=async (which)=>{
    mode=which;
    const {run_id}=lent.start({worker,requestId,tool,schemaHash:'fixture-schema',key:which,argsDigest:'fixture',envName:'default',
      argv:['not-a-real-executable'],wallMs:2000,resources:['same-fixture-resource']});
    target=path.join(lent.runDir(run_id),'launch.json');
    await lent.advance();await setImmediate();await setImmediate();
    return lent.row(run_id);
  };
  const rejected=await run('fail');
  assert.deepEqual([rejected.state,rejected.cause,rejected.unit],['failed','launch_failed',null]);
  assert.equal(launched,0);
  const cancelled=await run('cancel');
  assert.deepEqual([cancelled.state,cancelled.cause,cancelled.unit],['cancelled','cancelled_before_launch',null]);
  assert.equal(failed,2);
  assert.equal(launched,0);
  const uncertain=await run('host-unknown');
  assert.equal(launched,1);
  assert.equal(uncertain.state,'starting');
  assert.ok(uncertain.unit);
  assert.ok(errors.some(entry=>entry.kind==='lent_launch_uncertain'));
});
