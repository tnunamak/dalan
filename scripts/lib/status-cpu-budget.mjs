import assert from 'node:assert/strict';

export function bestWarmStatusCpuMs(samples, expected) {
  assert.equal(samples.length, expected, 'incomplete warm status samples');
  assert.ok(samples.every(({cpuUs}) => Number.isSafeInteger(cpuUs) && cpuUs > 0),
    'missing or invalid status response CPU receipt');
  return Math.min(...samples.map(({cpuUs}) => cpuUs)) / 1000;
}
