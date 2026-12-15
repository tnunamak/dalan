// W2b: a slow bridge must not hide a finished result. Delays are scaled down (budget 300 ms, hard cap 900 ms) from the real 3 s / 6 s.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readInboxPages, INBOX_READ_HARD_CAP_MS } from './inbox.mjs';

const BUDGET = 300, CAP = 900, FIRST_LATE = 450; // 450 ms is past the 300 ms budget, like 4.5 s past 3 s
const receipt = id => ({ id, token: 'cap-' + id });
const many = n => Array.from({ length: n }, (_, i) => receipt('req_' + i));
const stateFor = items => ({ states: items.map(i => ({ request_id: i.id, status: 'finished' })) });
const sleep = ms => new Promise(r => setTimeout(r, ms));
// delays[pageIndex] = ms before answering; null = never answers (until aborted).
const reader = delays => {
  let call = 0; const seen = [];
  const read = (items, timeoutMs, signal) => {
    const delay = delays[call++]; seen.push(timeoutMs);
    if (delay === null) return new Promise((_, reject) => { const stop = () => reject(new Error('abandoned')); signal?.addEventListener('abort', stop, { once: true }); setTimeout(stop, 4000).unref(); });
    return sleep(delay).then(() => stateFor(items));
  };
  return { read, seen };
};
const timed = async fn => { const t = performance.now(); const value = await fn(); return { value, ms: performance.now() - t }; };

test('the hard cap is a named constant under the hook kill', () => {
  assert.equal(INBOX_READ_HARD_CAP_MS, 6000);
  assert.ok(INBOX_READ_HARD_CAP_MS < 10000);
});

test('a first page that answers after budgetMs is still returned; the silent page is named', async () => {
  const { read } = reader([FIRST_LATE, null]);
  const { value, ms } = await timed(() => readInboxPages(many(501), read, { budgetMs: BUDGET, hardCapMs: CAP }));
  assert.equal(value.states.length, 500);
  assert.deepEqual(value.partial_read, { failed_pages: [2], unresolved_receipts: 1 });
  assert.equal(value.error, undefined);
  assert.ok(ms >= FIRST_LATE - 20 && ms < FIRST_LATE + BUDGET + 200, `ended after ${Math.round(ms)} ms`);
});

test('after the first page answers the read ends budgetMs later, not at the hard cap', async () => {
  const { read } = reader([20, 20, null]);
  const { value, ms } = await timed(() => readInboxPages(many(1001), read, { budgetMs: BUDGET, hardCapMs: CAP }));
  assert.equal(value.states.length, 1000);
  assert.deepEqual(value.partial_read, { failed_pages: [3], unresolved_receipts: 1 });
  assert.ok(ms >= BUDGET - 20 && ms < CAP - 150, `ended after ${Math.round(ms)} ms`);
});

test('when no page ever answers the read ends at the hard cap with an error', async () => {
  const { read, seen } = reader([null]);
  const { value, ms } = await timed(() => readInboxPages(many(3), read, { budgetMs: BUDGET, hardCapMs: CAP }));
  assert.deepEqual(value.states, []);
  assert.ok(value.error, 'a silent bridge is an error, not an empty inbox');
  assert.ok(ms >= CAP - 20 && ms < CAP + 300, `ended after ${Math.round(ms)} ms`);
  assert.ok(seen[0] <= CAP, 'the per-page timeout is the time left to the hard cap');
});

test('the recovery caller short budget still ends quickly', async () => {
  const { read } = reader([null]);
  const { value, ms } = await timed(() => readInboxPages(many(3), read, { budgetMs: 100, hardCapMs: 100 }));
  assert.ok(value.error);
  assert.ok(ms < 400, `ended after ${Math.round(ms)} ms`);
});

test('the cap can count from an origin already in the past', async () => {
  const { read } = reader([null]);
  const { ms } = await timed(() => readInboxPages(many(1), read, { budgetMs: BUDGET, hardCapMs: CAP, originMs: performance.now() - (CAP - 150) }));
  assert.ok(ms < 400, `ended after ${Math.round(ms)} ms`);
});
