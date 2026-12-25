import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.mjs';
import { formatStatusSummary } from '../src/status-summary.mjs';

test('retirement guidance says it ends the held job rather than requeueing it', () => {
  for (const reason of ['quiet', 'owner_abandoned: fixture']) {
    const projected = Store.prototype.stopUnprovedView.call({
      stopUnprovedHold: () => ({ epoch: 1, reason }),
      isProtocolJob: () => false,
      heldLaneFreesAlone: () => false,
    }, { state: 'active', request_id: 'fixture', claim_id: 'fixture' });
    assert.match(projected.stop_unproved.remedy, /ends the job and frees only its lane/);
    assert.match(projected.stop_unproved.remedy, /submit a new job for any further work/);
  }
});

test('status describes cancelled places with a host check awaiting stop proof', () => {
  const host = { taken: 'until its host check is stopped', freed_by: null };
  const lease = { taken: 'until the next check of its lease, which is over', freed_by: null };
  const summary = places => formatStatusSummary({ lease_recovery: { by_worker: {
    fixture: { cancelled_places: places },
  } } }, { home: 'fixture' });
  assert.match(summary([host]), /It stays taken until the host check is proved stopped\./);
  assert.doesNotMatch(summary([host]), /It comes free by itself/);
  assert.match(summary([host, lease]), / 1 stays taken until the host check is proved stopped\. 1 comes free by itself\./);
  assert.doesNotMatch(summary([host, lease]), /They come free by themselves/);
  assert.match(summary([lease]), /It comes free by itself/);
  const unproved = { taken: 'until its stop is proved', freed_by: 'the owner' };
  assert.match(summary([host, unproved]), /1 stays taken until the host check is proved stopped\. 1 stays taken because nothing proves that its run stopped; to free it: .* retire list/, 'the way to free a place is still named');
});
