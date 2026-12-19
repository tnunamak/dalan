import assert from 'node:assert/strict';
import test from 'node:test';
import { bestWarmStatusCpuMs } from './lib/status-cpu-budget.mjs';

const samples = (wall, cpuUs) => Array.from({length: 5}, (_, i) => ({ms: wall+i, cpuUs: cpuUs+i}));
test('status accepts delayed scheduling but rejects planted warm CPU work', () => {
  assert.ok(bestWarmStatusCpuMs(samples(900, 45000), 5) <= 300);
  assert.ok(bestWarmStatusCpuMs(samples(900, 715000), 5) > 300);
  assert.throws(() => bestWarmStatusCpuMs(samples(900, NaN), 5), /receipt/);
});
