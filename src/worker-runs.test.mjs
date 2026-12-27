import test from 'node:test';
import assert from 'node:assert/strict';
import {parseWorkerRuns} from './worker-runs.mjs';

test('worker-reported exits are whole OS exit statuses, including shell signal statuses', () => {
  for (const exit_code of [0, 1, 128, 137, 255])
    assert.equal(parseWorkerRuns([{command:'example',exit_code}]).runs[0].exit_code,exit_code);
  for (const exit_code of [-1, 256, Number.MAX_SAFE_INTEGER, 1.5])
    assert.throws(()=>parseWorkerRuns([{command:'example',exit_code}]),/invalid runs: exit_code/);
});
