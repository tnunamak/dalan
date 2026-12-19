#!/usr/bin/env node
// What one owner /status costs on a store the size of the live one. Every agent session, CLI submit and status poll calls
// /status, and the bridge answers on one thread, so a slow /status starves every other owner call: 0.9.81 (about 1.3 s per
// call) and 0.9.83's first candidate (about 1.1 s more) both did. This test builds a store of live size
// (scripts/lib/status-cost-fixture.mjs), starts a real bridge on it with the statement spy, and checks two things:
//   1. cached /status does bounded statement and returned-row work and does not recompute any named cache read;
//   2. every history read, including a cold miss, matches the exact allowed plan and cache key.
// Client wall times are printed for diagnostics, not judged.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildStatusCostFixture } from './lib/status-cost-fixture.mjs';
import { dataDir, diskHome, prepareHome, startStatusBridge, timedGet } from './lib/status-server.mjs';
import { judgeReads, pathReads } from './lib/status-plan.mjs';

// These are ceilings for the fixed owner fixture (two workers, bounded open work and evidence pages), not row-scan counts.
// SQLite's actual access to history is checked independently by the query-plan guard below.
const MAX_WARM_STATEMENTS = 200, MAX_WARM_RETURNED_ROWS = 1_000;
const COLD = 3, WARM = 5;

const home = diskHome('dalan-status-cost-', { requireDisk: true });
prepareHome(home);
const dbFile = join(dataDir(home), 'bridge.db');
let started = Date.now();
const rows = buildStatusCostFixture(dbFile);
console.log(`fixture: ${JSON.stringify(rows)} in ${Date.now() - started} ms`);

const bridge = await startStatusBridge(home, { extraEnv: { STATUS_SPY_FIXED_CACHE_TIME: '1' } });
const cold = [], warm = [];
let log;
try {
  for (let i = 0; i < COLD; i++) cold.push(await timedGet(bridge.socket, '/status', { cold: true }));
  for (let i = 0; i < WARM; i++) warm.push(await timedGet(bridge.socket, '/status'));
} finally { log = await bridge.stop(); }
for (const reply of [...cold, ...warm]) assert.equal(reply.status, 200, reply.body.slice(0, 500));
const median = list => [...list].map(r => r.ms).sort((a, b) => a - b)[Math.floor(list.length / 2)];
const ms = list => list.map(r => r.ms.toFixed(0)).join(', ');
console.log(`cold /status (every status cache empty): ${ms(cold)} ms; median ${median(cold).toFixed(0)} ms (printed, not judged)`);
console.log(`cached /status: ${ms(warm)} ms; median ${median(warm).toFixed(0)} ms (printed, not judged)`);

// Where a cached request spends its time: the slowest statements of the last request, for whoever has to fix a breach.
const last = Math.max(...log.filter(l => l.path === '/status').map(l => l.request));
for (const l of log.filter(l => l.request === last).sort((a, b) => b.ms - a.ms).slice(0, 5))
  console.log(`  ${l.ms.toFixed(1)} ms ${l.cache ?? 'no cache'}: ${l.sql.replace(/\s+/g, ' ').slice(0, 160)}`);
const { explained, reads, unattributed } = pathReads(log, '/status', dbFile);
assert.ok(explained >= 60, `the /status requests ran ${explained} SELECT statements; expected the full route`);
const { unexpected, uncached } = judgeReads(reads);

// Both checks print everything they found before either one fails.
assert.equal(unattributed.length, 0, `${unattributed.length} /status statements ran on no recorded database file (listed above)`);
assert.equal(unexpected.length, 0, `${unexpected.length} /status statements read a history table (listed above)`);
assert.equal(uncached.length, 0, `${uncached.length} allowed history reads ran outside the cache key their entry names (listed above)`);
const requests = Map.groupBy(log.filter(entry => entry.path === '/status'), entry => entry.request);
const ordered = [...requests].sort(([a], [b]) => a - b).map(([, statements]) => statements);
assert.equal(ordered.length, COLD + WARM, 'spy captured every cold and warm request');
assert.ok(ordered.slice(0, COLD).every(statements => statements.some(entry => entry.cache !== null)),
  'cold probes really execute named cache reads');
for (const [index, statements] of ordered.slice(COLD).entries()) {
  assert.ok(statements.length <= MAX_WARM_STATEMENTS, `warm request ${index + 1} ran ${statements.length} statements`);
  assert.ok(statements.every(entry => Number.isSafeInteger(entry.rows)), 'the spy counts rows returned by every warm statement');
  const returned = statements.reduce((sum, entry) => sum + entry.rows, 0);
  assert.ok(returned <= MAX_WARM_RETURNED_ROWS, `warm request ${index + 1} returned ${returned} SQL rows`);
  assert.ok(statements.every(entry => entry.cache === null), `warm request ${index + 1} recomputed a cache entry`);
  console.log(`warm request ${index + 1}: ${statements.length} statements, ${returned} returned rows`);
}
console.log(`PASS /status on a store of live size: bounded warm work; ${explained} statements planned`);
