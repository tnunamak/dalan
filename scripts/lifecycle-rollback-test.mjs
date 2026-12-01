import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { lifecycleMetrics } from '../src/lifecycle.mjs';

const minute = 60_000;

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dalan-lifecycle-rollback-'));
  let now = Date.parse('2026-11-20T00:00:00Z');
  const store = new Store(join(dir, 'bridge.db'), { now: () => now });
  t.after(() => {
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const submit = id => store.submit({ schema_version: 1, request_id: id, brief: 'fixture', inputs: [],
    expected_output: 'result', execution_scope: 'read-only' }, { mode: 'none' }, null, 'owner');
  return {
    store, submit, advance(ms) { now += ms; },
    pickup(id, elapsed) {
      submit(id);
      now += elapsed;
      const claim = store.claim(id, 'dot', 'fixture-worker', 6, null, 'dot');
      now += 3 * minute;
      store.finish(id, claim.claim_id, 'completed', 'done', 'result', 'fixture-worker');
    },
    recent() { return lifecycleMetrics(store, { since: new Date(now - 10 * minute).toISOString() }); }
  };
}

test('recent metrics avoid reading all historic assignment statuses', t => {
  const h = setup(t);
  // Old lifecycle events have already rolled up, but their assignment rows are retained.
  h.store.db.exec(`WITH RECURSIVE history(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM history WHERE i<200)
    INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,owner_hash,delivery)
    SELECT 'old_'||i,'{}','fixture','','','cancelled','2026-11-20T00:00:00.000Z','fixture','none' FROM history`);
  h.advance(8 * 24 * 60 * minute);
  h.submit('current');
  h.advance(minute);
  const prepare = h.store.db.prepare.bind(h.store.db);
  let standaloneStatusRows = 0;
  t.mock.method(h.store.db, 'prepare', sql => {
    const statement = prepare(sql);
    if (!/^SELECT request_id,status FROM assignments(?:\s|$)/i.test(sql)) return statement;
    return { all(...args) {
      const rows = statement.all(...args);
      standaloneStatusRows += rows.length;
      return rows;
    } };
  });
  assert.equal(h.recent().queue_latency.still_queued.value, 1);
  assert.equal(standaloneStatusRows, 0);
});

test('queue latency counts a claim after clock rollback as having unknown duration', t => {
  const h = setup(t);
  h.pickup('reverse_clock', -minute);
  h.pickup('normal_clock', minute);
  const { queue_latency: latency } = h.recent();
  assert.equal(latency.n.value, 1);
  assert.equal(latency.p50.value, minute);
  assert.equal(latency.clock_order_unknown.value, 1);
  assert.equal(latency.still_queued.value, 0);
});

test('lane pickup accounting records reversed clock order in each recent window', t => {
  const h = setup(t);
  h.pickup('reverse_lane_clock', -minute);
  h.pickup('normal_lane_clock', minute);
  const { lane_utilization: lanes } = h.recent();
  for (const { pickup_wait: wait } of [lanes.last_24h, lanes.last_7d]) {
    assert.equal(wait.n.value, 1);
    assert.equal(wait.p50.value, minute);
    assert.equal(wait.clock_order_unknown.value, 1);
  }
});
