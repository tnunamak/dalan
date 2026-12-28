#!/usr/bin/env node
// The owner status read must not walk a job history table. Release 0.9.81 added two /status queries that read every finished
// or cancelled job on each call (useStateCounts and the cancelled-holds branch of chargesWithoutStopProof); each /status took
// about 1.3 s of the bridge's single thread and owner calls timed out behind it. Release 0.9.83's first candidate added
// unseen-alert counts through ownerNotices.status(), which this test missed: it used to read the store calls named on the
// /status route line, and ownerNotices is not a store call. Now it starts a real bridge with a statement spy
// (scripts/lib/status-spy.mjs), sends a real GET /status, and asks SQLite for the plan of every statement that request ran,
// whichever module ran it. The plan rules and the list of intended history reads are in scripts/lib/status-plan.mjs.
// A second check lists every call of the uncached whole-history readers in the shipped code, so a new per-request caller
// cannot bypass the status cache. No timing here; scripts/status-cost-test.mjs times /status on a store of live size.
import { EVIDENCE_LOOKBACK } from '../src/status-evidence.mjs';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { buildStatusCostFixture, LIVE_SHAPE } from './lib/status-cost-fixture.mjs';
import { dataDir, diskHome, prepareHome, startStatusBridge, timedGet } from './lib/status-server.mjs';
import { executedOf, judgeReads, pathReads } from './lib/status-plan.mjs';

const home = diskHome('dalan-status-plan-');
prepareHome(home);
const dbFile = join(dataDir(home), 'bridge.db');
// A small store with every job state the status read branches on. Finished jobs have already been decided; the first
// status may count them with indexes, but must not bring their rows back to JavaScript.
// More than the newest rows that the status looks through for a refusal (src/status-evidence.mjs).
const FINISHED = EVIDENCE_LOOKBACK + 200;
buildStatusCostFixture(dbFile, { shape: { ...LIVE_SHAPE, finished: FINISHED, cancelled: 20, payloadBytes: 200, resultBytes: 100 } });

// Two requests: the first misses every status cache, the second is served from it. Both are checked.
const bridge = await startStatusBridge(home);
let log;
try {
  for (const cold of [true, false]) {
    const reply = await timedGet(bridge.socket, '/status', { cold });
    assert.equal(reply.status, 200, reply.body.slice(0, 500));
  }
} finally { log = await bridge.stop(); }
assert.ok(executedOf(log, '/status', dbFile).size > 0, `the spy saw no /status statement on ${dbFile}; files seen: ${[...new Set(log.map(l => l.db))]}`);

// Count returned rows, including repeated single-row reads of one statement. This catches a change that opens all
// finished jobs even if it uses a good index for each job, so the query-plan check alone would pass.
function firstHistoryReads(log) {
  const first = Math.min(...log.filter(row => row.path === '/status').map(row => row.request));
  const totals = new Map();
  for (const row of log.filter(row => row.request === first && row.db === dbFile && /\b(?:FROM|JOIN)\s+(?:assignments|reports)\b/i.test(row.sql))) {
    assert.ok(Number.isSafeInteger(row.rows), `first status has an uncounted history read: ${row.sql}`);
    totals.set(row.sql, (totals.get(row.sql) ?? 0) + row.rows);
  }
  for (const [sql, rows] of totals) assert.ok(rows < FINISHED, `first status returned ${rows} history rows: ${sql}`);
}
firstHistoryReads(log);
// The two ways to reopen a whole history: one list, or a lookup for each ID.
const read = { request: 1, path: '/status', db: dbFile, sql: 'SELECT * FROM assignments WHERE request_id=?' };
assert.throws(() => firstHistoryReads([{ ...read, rows: FINISHED }]), /first status returned/);
assert.throws(() => firstHistoryReads(Array.from({ length: FINISHED }, () => ({ ...read, rows: 1 }))), /first status returned/);

// The lane counts named in the 0.9.81 incident (chargesWithoutStopProof), run directly: they sit on the claim path too.
const s = new Store(dbFile);
// Statements this test runs itself, planned with the request's.
const executed = new Map();
const record = (sql, key) => { if (!executed.has(sql)) executed.set(sql, new Set()); executed.get(sql).add(key); };
const wrapped = ['all', 'get', 'run', 'iterate'].map(name => {
  const original = StatementSync.prototype[name];
  StatementSync.prototype[name] = function (...args) { record(this.sourceSQL, null); return original.apply(this, args); };
  return [name, original];
});
try { s.freeLanes('owner', 'dot'); s.chargesWithoutStopProof('dot'); }
finally { for (const [name, original] of wrapped) StatementSync.prototype[name] = original; }
s.db.close();

const { explained, reads, unattributed, sideFiles } = pathReads(log, '/status', dbFile, { extra: executed });
assert.ok(explained >= 60, `the /status request ran ${explained} SELECT statements; expected the full route`);
const { unexpected, uncached, stale } = judgeReads(reads);

