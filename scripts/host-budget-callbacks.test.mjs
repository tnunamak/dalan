import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HOST_BUDGET_CEILINGS, runHostBudget } from '../src/host-budget.mjs';
import { prepareHostReceipts, writeHostStart, writeHostStop } from '../src/host-budget-receipts.mjs';

function fixture(t, options) {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-host-callbacks-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const writes = [];
  const child = Object.assign(new EventEmitter(), {
    stdin: Object.assign(new EventEmitter(), {write: text => writes.push(text), end: () => {}}),
    stdout: new EventEmitter(), stderr: new EventEmitter(),
  });
  const spawn = t.mock.method(childProcess, 'spawn', () => child);
  syncBuiltinESMExports();
  t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
  const run = runHostBudget({
    dir, enabled: true, budgets: HOST_BUDGET_CEILINGS,
    phases: [{name: 'check', argv: ['/usr/bin/true']}], ...options,
  });
  return {
    child, run, writes,
    frame: event => child.stdout.emit('data', Buffer.from(JSON.stringify(event) + '\n')),
    finish() {
      this.frame({event: 'result', result: {exit: {code: 0}}});
      this.frame({event: 'stopped', stop: {verified: true, remaining_pids: []}});
      child.emit('close', 0);
    },
  };
}

test('a late start notification rejection prevents a success receipt', async t => {
  const notified = Promise.withResolvers();
  const f = fixture(t, {onStarted: () => notified.promise});
  f.frame({event: 'started', phase: 'check'});
  f.finish();
  await new Promise(resolve => setImmediate(resolve));
  notified.reject(new Error('start notification failed'));
  await assert.rejects(f.run, /start notification failed/);
  assert.equal(f.writes.length, 1, 'the closed child is not cancelled again');
});

test('a synchronous output callback throw is returned as a notification error', async t => {
  const f = fixture(t, {onOutputStarted() { throw new Error('output notification failed'); }});
  f.frame({event: 'output_started', phase: 'check'});
  f.finish();
  await assert.rejects(f.run, /output notification failed/);
});

test('a notification that will not settle has a bounded deadline', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(t, {onStarted: () => new Promise(() => {})});
  f.frame({event: 'started', phase: 'check'});
  f.finish();
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(5000);
  await assert.rejects(f.run, /start notification timed out/);
});

test('host admission errors omit raw supervisor stderr', async t => {
  const f = fixture(t);
  f.child.stderr.emit('data', Buffer.from('fixture private path /private/checks/identity.json'));
  f.child.emit('close', 1);
  const result = await f.run;
  assert.equal(result.error, 'host budget admission failed: service unavailable');
  assert.equal(result.exit.code, 125);
});

test('a completed check uses the verified disk receipt when the stop frame is lost',async t=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-host-stop-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const options=prepareHostReceipts({receiptDir:join(root,'receipts'),checkRunId:'check_fixture'});
  const identity={...options,invocationId:'a'.repeat(32)};
  const f=fixture(t,options);
  writeHostStart(identity);
  f.frame({event:'pid',pid:4242});
  f.frame({event:'started',phase:'check'});
  f.frame({event:'result',result:{exit:{code:0},phases:[{name:'check',exit:{code:0},output:''}],usage:{}}});
  writeHostStop({...identity,verified:true,remaining_pids:[]});
  f.child.emit('close',0);
  const result=await f.run;
  assert.equal(result.stop.verified,true);
  assert.equal(result.error,null);
  assert.equal(result.exit.code,0);
  assert.equal(result.usage_complete,true);
});

// The supervisor (host-budget-storage.py) sends a partial frame with a usage
// snapshot every 100 ms for the whole run, even when the check prints nothing.
const quietBudgets = {...HOST_BUDGET_CEILINGS, wall_ms: 1200000, output_bytes: 65536};
const quietFrame = {event: 'partial', phase: 'check', output: '',
  usage: {cpu_ms: 1799999.999, memory_bytes: HOST_BUDGET_CEILINGS.memory_bytes, processes: 1024,
    disk_write_bytes: HOST_BUDGET_CEILINGS.disk_write_bytes, output_bytes: 8454144}};

test('a quiet check that runs its whole wall budget keeps its result and stop receipt', async t => {
  const f = fixture(t, {budgets: quietBudgets});
  f.frame({event: 'pid', pid: 4242});
  f.frame({event: 'started', phase: 'check'});
  for (let i = 0; i < quietBudgets.wall_ms / 100; i++) f.frame(quietFrame);
  f.frame({event: 'result', result: {exit: {code: 1}, phases: [{name: 'check', exit: {code: 1}, output: ''}], usage: quietFrame.usage}});
  f.frame({event: 'stopped', stop: {verified: true, result: 'exit-code', remaining_pids: []}});
  f.child.emit('close', 0);
  const result = await f.run;
  assert.equal(result.error, null, 'routine progress frames are not a transport flood');
  assert.equal(result.exit.code, 1, "the check's own exit code reaches the receipt");
  assert.equal(result.stop.verified, true);
  assert.ok(!f.writes.includes('cancel\n'), 'the running check is not cancelled');
});

test('a supervisor stream far beyond its progress allowance is still cancelled', async t => {
  const f = fixture(t, {budgets: {...quietBudgets, wall_ms: 1000}});
  f.frame({event: 'pid', pid: 4242});
  const flood = JSON.stringify({event: 'partial', phase: 'check', output: 'A'.repeat(65536)}) + '\n';
  for (let i = 0; i < 64; i++) f.child.stdout.emit('data', Buffer.from(flood));
  f.child.emit('close', 0);
  await f.run;
  assert.ok(f.writes.includes('cancel\n'), 'the flood cancels the check');
});
