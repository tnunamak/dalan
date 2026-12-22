import assert from 'node:assert/strict';
import test from 'node:test';
import { ownedHeartbeatPids, waitForOwnedHeartbeat } from './sandbox-owned-heartbeat.mjs';

test('launcher argv and root-only samples do not prove the detached writer started', async () => {
  const marker = 'owned';
  const argv = ' 99 wrapper node -e owned_ROOT owned_WRITER\n';
  const root = '101 owned_ROOT\n';
  const writer = '102 owned_WRITER\n';
  const both = argv + root + writer;
  assert.equal(ownedHeartbeatPids(argv + root, marker), null);
  let time = 0;
  let reads = 0;
  assert.deepEqual(await waitForOwnedHeartbeat(marker, {
    read: () => ++reads === 3 ? both : argv + root,
    now: () => time, sleep: async ms => { time += ms; },
  }), [101, 102]);
  assert.equal(reads, 3);
  assert.equal(await waitForOwnedHeartbeat(marker, {
    read: () => argv + root, timeoutMs: 50,
    now: () => time, sleep: async ms => { time += ms; },
  }), null);
  assert.deepEqual(ownedHeartbeatPids(both, marker), [101, 102]);
});