// Every call of the uncached whole-history readers in shipped code. Each must be listed here with its reason, so a new
// per-request HTTP or MCP caller has to say why it may skip the status cache. A listed call that is gone also fails.
const READERS = /\b(unreceiptedRows|unreceiptedResults|unreceiptedByReader|unreadStatus|useStateCounts)\s*\(/g;
const CALLERS = [
  { file: 'src/consumption.mjs', line: /^export const unreceiptedResults = \(db, now\) => perKind\(unreceiptedRows\(db\), now\);$/,
    reason: 'the reader itself: one count over finished results' },
  { file: 'src/consumption.mjs', line: /^export const unreceiptedByReader = .*byReader\(unreceiptedRows\(db\), now, limit\);$/,
    reason: 'the reader itself: one count over finished results' },
  { file: 'src/consumption.mjs', line: /^const rows = unreceiptedRows\(db\);$/, reason: 'inside unreadStatus, the reader the status cache calls' },
  { file: 'src/store.mjs', line: /^use_states:\(db,at\)=>useStateCounts\(db,at\),$/,
    reason: 'run by the history thread, beside the thread that answers requests' },
  { file: 'src/store.mjs', line: /^unconsumed_results:\(db,at\)=>unreadStatus\(db,at\),$/,
    reason: 'run by the history thread, beside the thread that answers requests' },
  { file: 'src/store.mjs', line: /^unreceiptedResults\(now=Date\.now\(\)\) \{ return unreceiptedResults\(this\.db,now\); \}$/,
    reason: 'Store wrapper with no caller in shipped code; a new caller is listed here as its own call site' },
  { file: 'src/store.mjs', line: /^unreceiptedByReader\(now=Date\.now\(\)\) \{ return unreceiptedByReader\(this\.db,now\); \}$/,
    reason: 'Store wrapper with no caller in shipped code; a new caller is listed here as its own call site' },
  { file: 'src/store.mjs', line: /^unreadStatus\(now=Date\.now\(\)\) \{ return unreadStatus\(this\.db,now\); \}$/,
    reason: 'Store wrapper with no caller in shipped code; a new caller is listed here as its own call site' },
  { file: 'src/store.mjs', line: /this\.cachedStatusRead\('unconsumed_results',at=>unreadStatus\(this\.db,at\)\)/,
    reason: 'the /status read, through the 60 s status cache' },
  { file: 'src/store.mjs', line: /this\.cachedStatusRead\('use_states',at=>useStateCounts\(this\.db,at\)\)/,
    reason: 'the /status read, through the 60 s status cache' },
];
const root = new URL('..', import.meta.url).pathname;
const shipped = ['src', 'bin', 'packages', 'integrations'].flatMap(top => {
  try { return readdirSync(join(root, top), { recursive: true }).map(f => join(top, f)); } catch { return []; }
}).filter(f => /\.(mjs|js|cjs)$/.test(f) && !f.includes('node_modules'));
const calls = [];
for (const file of shipped) readFileSync(join(root, file), 'utf8').split('\n').forEach((text, i) => {
  const line = text.trim();
  if (line.startsWith('//') || line.startsWith('import ')) return;
  // A definition's own name is not a call: function NAME(, or a method NAME(args) { at the start of the line.
  const body = line.replace(/^(?:export\s+)?(?:function\s+)?\w+\s*\([^)]*\)\s*\{/, '');
  if ([...body.matchAll(READERS)].length) calls.push({ file, at: i + 1, line });
});
const listed = new Set();
const unlisted = calls.filter(call => {
  const entry = CALLERS.find(c => c.file === call.file && c.line.test(call.line));
  if (entry) listed.add(entry);
  return !entry;
});
for (const call of unlisted) console.log(`UNLISTED CALLER ${call.file}:${call.at}: ${call.line.slice(0, 200)}`);
for (const entry of CALLERS.filter(c => !listed.has(c))) console.log(`STALE CALLER ${entry.file} ${entry.line}`);

// Both checks print everything they found before either one fails.
assert.equal(unattributed.length, 0, `${unattributed.length} /status statements ran on no recorded database file (listed above)`);
assert.equal(unexpected.length, 0, `${unexpected.length} /status statements read a history table (listed above)`);
assert.equal(uncached.length, 0, `${uncached.length} allowed history reads ran outside the cache key their entry names (listed above)`);
assert.equal(stale.length, 0, `${stale.length} ALLOWED entries match no /status statement; remove them`);
console.log(`PASS /status: ${explained} SELECT statements of a real request planned (side files: ${sideFiles.map(f => f.split('/').pop()).join(', ') || 'none'}); ${reads.length} intended history reads, each listed with a reason and cache key`);
assert.equal(unlisted.length, 0, `${unlisted.length} calls of an uncached whole-history reader are not listed (above)`);
assert.equal(listed.size, CALLERS.length, 'every listed caller still exists (stale entries above)');
console.log(`PASS readers: ${calls.length} calls of the whole-history readers across ${shipped.length} shipped files, each listed with a reason`);
