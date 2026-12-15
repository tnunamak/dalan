#!/usr/bin/env node
// The owner status read must not walk a job history table. Release 0.9.81 added two /status queries that read every finished
// or cancelled job on each call (useStateCounts and the cancelled-holds branch of chargesWithoutStopProof); each /status took
// about 1.3 s of the bridge's single thread and owner calls timed out behind it. This test runs every statement the /status
// route makes, asks SQLite for each one's query plan, and fails when a plan reads a history table through a whole-table scan or
// through an index on a column that only sorts jobs into a few large groups (status, worker, decision or event type).
// Intended history reads are listed in ALLOWED, each with its reason and the Store.cachedStatusRead key it must run under
// (null: it runs on every read); an ALLOWED entry that matches nothing also fails, so a fixed query cannot leave a stale
// exemption behind. A second check lists every call of the uncached whole-history readers in the shipped code, so a new
// per-request caller cannot bypass the status cache. No timing: plans come from the schema and indexes alone (a fresh
// store has no sqlite_stat1, and the live bridge database has none either), so the result does not depend on host load.
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StatementSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';

// Tables that gain rows with every job, forever.
const HISTORY_TABLES = new Set(['assignments', 'reports', 'lifecycle_events', 'decisions']);
// Columns that split a history table into a few large groups. An index lookup on these alone still reads a growing slice.
const WIDE_COLUMNS = new Set(['status', 'target_worker', 'worker', 'decision', 'type', 'kind']);
// Job states that only open jobs hold. Their count is bounded by queue and lane capacity, not by history.
const OPEN_STATES = new Set(['queued', 'claimed']);

