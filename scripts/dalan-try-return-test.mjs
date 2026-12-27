// A trial that is started again: after a restart of the computer, and after a start that left a job open. Real bridge processes.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { beginPairing, openSession } from '../src/demo-worker.mjs';
import { nextSteps, tryInternals } from '../src/try.mjs';
import { placeExample } from '../src/trial-example.mjs';
import { defaultPath } from '../src/paths.mjs';
import { dalanBin, liveTry, runCwd, tryUrl } from '../src/test-support/try-world.mjs';

test('a trial that comes back after a restart of the computer waits for the clock check and then works', { timeout: 120_000 }, async () => {
  const name = 'comes-back';
  const first = await liveTry(name);
  try { await first.until(/Self-check passed/); } finally { await first.close(); }
  // What a restart leaves behind: the database remembers the clock of another boot.
  const db = new DatabaseSync(path.join(defaultPath(first.home, '.local/share/dot-bridge'), 'bridge.db'));
  try {
    for (const fn of ['w1_store_witness', 'w1_store_witness_mode']) db.function(fn, { varargs: true }, () => 1);
    assert.equal(db.prepare("UPDATE settlement_clock SET anchor_boot='00000000-0000-4000-8000-000000000000'").run().changes, 1);
  } finally { db.close(); }

  // The check needs a steady minute. Here the owner's own command ends it before the trial's second attempt.
  let starts = 0, attested = null;
  const run = await liveTry(name, { beforeCommand: async args => {
    if (args.join(' ') !== `connect start --worker ${tryInternals.WORKER}` || ++starts !== 2) return;
    attested = spawnSync(process.execPath, [dalanBin, 'settlement', 'attest-clock'], { env: { PATH: process.env.PATH, HOME: first.home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(run.port) }, cwd: runCwd, encoding: 'utf8' });
  } });
  try {
    await Promise.race([run.until(/Self-check passed/), run.finished.then(({ error }) => { throw error ?? new Error('the trial ended'); })]);
    assert.equal(attested?.status, 0, attested?.stderr);
    assert.equal(run.fullOut.match(/Dalan now checks the clock before it lets anyone in\. This takes about a minute\./g)?.length, 1, 'said once');
  } finally { await run.close(); }
});

test('a trial that was closed while paused starts again, says so, and goes on when the pause ends', { timeout: 120_000 }, async () => {
  const name = 'closed-while-paused';
  const owner = (run, ...args) => { const done = spawnSync(process.execPath, [dalanBin, ...args], { env: { PATH: process.env.PATH, HOME: run.home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(run.port) }, cwd: runCwd, encoding: 'utf8' }); assert.equal(done.status, 0, done.stderr); return done.stdout; };
  const first = await liveTry(name);
  try { await first.until(/Self-check passed/); owner(first, 'pause', '--reason', 'inert reason', '--for', '5m'); } finally { await first.close(); }
  const run = await liveTry(name);
  try {
    await Promise.race([run.until(/Dalan is paused until \d{4}-\d\d-\d\d \d\d:\d\d UTC \(inert reason\), so no job is handed out\./), run.finished.then(({ error }) => { throw error ?? new Error('the trial ended'); })]);
    assert.match(run.fullOut, /\n {2}DALAN_HOME=.* resume\n/);
    const status = JSON.parse(owner(run, 'status', '--json'));
    assert.deepEqual([status.paused, status.pause_reason], [true, 'inert reason']);
    assert.doesNotMatch(run.fullOut, /Self-check/);
    owner(run, 'resume');
    await run.until(/The pause is over\. The trial goes on\./);
    await run.until(/Self-check passed[^]*Waiting for your worker/);
  } finally { await run.close(); }
  // Ctrl-C while it waits is a normal stop.
  const third = await liveTry(name);
  try { await third.until(/Self-check passed/); owner(third, 'pause', '--reason', 'inert reason', '--for', '5m'); } finally { await third.close(); }
  const last = await liveTry(name);
  await last.until(/Dalan is paused/); await last.close();
  assert.deepEqual(await last.finished, {});
});

