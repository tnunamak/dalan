// server.mjs:4220 wakes a waiter only for `supersedes`, not for a correction that withdraws the earlier job.
// A person sees: a wait on the replaced job hangs until its timeout.
// Order: submit A; owner attaches a wait on A; submit B that revises A with withdraw_prior.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bridge, job, sleep, short } from './test-support/running-bridge.mjs';
for (const kind of ['supersede', 'withdraw'])
test(`an attached wait on a job replaced by ${kind} returns at once`, async t => {
  const b = await bridge(t, {});
  const token = 'o'.repeat(64);
  const submit = (id, extra = {}) => b.admin('/submit', { method: 'POST', body: { assignment: job(id), owner_token: token, queue_anyway: true, delivery: 'none', consumer: 'owner-digest', ...extra } });
  assert.equal((await submit('req_s2_a')).status, 200);
  const started = Date.now();
  const waiting = b.admin('/wait?id=req_s2_a&timeout=20', { token });
  await sleep(500);
  const r = await submit('req_s2_b', kind === 'supersede' ? { supersedes: { target_id: 'req_s2_a', target_token: token } }
    : { revises: { prior_id: 'req_s2_a', prior_token: token, withdraw_prior: true }, command_key: 'k-s2' });
  assert.equal(r.status, 200, short(r));
  const reply = await waiting, ms = Date.now() - started;
  console.log('# wait returned after', ms, 'ms', reply.body.status, reply.body.cancelled_reason);
  assert.ok(ms < 5000, `waiter woke only after ${ms} ms`);
});
