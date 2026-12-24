import assert from 'node:assert/strict';
import test from 'node:test';
import { Store } from '../src/store.mjs';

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
