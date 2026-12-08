import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { compileFunction } from 'node:vm';

// Exercise the real reply projection with synthetic capacity facts only.
// No server, store, worker or request handler is loaded.
const source = readFileSync(new URL('./server.mjs', import.meta.url), 'utf8');
const start = source.indexOf('function batchCapacityReply(');
const end = source.indexOf('// Result guidance only;', start);
assert(start >= 0 && end > start);
const build = compileFunction(source.slice(start, end) + '\nreturn batchCapacityReply;',
  ['batchClaimProfile', 'batchRoom', 'quiescing', 'store', 'logPendingReply']);

function reply(room) {
  const project = build(true, () => ({ ready: [{}], evidence: {}, desired: 0, next: 0, gap_wait_ms: 0, ...room }),
    () => false, { paused: () => false }, () => assert.fail('the pure fixture must not record a listing'));
  return project('list_pending', {}, { worker: 'fixture', subject: 'fixture' }, null,
    () => assert.fail('the pure fixture must not dispatch a job'));
}

test('a suggested retry delay with free lanes is distinct from full lanes', () => {
  const gap = reply({ free_lanes: 7, available: 0, gap_wait_ms: 1_250 });
  assert.equal(gap.dispatch_reason, 'claim_gap');
  assert.equal(gap.free_lanes, 7);
  assert.equal(gap.ready_queued, 1);
  assert.match(gap.next_action, /retry claiming/i);
  assert.doesNotMatch(gap.next_action, /finish one/i);

  const full = reply({ free_lanes: 0, available: 0 });
  assert.equal(full.dispatch_reason, 'lanes_full');
  assert.match(full.next_action, /finish one/i);

  const empty = reply({ free_lanes: 7, available: 7, ready: [] });
  assert.equal(empty.dispatch_reason, 'no_ready_work');
  assert.match(empty.next_action, /no ready/i);
});
