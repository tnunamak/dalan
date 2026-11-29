import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareInChild } from '../src/prepared-node-modules.mjs';

test('preparation deadline rejects even when close never fires', async t => {
  const base = mkdtempSync(join(tmpdir(), 'dalan-prepare-deadline-'));
  const children = [];
  const signals = [];
  const spawn = t.mock.method(childProcess, 'spawn', () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 10000 + children.length,
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    children.push(child);
    return child;
  });
  const kill = t.mock.method(process, 'kill', (...args) => { signals.push(args); return true; });
  syncBuiltinESMExports();
  let sentinel;
  try {
    const options = { root: base, base, key: 'fixture', flags: [], timeoutMs: 5, env: {} };
    const timeout = { code: 'dependencies_install_failed', message: /timed out/ };
    const watchdog = new Promise((_, reject) => {
      sentinel = setTimeout(() => reject(new Error('fixture deadline did not settle')), 300);
    });
    const first = prepareInChild(options);
    assert.strictEqual(prepareInChild(options), first, 'concurrent callers join before deadline');
    const oldStage = join(base, '.stage-10000-fixture');
    mkdirSync(oldStage);
    await assert.rejects(Promise.race([first, watchdog]), timeout);
    assert.equal(existsSync(oldStage), true, 'timeout must not clean a live child stage');
    assert.deepEqual(signals, [[-10000, 'SIGKILL']]);
    const retry = prepareInChild(options);
    assert.notStrictEqual(retry, first);
    assert.equal(children.length, 2);
    const nextStage = join(base, '.stage-10001-fixture');
    mkdirSync(nextStage);
    children[0].emit('close', null);
    assert.equal(existsSync(oldStage), false, 'late close cleans only its stage');
    assert.equal(existsSync(nextStage), true);
    await assert.rejects(Promise.race([retry, watchdog]), timeout);
    assert.deepEqual(signals, [[-10000, 'SIGKILL'], [-10001, 'SIGKILL']]);
  } finally {
    clearTimeout(sentinel);
    spawn.mock.restore();
    kill.mock.restore();
    syncBuiltinESMExports();
    rmSync(base, { recursive: true, force: true });
  }
});
