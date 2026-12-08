import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { callT3, preAcceptAuthRejection } from './t3.mjs';

test('the failed command remains visible when process cleanup also fails', async t => {
  if (process.platform === 'win32') return t.skip('no process groups on this platform');
  const cleanup = Object.assign(new Error('cleanup temporarily unavailable'), { code: 'EIO' });
  const fake = new EventEmitter();
  const fakePid = 1001;
  Object.assign(fake, {
    pid: fakePid, stdout: new EventEmitter(), stderr: new EventEmitter(),
    stdin: Object.assign(new EventEmitter(), { end() {
      queueMicrotask(() => { fake.stderr.emit('data', Buffer.from('invalid session credential')); fake.emit('close', 1, null); });
    } }),
  });
  const spawn = t.mock.method(childProcess, 'spawn', () => fake);
  const kill = t.mock.method(process, 'kill', (pid, signal) => {
    assert.equal(pid, -fakePid);
    assert.equal(signal, 'SIGKILL');
    throw cleanup;
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(callT3([], ''), error => error.exitCode === 1 &&
      error.cleanupError === cleanup && /t3code exit 1/.test(error.message) &&
      !preAcceptAuthRejection(error));
    assert.equal(spawn.mock.callCount(), 1);
    assert.equal(kill.mock.callCount(), 1);
  } finally {
    spawn.mock.restore();
    kill.mock.restore();
    syncBuiltinESMExports();
  }
});
