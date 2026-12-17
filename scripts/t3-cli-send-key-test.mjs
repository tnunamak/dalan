#!/usr/bin/env node
// Racing keyed `threads send` calls: the projection snapshot is not a transaction, so the durable send-key record
// must admit exactly one payload per (thread, key). A conflicting racer is refused before dispatch, an exact racer
// waits and is answered as a replay once the winner is accepted, and a stale pending record is taken over only by
// the same payload.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimSendKey, readSendKey, settleSendKey } from '../src/t3-cli.mjs';

const baseDir = await mkdtemp(join(tmpdir(), 'dalan-send-key-'));
const key = payloadDigest => ({ threadId: 'thread-1', keyDigest: 'a'.repeat(64), payloadDigest, messageId: `m-${payloadDigest}`, commandId: `c-${payloadDigest}` });
try {
  // Conflicting payloads racing for one key: exactly one records, the other is refused.
  const raced = await Promise.allSettled([claimSendKey(baseDir, key('one')), claimSendKey(baseDir, key('two'))]);
  assert.equal(raced.filter(r => r.status === 'fulfilled' && r.value.state === 'claimed').length, 1);
  const refused = raced.find(r => r.status === 'rejected');
  assert.equal(refused.reason.code, 'T3_IDEMPOTENCY_CONFLICT');
  const winner = raced.find(r => r.status === 'fulfilled').value;

  // The exact payload racing the winner waits, then replays once the winner is accepted; it never claims.
  const exact = claimSendKey(baseDir, key(winner.record.payloadDigest));
  await new Promise(resolve => setTimeout(resolve, 50));
  await settleSendKey(winner, true);
  assert.equal((await exact).state, 'replayed');
  assert.equal((await readSendKey(baseDir, key('one').keyDigest)).state, 'accepted');
  await assert.rejects(claimSendKey(baseDir, key('other')), error => error.code === 'T3_IDEMPOTENCY_CONFLICT');

  // A pre-dispatch failure drops the record, so the key can be claimed again.
  const second = { ...key('one'), keyDigest: 'b'.repeat(64) };
  const dropped = await claimSendKey(baseDir, second);
  await settleSendKey(dropped, false);
  assert.equal(await readSendKey(baseDir, second.keyDigest), null);
  const reclaimed = await claimSendKey(baseDir, second);
  assert.equal(reclaimed.state, 'claimed');

  // A stale pending record (owner died mid-dispatch) is taken over by the same payload, never by a conflicting one.
  await assert.rejects(claimSendKey(baseDir, { ...second, payloadDigest: 'two' }, { waitMs: 10, staleMs: 0 }),
    error => error.code === 'T3_IDEMPOTENCY_CONFLICT');
  const takeover = await claimSendKey(baseDir, second, { waitMs: 1000, staleMs: 0 });
  assert.equal(takeover.state, 'claimed');
  assert.notEqual(takeover.record.token, reclaimed.record.token);
  console.log('PASS t3-cli send-key record admits one payload per key under racing claims');
} finally {
  await rm(baseDir, { recursive: true, force: true });
}
