// pull-queue.mjs:343 compares the stored (capped) lease with the uncapped request.
// A person sees: with a per-worker lease cap, a worker that lost the claim reply gets "acquisition_id conflict"; the job waits out its lease.
// Order: submit a policy work order; claim(acquisition_id); reply lost; the same claim again.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridge, job, short } from './test-support/running-bridge.mjs';
for (const [name, limits] of [['no per-worker lease cap', null], ['worker_claim_lease_ms set', { worker_claim_lease_ms: { dot: 600000 } }]])
test(`exact retry of a policy work-order claim returns the same claim (${name})`, async t => {
  const b = await bridge(t, { limits });
  const a = job('req_b3_job', { valid_until: new Date(Date.now() + 3600000).toISOString() });
  const s = await b.admin('/submit', { method: 'POST', body: { delivery: 'none', assignment: a, owner_token: 'o'.repeat(64), consumer: 'owner-digest', execution: 'worker', routing: { version: 1, allowed_workers: ['dot'], fan_out: 1 } } });
  assert.ok(s.body.work_order_id, short(s));
  const args = { request_id: 'req_b3_job', claimant: 'dot', acquisition_id: 'run-1' };
  const first = await b.rpc('claim', args); assert.ok(first.claim_id, short(first));
  const retry = await b.rpc('claim', args);
  console.log('# retry ->', short(retry));
  assert.equal(retry.claim_id, first.claim_id, retry.error);
});
