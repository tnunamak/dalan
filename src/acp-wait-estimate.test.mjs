import test from 'node:test';
import assert from 'node:assert/strict';
import { expectedWait, withExpectedWait } from './acp-bridge.mjs';

const status = (queued_ahead, free_lanes) => ({
  median_job_minutes: 10,
  by_worker: { muse: {} },
  dispatch: { by_worker: { muse: { queued_ahead, free_lanes, state: 'ready' } } },
});

test('M-329: empty queue with a free lane estimates no wait, not one median job', () => {
  assert.equal(expectedWait(status(0, 1), 'muse', { includeSelf: true }).minutes_estimate, 0);
  assert.match(withExpectedWait('Queued.', status(0, 1), 'muse', { includeSelf: true }), /Expected wait: 0 minutes\./);
});

test('M-329: only jobs ahead count toward the wait', () => {
  assert.equal(expectedWait(status(1, 1), 'muse', { includeSelf: true }).minutes_estimate, 10);
  assert.equal(expectedWait(status(1, 2), 'muse', { includeSelf: true }).minutes_estimate, 0);
  assert.equal(expectedWait(status(2, 2), 'muse', { includeSelf: true }).minutes_estimate, 10);
  assert.equal(expectedWait(status(3, 2), 'muse', { includeSelf: true }).minutes_estimate, 10);
});
