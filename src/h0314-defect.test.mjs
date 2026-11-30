import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

test('a recent-claim hint is not a full worker lane', () => {
  const source = readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
  const start = source.indexOf('function batchCapacityReply(');
  assert.ok(start >= 0);
  const end = source.indexOf('\n}', start);
  assert.ok(end > start);
  const reply = (free_lanes, ready, recent) => runInNewContext(
    source.slice(start, end + 2) + '\nbatchCapacityReply("list_pending", {}, {worker:"fixture",subject:"fixture"});',
    {
      batchClaimProfile: true, quiescing: false, redeliveryLimits: {}, claimCapacity: 7,
      store: {
        laneState: () => ({free_lanes}), listPending: () => ready ? [{}] : [],
        claimHint: () => 1, recentClaimCount: () => recent, paused: () => false,
      },
    },
  );
  const limited = reply(7, true, 1);
  assert.equal(limited.free_lanes, 7);
  assert.equal(limited.ready_queued, 1);
  assert.match(limited.next_action, /recent acquisitions/i);
  assert.doesNotMatch(limited.next_action, /finish one/i);
  assert.match(reply(0, true, 1).next_action, /finish one/i);
  assert.match(reply(7, false, 1).next_action, /no ready/i);
  assert.equal(reply(7, true, 0).next_action, 'claim with next=1 now');
});
