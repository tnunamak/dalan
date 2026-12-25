import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEmptyLookTracker, emptyLookReason, EMPTY_LOOK_WINDOW_MS } from './worker-empty-look.mjs';
import { formatStatusSummary } from './status-summary.mjs';

test('empty look remembers only aggregate observations and clears on a grant', () => {
  let now = 1000;
  const known = new Set(['synthetic']);
  const tracker = createEmptyLookTracker({ knownWorker: name => known.has(name), now: () => now });
  const reply = { reason: 'unstarted_claim_limit', free_lanes: 6, ready_queued: 10, private: 'not retained' };
  const original = JSON.stringify(reply);
  tracker.refused('synthetic', reply);
  now += 1000;
  tracker.refused('synthetic', reply);
  assert.equal(JSON.stringify(reply), original);
  assert.deepEqual(tracker.snapshot('synthetic'), {
    observed_at: new Date(now).toISOString(), reason: 'unstarted_claim_limit',
    free_lanes: 6, ready_queued: 10, consecutive: 2,
  });
  tracker.refused('unknown', reply);
  tracker.refused('synthetic', { reason: 'no_ready_work', free_lanes: 6, ready_queued: 0 });
  tracker.refused('synthetic', { reason: 'unexpected private text', free_lanes: 6, ready_queued: 10 });
  assert.equal(tracker.snapshot('unknown'), null);
  assert.equal(tracker.snapshot('synthetic').consecutive, 2);
  tracker.granted('synthetic');
  assert.equal(tracker.snapshot('synthetic'), null);
  tracker.refused('synthetic', reply);
  known.delete('synthetic');
  assert.equal(tracker.snapshot('synthetic'), null);
});

test('empty look is relevant only with current ready work, room and a fresh clock', () => {
  const now = 1000;
  const tracker = createEmptyLookTracker({ knownWorker: () => true, now: () => now });
  tracker.refused('synthetic', { reason: 'paused', free_lanes: 8, ready_queued: 10 });
  const offer = { free_lanes: 8, ready_queued_gross: 10, last_empty_look: tracker.snapshot('synthetic') };
  assert.equal(emptyLookReason(offer, now).reason, 'claims were paused');
  assert.equal(emptyLookReason({ ...offer, free_lanes: 0 }, now), null);
  assert.equal(emptyLookReason({ ...offer, ready_queued_gross: 0 }, now), null);
  assert.equal(emptyLookReason(offer, now + EMPTY_LOOK_WINDOW_MS - 1).consecutive, 1);
  assert.equal(emptyLookReason(offer, now + EMPTY_LOOK_WINDOW_MS), null);
  const status={worker_pull_offers:{synthetic:offer}};
  const summary=when=>formatStatusSummary(status,{home:'synthetic',now:when});
  assert.match(summary(now),/synthetic looked .*claims were paused/);
  assert.doesNotMatch(summary(now+EMPTY_LOOK_WINDOW_MS),/synthetic looked/);
});
