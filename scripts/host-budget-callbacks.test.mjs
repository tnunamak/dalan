import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HOST_BUDGET_CEILINGS, runHostBudget } from '../src/host-budget.mjs';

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
