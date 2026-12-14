import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Deadman } from '../src/deadman.mjs';

const token = 'fixture dead-man heartbeat token'.padEnd(40, 'x');
const minute = 60_000;

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'dalan-deadman-fixture-'));
  const dbFile = path.join(root, 'deadman.db');
  let wall = 1_800_000_000_000, elapsed = 0;
  const monitors = [];
  t.after(async () => {
    for (const monitor of monitors) await monitor.close();
    await rm(root, { recursive: true, force: true });
  });
  return {
    open(options = {}) {
      const monitor = new Deadman({ dbFile, token, now: () => wall, elapsedNow: () => elapsed, ...options });
      monitors.push(monitor);
      return monitor;
    },
    advance(ms) { wall += ms; elapsed += ms; },
    adjustClock(ms) { wall += ms; }
  };
}

test('interval callbacks coalesce while a tick is in flight and stop on close', async t => {
  const h = await fixture(t);
  let fire, stopped = false;
  const m = h.open({ scheduleTick(run) { fire = run; return () => { stopped = true; }; } });
  await m.start({ port: 0 });
  assert.equal(typeof fire, 'function');
  const tick = Promise.withResolvers();
  const ticks = t.mock.method(m, 'tick', () => tick.promise);
  fire(); fire(); fire();
  assert.equal(ticks.mock.callCount(), 1);
  tick.resolve();
  await tick.promise;
  fire();
  assert.equal(ticks.mock.callCount(), 2);
  await m.close();
  assert.equal(stopped, true);
});

test('a restart bounds the wall-clock time credited to an open outage', async t => {
  const h = await fixture(t);
  const notices = [];
  const publisher = async title => { notices.push(title); return { accepted: true }; };
  let m = h.open({ publisher });
  h.advance(5 * minute + 1);
  await m.tick();
  await m.close();

  h.adjustClock(8 * 60 * minute);
  m = h.open({ publisher });
  await m.tick();
  assert.equal(notices.length, 1);
  h.advance(115 * minute);
  await m.tick();
  assert.equal(notices.length, 2);
});

test('the same reconciliation receipt survives a lost reply and restart', async t => {
  const h = await fixture(t);
  let m = h.open({ publisher: async () => ({ status: 503 }) });
  h.advance(5 * minute + 1);
  await m.tick();
  const request = { episodeId: 1, phase: 'initial', outcome: 'unsent', receipt: 'fixture checked no prior delivery' };
  const settled = m.reconcilePublication(request);
  assert.equal(settled.initial_state, 'pending');
  await m.close();

  m = h.open({ publisher: async () => ({ status: 503 }) });
  assert.equal(m.reconcilePublication(request).initial_state, settled.initial_state);
  await m.tick();
  assert.equal(m.status().episodes[0].initial_state, 'uncertain');
  assert.equal(m.reconcilePublication(request).initial_state, settled.initial_state);
  assert.equal(m.status().episodes[0].initial_state, 'uncertain', 'the receipt cannot be applied to the newer attempt');
  assert.throws(() => m.reconcilePublication({ ...request, outcome: 'sent' }), /receipt/);
});

test('heartbeats are recorded and accepted while the publisher waits', async t => {
  const h = await fixture(t);
  const pending = Promise.withResolvers(), started = Promise.withResolvers();
  const m = h.open({ publisher: () => { started.resolve(); return pending.promise; } });
  h.advance(5 * minute + 1);
  const publication = m.tick();
  await started.promise;
  try {
    const heartbeat = m.heartbeat(token, { healthy: true });
    const accepted = Promise.race([heartbeat, new Promise(resolve => setImmediate(() => resolve(null)))]);
    assert.equal((await accepted)?.status, 202);
    assert.equal(m.status().last_heartbeat_at, 1_800_000_000_000 + 5 * minute + 1);
    assert.equal(m.status().recovery_since, m.status().last_heartbeat_at);
  } finally {
    pending.resolve({ accepted: true });
    await publication;
  }
});
