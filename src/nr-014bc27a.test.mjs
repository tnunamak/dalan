import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import http from 'node:http';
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
  res.destroy = () => { res.destroyed = true; res.emit('close'); };
  const stream = beginMcpEventStream(res, {
    setIntervalFn(fn) { beat = fn; return 42; },
    clearIntervalFn(timer) { assert.equal(timer, 42); clears++; },
  });
  assert.doesNotThrow(() => beat());
  beat();
  assert.equal(writes, 2);
  assert.equal(clears, 1);
  assert.equal(res.destroyed, true);
  assert.equal(stream.finish('{}'), 0);
});

test('a failed heartbeat closes the HTTP response and aborts its waiting handoff', { timeout: 5_000 }, async () => {
  let ready;
  const response = new Promise(resolve => { ready = resolve; });
  const server = http.createServer((req, res) => {
    let beat, clears = 0, writes = 0;
    const write = res.write.bind(res);
    res.write = (...args) => {
      if (++writes === 2) throw new Error('one-shot write failure');
      return write(...args);
    };
    const stream = beginMcpEventStream(res, {
      setIntervalFn(fn) { beat = fn; return 42; },
      clearIntervalFn() { clears++; },
    });
    const controller = new AbortController();
    res.once('close', () => controller.abort());
    if (res.destroyed) controller.abort();
    ready({ res, beat, stream, controller, clears: () => clears });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const request = http.get(`http://127.0.0.1:${server.address().port}`, res => {
    res.on('error', () => {});
    res.resume();
  });
  request.on('error', () => {}); // The forced disconnect is the expected client outcome.
  try {
    const state = await response;
    const closed = once(state.res, 'close');
    state.beat();
    assert.equal(state.res.destroyed, true, 'a stopped timer must not leave the transport open');
    await closed;
    assert.equal(state.controller.signal.aborted, true);
    assert.equal(state.clears(), 1);
    assert.equal(state.stream.finish('{}'), 0);
  } finally {
    request.destroy();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

test('local trial response is SSE only after receiving stream bytes', { timeout: 30_000 }, async () => {
  const { harness } = await import('../scripts/fault-cancel-finish-e2e.mjs');
  const method = 'initialize';
  const input = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'local-fixture', version: '0' } };
  const prior = process.env.DALAN_TRIAL_SSE;
  async function open(label, trial) {
    process.env.DALAN_TRIAL_SSE = trial ? '1' : '0';
    try { return await harness(label); }
    finally {
      if (prior === undefined) delete process.env.DALAN_TRIAL_SSE;
      else process.env.DALAN_TRIAL_SSE = prior;
    }
  }

  const ordinary = await open('ordinary-wire', false);
  try {
    await ordinary.start();
    const wire = await ordinary.rpc(method, input, { dropAfterHeaders: true, streamableAccept: true });
    assert.match(wire.contentType, /^application\/json(?:;|$)/i);
    assert.equal(wire.eventStreamBytes, 0);
    assert.deepEqual(await ordinary.rpc(method, input, { dropAfterHeaders: true }), { headersOnly: true });
  } finally {
    await ordinary.close();
  }

  const trial = await open('trial-wire', true);
  try {
    await trial.start();
    const wire = await trial.rpc(method, input, { dropAfterHeaders: true, streamableAccept: true });
    assert.match(wire.contentType, /^text\/event-stream(?:;|$)/i);
    assert.ok(wire.eventStreamBytes > 0, 'headers alone are not proof of a streamed response');
    // An ordinary request that discards its body is still a separate control.
    assert.deepEqual(await trial.rpc(method, input, { dropAfterHeaders: true }), { headersOnly: true });
  } finally {
    await trial.close();
  }
});
