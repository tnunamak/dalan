import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { memoryOf, memoryWatch, tooMuch } from './worker-memory.mjs';
import { runner, world } from './test-support/worker-run-world.mjs';

const GB = 1024 ** 3;
test('heavy work is stopped only when the computer suffers', () => {
  const total = 16 * GB;
  assert.equal(tooMuch({ total, short: false, used: 15 * GB }), false, 'a big build on a computer with room goes on');
  assert.equal(tooMuch({ total, short: true, used: 7 * GB }), false, 'another program took the memory');
  assert.equal(tooMuch({ total, short: true, used: 9 * GB }), true);
  assert.equal(tooMuch({ total, short: false, used: 17 * GB }), true, 'it holds more than the computer has');
});
test('one short peak stops nothing, and a computer with room is not searched', () => {
  const rooms = ['short', 'tight', 'short', 'short', 'roomy'];
  let looks = 0;
  const look = memoryWatch(() => { looks++; return []; }, { total: 16 * GB, room: () => rooms.shift(), used: () => 12 * GB });
  assert.deepEqual([look(), look(), look()], [null, null, null]);
  assert.equal(look(), "it and the programs that it started held 12.0 GB of memory, more than half of this computer's 16.0 GB, and the computer was running out");
  assert.equal(look(), null);
  assert.equal(looks, 4);
});
test('the memory of a process is read on this system', async () => {
  const child = spawn(process.execPath, ['-e', 'const b = Buffer.alloc(200 * 1024 ** 2, 1); console.log(1); setInterval(() => b[0]++, 1000)'], { stdio: ['ignore', 'pipe', 'ignore'] });
  try {
    await new Promise(resolve => child.stdout.once('data', resolve));
    const held = memoryOf([child.pid]);
    assert.ok(held > 200 * 1024 ** 2 && held < 450 * 1024 ** 2, `${held}`);
    assert.equal(memoryOf([999999999]), 0);
  } finally { child.kill('SIGKILL'); }
});
test('a job that takes too much memory with its helper program is stopped, and its sender reads why', async t => {
  const w = await world(), id = await w.send(t, 'heavy'), run = runner(t, w, { env: { DALAN_TEST_WORKER_RUN_MEMORY: '400MB short' } });
  await run.says(/blocked: the command of worker "w1" was stopped by Dalan to protect this computer: it and the programs that it started held 0\.\d GB of memory/);
  const job = await w.job(id);
  assert.equal(job.report.outcome, 'blocked');
  assert.match(job.report.summary, /more than half of this computer's 0\.4 GB, and the computer was running out\. Sending the job again[\s\S]*heavy work/);
});
test('the same job goes on where the computer has room', async t => {
  const w = await world(), id = await w.send(t, 'heavy'), run = runner(t, w, { options: ['--max', '5s'], env: { DALAN_TEST_WORKER_RUN_MEMORY: '400MB tight' } });
  await run.says(/was stopped at the time limit of 5s/);
  assert.doesNotMatch(JSON.stringify(await w.job(id)), /memory/);
});
