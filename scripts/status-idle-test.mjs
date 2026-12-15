#!/usr/bin/env node
// An idle bridge must not read job history. A live bridge with no requests used about 8% of a core and 145 MB/s of read()
// calls, because its stop-observer timer (src/host-lent-stop-observer.mjs, every 500 ms) asked for open holds through a join the
// planner ran from the other side: it walked the 9,000 cancelled jobs, each an 8.5 KB row. The /status guards
// (scripts/status-query-plan-test.mjs) judge what a request runs; this one judges what the timers run. It starts a real bridge
// on a small store with the statement spy (scripts/lib/status-spy.mjs, STATUS_SPY_IDLE=1), sends no request for IDLE_SECONDS,
// takes the spy's table of statements that ran outside any request, and asks SQLite for the plan of each with the same rules
// and the same list of intended reads (scripts/lib/status-plan.mjs).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { once } from 'node:events';
import { buildStatusCostFixture, LIVE_SHAPE } from './lib/status-cost-fixture.mjs';
import { dataDir, diskHome, prepareHome, startStatusBridge } from './lib/status-server.mjs';
import { judgeReads, readsOfEntries } from './lib/status-plan.mjs';

const IDLE_SECONDS = 20;
// An observation window: the test measures what the timers do in this time, so it is the thing under test, not a wait for a fixture.
const observe = ms => once(AbortSignal.timeout(ms), 'abort').catch(() => {});
const home = diskHome('dalan-idle-plan-');
prepareHome(home);
const dbFile = join(dataDir(home), 'bridge.db');
buildStatusCostFixture(dbFile, { shape: { ...LIVE_SHAPE, finished: 200, cancelled: 40, payloadBytes: 200, resultBytes: 100, wakes: 500,
  pickupDeadlines: 60, startDeadlines: 60, pickupEpisodes: 10 } });

const bridge = await startStatusBridge(home, { extraEnv: { STATUS_SPY_IDLE: '1' } });
let idle;
try {
  await observe(3000); // startup work is not idle work
  await bridge.idle({ reset: true });
  await observe(IDLE_SECONDS * 1000);
  idle = await bridge.idle();
} finally { await bridge.end(); }

const statements = new Set(idle.map(r => r.sql));
assert.ok(statements.size >= 20, `the idle spy saw ${statements.size} statements in ${IDLE_SECONDS} s; expected the bridge's timers`);
const { explained, reads, unattributed } = readsOfEntries(idle, dbFile);
const { unexpected, uncached } = judgeReads(reads, undefined, { reportStale: false, scope: 'idle' }); // a 20 s window does not run every status read
assert.equal(unattributed.length, 0, `${unattributed.length} idle statements ran on no recorded database file (listed above)`);
assert.equal(unexpected.length, 0, `${unexpected.length} idle statements read a history table (listed above)`);
assert.equal(uncached.length, 0, `${uncached.length} allowed history reads ran outside the cache key their entry names (listed above)`);
console.log(`PASS idle: ${statements.size} statements in ${IDLE_SECONDS} s with no request, ${explained} SELECT plans judged, ${reads.length} intended history reads`);