test('the trial waits only for a clock check that ends by itself, and not for ever', async () => {
  const refuse = reason => new Error(`dalan connect start failed: dalan: clock_unverified: The bridge cannot bound the current time (${reason}), so it opens no pairing window.`);
  const attempt = async (error, failures = Infinity) => {
    let at = 0, calls = 0; const said = [];
    const result = await tryInternals.openSignIn({ worker: 'local', say: line => said.push(line), clock: { now: () => at, sleep: async ms => { at += ms; } },
      dalan: async () => { if (++calls > failures) return 'open'; throw error; } }).catch(e => e);
    return { result, calls, said: said.length, waited: at };
  };
  const back = await attempt(refuse('boot_changed'), 31);
  assert.deepEqual([back.result, back.calls, back.said], ['open', 32, 1]);
  const settling = await attempt(refuse('overdue_draining'), 2);
  assert.deepEqual([settling.result, settling.calls], ['open', 3]);
  for (const error of [refuse('wall_below_high_water'), refuse('not_a_reason'), new Error('dalan connect start failed: another fault')]) {
    assert.deepEqual(await attempt(error), { result: error, calls: 1, said: 0, waited: 0 });
  }
  const stuck = refuse('anchor_missing'), end = await attempt(stuck);
  assert.equal(end.result, stuck); assert.equal(end.waited, 120_000);
});

test('a job left open by an earlier start does not stop the next one: the demo job is cancelled, the owner\'s own is kept', { timeout: 120_000 }, async () => {
  const name = 'left-open';
  const start = async () => { const run = await liveTry(name); try { await Promise.race([run.until(/Waiting for your worker/), run.finished.then(({ error }) => { throw error ?? new Error('the trial ended'); })]); } catch (error) { await run.close(); throw error; } return run; };
  // A worker takes the job of the first start, and everything stops before it has finished.
  const takenHalfway = async run => {
    const jobId = /Job (req_[-\w]+) is queued for your worker/.exec(run.fullOut)[1];
    const url = await tryUrl(run), pairing = await beginPairing(url, { redirect: 'http://localhost:43191/callback', clientName: 'stops halfway' });
    await run.until(/Approve this connection for worker "local"\? /);
    run.input.write('y\n');
    await (await openSession(url, await pairing.complete()))('claim', { request_id: jobId, claimant: 'stops halfway' });
    return jobId;
  };
  let run = await start(), jobId;
  try { jobId = await takenHalfway(run); } finally { await run.close(); }

  run = await start();
  try {
    assert.match(run.fullOut, /Self-check skipped: a job from an earlier start is still open for worker "local"/);
    assert.doesNotMatch(run.fullOut, /Self-check passed/);
  } finally { await run.close(); }

  // The same open job, but as one the trial made for its own check.
  fs.writeFileSync(path.join(run.home, '.demo-job'), jobId);
  run = await start();
  try { assert.match(run.fullOut, /Self-check passed/); assert.equal(fs.existsSync(path.join(run.home, '.demo-job')), false); } finally { await run.close(); }

  // The owner cancels a job whose worker died, stops the trial and starts it again: it starts, whether or not the place is free yet.
  run = await start();
  try {
    jobId = await takenHalfway(run);
    const cancelled = spawnSync(process.execPath, [dalanBin, 'cancel', jobId], { env: { PATH: process.env.PATH, HOME: run.home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(run.port) }, cwd: runCwd, encoding: 'utf8' });
    assert.equal(cancelled.status, 0, cancelled.stderr);
  } finally { await run.close(); }
  run = await start();
  try { assert.match(run.fullOut, /Self-check (?:passed|skipped)/); assert.doesNotMatch(run.fullOut, /capacity_full/); } finally { await run.close(); }
});


