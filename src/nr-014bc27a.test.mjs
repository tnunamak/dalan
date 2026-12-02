import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { lifecycleMetrics } from './lifecycle.mjs';
import { beginMcpEventStream } from './mcp-sse.mjs';

test('calendar-invalid metrics timestamps are rejected before querying storage', () => {
  const store = {
    nowMs: () => Date.parse('2026-12-01T00:00:00Z'),
    limits: {},
    db: { prepare() { assert.fail('invalid date must not query the database'); } },
  };
  assert.throws(() => lifecycleMetrics(store, { since: '2026-02-30T12:00:00+01:00' }),
    /since must be an RFC 3339 time with offset/);
});

test('a scheduled heartbeat stops the timer on a synchronous socket write failure', () => {
  const res = new EventEmitter();
  let beat, clears = 0, writes = 0;
  res.writeHead = () => {};
  res.write = () => { if (++writes > 1) throw new Error('fixture socket closed'); };
  const stream = beginMcpEventStream(res, {
    setIntervalFn(fn) { beat = fn; return 42; },
    clearIntervalFn(timer) { assert.equal(timer, 42); clears++; },
  });
  assert.doesNotThrow(() => beat());
  beat();
  assert.equal(writes, 2);
  assert.equal(clears, 1);
  assert.equal(stream.finish('{}'), 0);
});
