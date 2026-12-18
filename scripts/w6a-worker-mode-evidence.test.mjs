#!/usr/bin/env node
// v3 W6.1 and Amendment 4, row W6a-16: the wake mode shown for a worker is the one the bridge can evidence at the moment of
// reading, never the one that was declared. "Fail it if a worker mode is shown as `poll` on fewer than three `list_pending`
// calls in distinct minutes (each within 10 minutes of the one before, the latest within 30)."
// A real bridge process runs on a frozen test clock that only this test moves (scripts/w6a-clocked-bridge.mjs).
// The worker makes real list_pending calls over MCP with its paired token; `status --json` and `worker list --json` are read
// after each step. Each assertion names the one rule it stands on, so the red run of a reverted rule fails there.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ClockedBridge } from './w6a-clocked-bridge.mjs';
import { formatStatusSummary } from '../src/status-summary.mjs';

class PullingBridge extends ClockedBridge {
  // Real list_pending calls, one per listed minute offset from now; the clock ends at the last offset.
  async pulls(access, offsets) {
    let at = 0;
    for (const offset of offsets) {
      this.advance(offset - at); at = offset;
      const r = await this.tool(access, 'list_pending', {});
      assert.equal(r.error, false, r.text);
    }
  }
}
const modeOf = (bridge, worker) => bridge.status().by_worker[worker].wake_mode;
const listed = (bridge, worker) => bridge.cli(['worker', 'list', worker, '--json']).json().workers[0].wake_mode;
const shows = (mode, expected, why) => assert.deepEqual([mode.evidenced_mode, mode.unattended], expected, `${why}: ${JSON.stringify(mode)}`);

test('poll shows only on three spaced pulls, drops to unknown when they go stale, and a declared mode never stands in for evidence', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-modeev-'));
  const bridge = new PullingBridge(root, { tide: {}, dup: {}, gap: {}, edge: {}, wish: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();
  const tide = await bridge.pair('tide'), dup = await bridge.pair('dup'), gap = await bridge.pair('gap');
  const wish = await bridge.pair('wish', { startArgs: ['--mode', 'poll'] });

  // A declared poll with no pulls is declared, not evidenced: unknown and not unattended.
  let mode = modeOf(bridge, 'wish');
  assert.equal(mode.declared_mode, 'poll');
  shows(mode, ['unknown', false], 'declared poll with no pull is not poll');

  // One pull is not a timer. A burst of calls inside one minute is one distinct minute, not three.
  await bridge.pulls(tide.access, [0]);
  shows(modeOf(bridge, 'tide'), ['unknown', false], 'one pull');
  await bridge.pulls(tide.access, [0, 0]);
  shows(modeOf(bridge, 'tide'), ['unknown', false], 'three calls in one minute');
  assert.equal(bridge.sql("SELECT COUNT(*) AS n FROM worker_calls WHERE worker='tide' AND tool='list_pending'")[0].n, 1, 'the burst is one distinct minute');

  // Two principals pulling in the same minute are still one distinct minute: calls are counted by minute, not by row.
  await bridge.pulls(dup.access, [0]);
  const db = new DatabaseSync(path.join(bridge.data, 'bridge.db'));
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const minute = bridge.sql("SELECT minute FROM worker_calls WHERE worker='dup' AND tool='list_pending'")[0].minute;
    for (const subject of ['other-a', 'other-b']) db.prepare("INSERT INTO worker_calls(worker,subject,minute,tool,count,bytes) VALUES('dup',?,?,'list_pending',1,0)").run(subject, minute);
  } finally { db.close(); }
  assert.equal(bridge.sql("SELECT COUNT(*) AS n FROM worker_calls WHERE worker='dup' AND tool='list_pending'")[0].n, 3);
  shows(modeOf(bridge, 'dup'), ['unknown', false], 'three rows in one minute');

  // The declared poll worker pulls once and still is not poll.
  await bridge.pulls(wish.access, [0]);
  shows(modeOf(bridge, 'wish'), ['unknown', false], 'declared poll, one pull');

  // Three distinct minutes, each within ten of the one before: poll, with the evidence named. Exactly ten apart still counts.
  bridge.advance(5); await bridge.pulls(tide.access, [0]);
  bridge.advance(10); await bridge.pulls(tide.access, [0]);
  mode = modeOf(bridge, 'tide');
  shows(mode, ['poll', false], 'three pulls in distinct minutes at most ten apart');
  assert.match(mode.evidence, /3 list_pending calls in distinct minutes at most 10 minutes apart/);
  assert.deepEqual(listed(bridge, 'tide'), mode, 'worker list shows what status shows');
  assert.match(formatStatusSummary(bridge.status(), { home: bridge.home }), /Worker tide wake mode: poll/);

  // The bridge never invents an inbound endpoint or a wake for a poll-only worker: nothing subscribed, nothing queued to send.
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM subscriptions')[0].n, 0, 'poll creates no subscription');
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM notifications')[0].n, 0, 'poll queues no wake push');

  // The same three calls with one gap over ten minutes are not repeated pulls.
  await bridge.pulls(gap.access, [0, 11, 22]);
  shows(modeOf(bridge, 'gap'), ['unknown', false], 'an eleven-minute gap');

  // Recomputed at read time: no new call, the clock moves, the latest pull goes stale. 30 minutes still counts, 31 does not.
  // tide's latest pull was 15 minutes ago on this clock; its pulls are at minutes 0 (twice), 5 and 15 of the run.
  // Paired now, not at the start: a paired token lives an hour, and this test runs the clock past that.
  const edge = await bridge.pair('edge');
  await bridge.pulls(edge.access, [0, 5, 10]);
  shows(modeOf(bridge, 'edge'), ['poll', false], 'edge fresh');
  bridge.advance(30);
  shows(modeOf(bridge, 'edge'), ['poll', false], 'latest pull exactly 30 minutes ago is still fresh');
  bridge.advance(1);
  mode = modeOf(bridge, 'edge');
  shows(mode, ['unknown', false], 'latest pull 31 minutes ago is stale');
  assert.match(mode.evidence, /pulls stopped/);
  assert.deepEqual(listed(bridge, 'edge'), mode);
  assert.match(formatStatusSummary(bridge.status(), { home: bridge.home }), /Worker edge wake mode: unknown, not unattended\./);

  // A worker whose pulls stopped comes back to poll only on fresh evidence of its own: three new spaced pulls.
  await bridge.pulls(edge.access, [0]);
  shows(modeOf(bridge, 'edge'), ['unknown', false], 'one fresh pull after a stale spell');
});
