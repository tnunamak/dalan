import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as turn } from 'node:timers/promises';
import { AsStore } from './as-store.mjs';
import { waitForChildExit } from './child-exit.mjs';
import { sweepChildren } from './child-registry.mjs';

test('rollback failure cannot replace the error that stopped the transaction', () => {
  const primary = Object.assign(new Error('transaction could not finish'), { code: 'SQLITE_BUSY' });
  const rollback = new Error('rollback also unavailable');
  const fake = { db: { exec(sql) { if (sql === 'ROLLBACK') throw rollback; } } };
  assert.throws(() => AsStore.prototype.tx.call(fake, () => { throw primary; }),
    error => error === primary && error.rollbackError === rollback);
});

test('an already-exited child with no open pipes does not wait for a missed close event', async () => {
  const child = Object.assign(new EventEmitter(), { pid: 100, exitCode: 0, signalCode: null });
  const result = await Promise.race([
    waitForChildExit(child).then(() => 'settled'),
    turn('not settled'),
  ]);
  assert.equal(result, 'settled');
});

test('cleanup never sends a signal when the recorded child start identity is unavailable', async t => {
  const registry = mkdtempSync(join(tmpdir(), 'dalan-registry-'));
  t.after(() => rmSync(registry, { recursive: true, force: true }));
  const file = join(registry, '90.json');
  writeFileSync(file, JSON.stringify({ pid: 90, owner: 91, cmd: 'fixture bridge', start: null }));
  const calls = [];
  await sweepChildren({ registry, processCmd: pid => pid === 91 ? { state: 'absent' } :
    { state: 'present', command: 'fixture bridge', start: 'measured-start' },
    kill: (...args) => calls.push(args), graceMs: 0,
  });
  assert.deepEqual(calls, []);
  assert.equal(existsSync(file), true);
});
