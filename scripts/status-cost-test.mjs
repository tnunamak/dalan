#!/usr/bin/env node
// What one owner /status costs on a store the size of the live one. Every agent session, CLI submit and status poll calls
// /status, and the bridge answers on one thread, so a slow /status starves every other owner call: 0.9.81 (about 1.3 s per
// call) and 0.9.83's first candidate (about 1.1 s more) both did. This test builds a store of live size
// (scripts/lib/status-cost-fixture.mjs), starts a real bridge on it with the statement spy, and checks two things:
//   1. a /status served from the status cache, the cost every poll pays, uses at most STATUS_BUDGET_MS of statement CPU (median of five);
//   2. no statement of a real /status request reads a history table outside the reads listed in scripts/lib/status-plan.mjs,
//      and each listed read runs under the cache key it names.
// The first request after the cache window pays the cached reads too; its time is printed, not judged, because those reads
// are bounded by the 60 s window, not by the request rate.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { buildStatusCostFixture } from './lib/status-cost-fixture.mjs';
import { dataDir, diskHome, prepareHome, startStatusBridge, timedGet } from './lib/status-server.mjs';
import { judgeReads, pathReads } from './lib/status-plan.mjs';

// On this fixture a cached /status took about 715 ms with 0.9.83's first candidate (ff1227fd, unseen counts uncached and
// computed twice) and about 45 ms with its fix (0a79fc0a).
const STATUS_BUDGET_MS = 300;
const COLD = 3, WARM = 5;

const home = diskHome('dalan-status-cost-', { requireDisk: true });
prepareHome(home);
const dbFile = join(dataDir(home), 'bridge.db');
let started = Date.now();
const rows = buildStatusCostFixture(dbFile);
console.log(`fixture: ${JSON.stringify(rows)} in ${Date.now() - started} ms`);

const bridge = await startStatusBridge(home, {extraEnv: {STATUS_SPY_FIXED_CACHE_TIME: '1'}});
const cold = [], warm = [];
let log;
try {
  for (let i = 0; i < COLD; i++) cold.push(await timedGet(bridge.socket, '/status', { cold: true }));
  for (let i = 0; i < WARM; i++) warm.push(await timedGet(bridge.socket, '/status'));
} finally { log = await bridge.stop(); }
for (const reply of [...cold, ...warm]) assert.equal(reply.status, 200, reply.body.slice(0, 500));
const median = list => [...list].map(r => r.ms).sort((a, b) => a - b)[Math.floor(list.length / 2)];
const ms = list => list.map(r => r.ms.toFixed(0)).join(', ');
const requests = [...new Set(log.filter(l => l.path === '/status').map(l => l.request))].sort((a,b)=>a-b);
assert.equal(requests.length, COLD + WARM, 'every status request has statement evidence');
const warmCpu = requests.slice(COLD).map(id => {
  const statements = log.filter(l => l.path === '/status' && l.request === id);
  assert.ok(statements.length && statements.every(l => Number.isFinite(l.cpuMs) && l.cpuMs >= 0), 'missing statement CPU evidence');
  return {ms: statements.reduce((total,l)=>total+l.cpuMs,0)};
});
console.log(`cold /status (every status cache empty): ${ms(cold)} ms; median ${median(cold).toFixed(0)} ms (printed, not judged)`);
console.log(`cached /status: ${ms(warm)} ms; median ${median(warm).toFixed(0)} ms (wall time, diagnostic); statement CPU median ${median(warmCpu).toFixed(0)} ms (budget ${STATUS_BUDGET_MS} ms)`);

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
assert.ok(median(warmCpu) <= STATUS_BUDGET_MS, `a cached /status uses ${median(warmCpu).toFixed(0)} ms statement CPU on a store of live size; the budget is ${STATUS_BUDGET_MS} ms`);
// Work outside the statements, and waiting, count too. Five times the budget leaves room for a busy computer.
assert.ok(median(warm) <= 5 * STATUS_BUDGET_MS, `a cached /status takes ${median(warm).toFixed(0)} ms on a store of live size; the limit is ${5 * STATUS_BUDGET_MS} ms`);
console.log(`PASS /status on a store of live size: cached statement CPU median ${median(warmCpu).toFixed(0)} ms <= ${STATUS_BUDGET_MS} ms; ${explained} statements planned`);
