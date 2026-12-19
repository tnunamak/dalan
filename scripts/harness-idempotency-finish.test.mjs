import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Store } from '../src/store.mjs';

test('an accepted report without its retained finish receipt is not replayable or a recoverable conflict', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-finalize-receipt-'));
  const file = join(dir, 'fixture.sqlite');
  let now = 1800000000000;
  const open = () => new Store(file, { now: () => now });
  let store = open();
  t.after(() => { store.db.close(); rmSync(dir, { recursive: true, force: true }); });
  const id = 'req-idempotency-finish-dec18a', subject = 'inert-worker-dec18a';
  const payload = {
    schema_version: 1, request_id: id, brief: 'Record one fixture result', inputs: [], scope_paths: [],
    execution_scope: 'read-only', expected_output: 'evidence',
    protocol: { profile: 'job-v0', source: 'fixture', scope: 'read', policy: 'fixed',
      destination: 'owner', retain_until_ms: now + 86400000 },
  };
  store.submit(payload, { mode: 'none' }, null, 'inert-owner-dec18a', false, null, 'normal', null, payload, null, 'dot', 'worker');
  const claim = store.claim(id, 'fixture', subject, 8, null, 'dot', 'fixture-acquisition-dec18a', 1000,
    { key: 'claim', revision: store.protocolRevision(id) });
  const ctx = { key: 'finalize', revision: store.protocolRevision(id), epoch: claim.epoch, args: { artifact_ids: [] } };
  const result = JSON.stringify({ source: 'fixture', policy: 'fixed', value: 'original' });
  const finish = (body, command = ctx) =>
    store.finish(id, claim.claim_id, 'completed', 'Fixture report', body, subject, null, 'dot', command);
  const committed = finish(result); // Discard the transport reply; keep the known fixture receipt for verification.
  const facts = () => ({
    facts: store.protocolFacts(id), revision: store.protocolRevision(id),
    reports: store.db.prepare('SELECT * FROM reports WHERE request_id=?').all(id),
    receipts: store.db.prepare('SELECT * FROM claim_command_receipts WHERE job=? ORDER BY command_key').all(id),
    notifications: store.db.prepare('SELECT * FROM notifications WHERE request_id=? ORDER BY id').all(id),
  });
  const before = facts();
  now += 1000; // A completed readback is distinct from authority to renew at lease equality.
  store.db.close();
  store = open();
  assert.deepEqual(finish(result, { ...ctx, key: 'advisory-replay-key' }), committed);
  assert.throws(() => finish(result, { ...ctx, epoch: claim.epoch + 1 }), { code: 'stale_authority' });
  assert.throws(() => finish(result + ' '), { code: 'already_accepted' });
  assert.deepEqual(facts(), before);
  store.db.prepare('DELETE FROM claim_command_receipts WHERE job=? AND command_key=?').run(id, ctx.key);
  const missing = facts();
  assert.throws(() => finish(result), { code: 'retained_receipt_required' });
  assert.throws(() => finish(result + ' '), { code: 'retained_receipt_required' });
  assert.deepEqual(facts(), missing);
  assert.equal(missing.reports.length, 1);
  assert.equal(missing.reports[0].result, result);
});