// Each entry: sql matches the statement (whitespace collapsed), table names the history table it reads, cache names the
// cachedStatusRead key every execution must run under (null: uncached), reason says why the read is intended. Keep entries
// narrow; a changed statement must earn its entry again.
const ALLOWED = [
  { table: 'assignments', cache: 'use_states', sql: /^SELECT count\(\*\) finished, coalesce\(sum\(EXISTS\(SELECT 1 FROM decisions d /,
    reason: 'owner use counts (useStateCounts, src/owner-use.mjs): the scan is inherent, since about 97% of finished jobs fall in its 30-day window, so an index cannot narrow it; bounded by the 60 s status cache' },
  { table: 'assignments', cache: 'unconsumed_results', sql: /^SELECT a\.consumer consumer, count\(\*\) n, min\(r\.created_at\) oldest FROM assignments a JOIN reports r /,
    reason: 'unread results per reader (unreceiptedRows, src/consumption.mjs): counts every finished result nobody took in; bounded by the 60 s status cache' },
  { table: 'reports', sql: /^SELECT rowid row_id,request_id,created_at at FROM reports ORDER BY rowid DESC LIMIT \?$/,
    cache: null, reason: 'status evidence (src/status-evidence.mjs): walks rowid backwards and stops at LIMIT, so it reads a fixed number of the newest reports' },
  { table: 'assignments', sql: /^SELECT status,count\(\*\) count FROM assignments WHERE status<>'queued' OR /,
    cache: null, reason: 'status counts by state (Store.status): a whole-table count shipped before 0.9.76, kept here as a known cost; moving it to counters is separate work' },
  { table: 'assignments', sql: /^SELECT status,count\(\*\) count FROM assignments WHERE target_worker=\? AND /,
    cache: null, reason: 'per-worker counts by state (Store.status): shipped before 0.9.76, kept here as a known cost; moving it to counters is separate work' },
  { table: 'assignments', sql: /^SELECT DISTINCT target_worker worker FROM assignments$/,
    cache: null, reason: 'worker names (Store.status): reads only the covering assignments_worker_status index; shipped before 0.9.76' },
];

const MIN = 60000, dir = mkdtempSync(join(tmpdir(), 'dalan-status-plan-'));
process.on('exit', () => rmSync(dir, { recursive: true, force: true }));
let now = Date.parse('2026-12-01T00:00:00.000Z');
const limits = { intervalMs: 10 * MIN, maxCount: 3, silenceMs: 20 * MIN, leaseMs: 60 * MIN, laneCapacity: 2 };
const s = new Store(join(dir, 'plan.db'), { now: () => now, random: () => 0.5, capacity: 2, limits });
const payload = id => ({ schema_version: 1, request_id: id, brief: `plan ${id}`, inputs: [], expected_output: 'one', execution_scope: 'read-only' });
// Finished, claimed, queued and cancelled jobs, so status takes its usual branches.
for (let i = 0; i < 4; i++) {
  const id = `req_plan_${i}`;
  s.submit(payload(id), { mode: 'none' }, null, 'owner');
  if (i === 3) { s.cancel?.(id, 'owner', 'fixture'); continue; }
  const claim = s.claim(id, 'dot', 'subject_a', 6);
  if (i < 2) s.finish(id, claim.claim_id, 'completed', 'done', 'result', 'subject_a');
}
s.submit(payload('req_plan_queued'), { mode: 'none' }, null, 'owner');
assert.equal(s.db.prepare("SELECT count(*) n FROM sqlite_master WHERE name='sqlite_stat1'").get().n, 0, 'plans assume no sqlite_stat1');

// The store calls the /status route makes, read from the route itself so a new call is covered without editing this test.
const server = readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
const route = server.split('\n').find(line => line.includes("url.pathname==='/status'"));
assert.ok(route, 'the /status route line is in src/server.mjs');
const routeCalls = [...new Set([...route.matchAll(/\bstore\.([\w.]+)\(/g)].map(m => m[1]))];
assert.ok(routeCalls.includes('status'), `route store calls: ${routeCalls}`);
const argsFor = { status: [{ limits, capacity: 2 }], 'w2Effects.status': ['owner', now] };

// Each statement, with every cache key it ran under (null: outside any cachedStatusRead).
const executed = new Map(), cacheKeys = [];
const record = sql => { if (!executed.has(sql)) executed.set(sql, new Set()); executed.get(sql).add(cacheKeys.at(-1) ?? null); };
const wrapped = ['all', 'get', 'run', 'iterate'].map(name => {
  const original = StatementSync.prototype[name];
  StatementSync.prototype[name] = function (...args) { record(this.sourceSQL); return original.apply(this, args); };
  return [StatementSync.prototype, name, original];
});
// A store without the status cache (0.9.81) runs every read uncached, and each cached ALLOWED entry then fails below.
const cachedRead = Store.prototype.cachedStatusRead;
if (cachedRead) {
  wrapped.push([Store.prototype, 'cachedStatusRead', cachedRead]);
  Store.prototype.cachedStatusRead = function (key, compute) {
    return cachedRead.call(this, key, at => { cacheKeys.push(key); try { return compute(at); } finally { cacheKeys.pop(); } });
  };
}
try {
  for (const call of routeCalls) {
    const path = call.split('.'), method = path.pop(), target = path.reduce((o, k) => o[k], s);
    target[method](...(argsFor[call] ?? []));
  }
  // The lane counts named in the incident, which call chargesWithoutStopProof.
  s.freeLanes('subject_a', 'dot');
  s.chargesWithoutStopProof('dot');
} finally { for (const [owner, name, original] of wrapped) owner[name] = original; }

const flat = sql => sql.replace(/\s+/g, ' ').trim();
const aliasesOf = sql => {
  const map = new Map(), skip = /^(where|join|on|using|indexed|cross|left|inner|group|order|limit|natural|union|select|as|not)$/i;
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?/gi)) {
    map.set(m[1].toLowerCase(), m[1].toLowerCase());
    if (m[2] && !skip.test(m[2])) map.set(m[2].toLowerCase(), m[1].toLowerCase());
  }
  return map;
};
// A status constraint counts as bounded only when every status the statement names is an open state.
const openStatusOnly = sql => {
  if (/\bstatus\s*(?:<>|!=|NOT\s+IN)/i.test(sql) || /\bstatus\s*(?:=|IN\s*\()\s*\?/i.test(sql)) return false;
  const named = [...sql.matchAll(/\bstatus\s*=\s*'(\w+)'/gi)].map(m => m[1])
    .concat([...sql.matchAll(/\bstatus\s+IN\s*\(([^)]*)\)/gi)].flatMap(m => [...m[1].matchAll(/'(\w+)'/g)].map(v => v[1])));
  return named.length > 0 && named.every(v => OPEN_STATES.has(v));
};

const reads = [];
let explained = 0;
for (const [sql, keys] of executed) {
  if (!/^\s*(SELECT|WITH)\b/i.test(sql)) continue;
  explained++;
  const aliases = aliasesOf(sql);
  for (const { detail } of s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()) {
    const step = /^(SCAN|SEARCH) (\w+)(.*)$/.exec(detail);
    if (!step) continue;
    const table = aliases.get(step[2].toLowerCase()) ?? step[2].toLowerCase();
    if (!HISTORY_TABLES.has(table)) continue;
    const columns = (/\(([^)]*)\)\s*$/.exec(step[3])?.[1] ?? '').split(' AND ').map(c => c.split(/[=<>]/)[0].trim()).filter(Boolean);
    const wide = step[1] === 'SCAN' || (columns.length > 0 && columns.every(c => WIDE_COLUMNS.has(c))
      && !(columns.includes('status') && openStatusOnly(sql)));
    if (wide) reads.push({ sql: flat(sql), table, detail, keys: [...keys] });
  }
}
assert.ok(explained >= 20, `the /status path ran ${explained} SELECT statements; expected the full route`);

for (const entry of ALLOWED) assert.ok(entry.reason?.length > 20 && 'cache' in entry, `ALLOWED ${entry.sql} names a reason and a cache key`);
const used = new Set(), uncached = [];
const unexpected = reads.filter(read => {
  const entry = ALLOWED.find(a => a.table === read.table && a.sql.test(read.sql));
  if (!entry) return true;
  used.add(entry);
  if (read.keys.some(key => key !== entry.cache)) uncached.push({ ...read, entry });
  return false;
});
for (const read of uncached) console.log(`OUTSIDE CACHE ${read.table}: ran under ${read.keys.map(k => k ?? 'no cache').join(', ')}, allowed only under ${read.entry.cache ?? 'no cache'}\n  ${read.sql.slice(0, 300)}`);
const stale = ALLOWED.filter(entry => !used.has(entry));
for (const read of unexpected) console.log(`HISTORY READ ${read.table}: ${read.detail}\n  ${read.sql.slice(0, 400)}`);
for (const entry of stale) console.log(`STALE ALLOWED ${entry.table} ${entry.sql}: ${entry.reason}`);

// Every call of the uncached whole-history readers in shipped code. Each must be listed here with its reason, so a new
// per-request HTTP or MCP caller has to say why it may skip the status cache. A listed call that is gone also fails.
const READERS = /\b(unreceiptedRows|unreceiptedResults|unreceiptedByReader|unreadStatus|useStateCounts)\s*\(/g;
const CALLERS = [
  { file: 'src/consumption.mjs', line: /^export const unreceiptedResults = \(db, now\) => perKind\(unreceiptedRows\(db\), now\);$/,
    reason: 'the reader itself: one count over finished results' },
  { file: 'src/consumption.mjs', line: /^export const unreceiptedByReader = .*byReader\(unreceiptedRows\(db\), now, limit\);$/,
    reason: 'the reader itself: one count over finished results' },
  { file: 'src/consumption.mjs', line: /^const rows = unreceiptedRows\(db\);$/, reason: 'inside unreadStatus, the reader the status cache calls' },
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
assert.equal(unexpected.length, 0, `${unexpected.length} /status statements read a history table (listed above)`);
assert.equal(uncached.length, 0, `${uncached.length} allowed history reads ran outside the cache key their entry names (listed above)`);
assert.equal(stale.length, 0, `${stale.length} ALLOWED entries match no /status statement; remove them`);
console.log(`PASS /status: ${explained} SELECT statements planned; ${reads.length} intended history reads, each listed with a reason and cache key; route calls ${routeCalls.join(', ')}`);
assert.equal(unlisted.length, 0, `${unlisted.length} calls of an uncached whole-history reader are not listed (above)`);
assert.equal(listed.size, CALLERS.length, 'every listed caller still exists (stale entries above)');
console.log(`PASS readers: ${calls.length} calls of the whole-history readers across ${shipped.length} shipped files, each listed with a reason`);