test('busy trial names a list only when a claimed job exists or the read is unknown',async()=>{
  const source=fs.readFileSync(new URL('../src/try.mjs',import.meta.url),'utf8');
  const start=source.indexOf('    if (busy) {'),end=source.indexOf('\n    } else {',start);
  assert.ok(start>=0&&end>start);
  async function notice(result){
    const said=[],calls=[];
    const run=runInNewContext('(async()=>{'+source.slice(start,end)+'\n}})',{
      busy:true,demoId:'fixture-demo',WORKER:'local',signal:new AbortController().signal,
      dalan:async args=>{calls.push([...args]);if(args[0]==='cancel')return '';if(result instanceof Error)throw result;return JSON.stringify(result);},
      say:line=>said.push(line),ownCommand:(...words)=>words.join(' '),commandLine:value=>value,
    });
    await run();return {said,calls};
  }
  const open=await notice({jobs:[{request_id:'fixture-claimed'}],next_cursor:null});
  const none=await notice({jobs:[],next_cursor:null});
  const unknown=await notice(new Error('fixture read failed'));
  const malformed=await notice({not_jobs:[]});
  const expected='Self-check skipped: a job from an earlier start is still open for worker "local", which takes one job at a time. To see it:\njobs --json --status claimed\nIf "dalan worker run" had that job, start it again: it puts the job back in the queue. If your agent still gets no job here, start a new trial with --home and a new folder.';
  assert.deepEqual(open.said,[expected]);assert.deepEqual(unknown.said,[expected]);assert.deepEqual(malformed.said,[expected]);
  assert.match(none.said[0],/a cancelled job from an earlier start still holds the place of worker "local"/);
  assert.match(none.said[0],/start a new trial with --home and a new folder/);
  assert.doesNotMatch(none.said[0],/jobs --json|To see it/);
  for(const result of [open,none,unknown,malformed]) assert.deepEqual(result.calls,[['cancel','fixture-demo'],['jobs','--json','--status','claimed','--worker','local','--since','all','--limit','1']]);
});

test('a first job that no worker took is withdrawn at the next start, so a worker gets one job and no old report turns up', { timeout: 120_000 }, async () => {
  const ids = [];
  let statuses;
  for (let round = 0; round < 2; round++) {
    const run = await liveTry('first-job-left');
    try {
      await Promise.race([run.until(/Waiting for your worker/), run.finished.then(({ error }) => { throw error ?? new Error('the trial ended'); })]);
      ids.push(/Job (req_[-\w]+) is queued for your worker/.exec(run.fullOut.split('Dalan trial. Home:').at(-1))[1]);
      statuses = ids.map(id => JSON.parse(spawnSync(process.execPath, [dalanBin, 'get', id, '--consumer', 'owner-digest', '--json'],
        { env: { PATH: process.env.PATH, HOME: run.home, DALAN_LOOPBACK: '1', DALAN_AUTH_MODE: 'builtin', DALAN_PORT: String(run.port) }, cwd: runCwd, encoding: 'utf8' }).stdout).status);
    } finally { await run.close(); }
  }
  assert.notEqual(ids[0], ids[1]);
  assert.deepEqual(statuses, ['cancelled', 'queued']);
});

test('a later trial keeps a repaired example, and then does not say that its tests fail', t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-example-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const steps = () => nextSteps({ agent: null, home, cli: 'dalan', ownCommand: (...words) => words.join(' '), example: placeExample(home) });
  assert.match(steps(), /two of three tests fail:/);
  const cart = path.join(home, 'example/src/cart.js');
  fs.writeFileSync(cart, 'export const repaired = true;\n');
  assert.doesNotMatch(steps(), /two of three tests fail/);
  assert.match(steps(), /is from an earlier trial/);
  assert.equal(fs.readFileSync(cart, 'utf8'), 'export const repaired = true;\n');
});
