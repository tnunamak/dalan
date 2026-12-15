// Query-plan rules for the owner status read, shared by scripts/status-query-plan-test.mjs (every statement a real /status
// request runs, on a small store) and scripts/status-cost-test.mjs (the same, on a store the size of the live one).
// A plan fails when it reads a history table through a whole-table scan, or through an index on a column that only sorts
// jobs into a few large groups. Intended history reads are listed in ALLOWED with a reason and the Store.cachedStatusRead
// key every execution must run under (null: it runs on every request). Plans come from schema and indexes alone (neither a
// fresh store nor the live bridge database has sqlite_stat1), so the result does not depend on data or host load.

import * as unseen from '../../src/owner-unseen.mjs';

// Tables that gain rows with every job, forever.
export const HISTORY_TABLES = new Set(['assignments', 'reports', 'lifecycle_events', 'decisions', 'progress', 'notifications',
  'claims', 'continuing_events']);
// Columns that split a history table into a few large groups. An index lookup on these alone still reads a growing slice.
const WIDE_COLUMNS = new Set(['status', 'target_worker', 'worker', 'decision', 'type', 'kind', 'state', 'outcome']);
// Job states that only open jobs hold. Their count is bounded by queue and lane capacity, not by history.
const OPEN_STATES = new Set(['queued', 'claimed']);

const flat = sql => sql.replace(/\s+/g, ' ').trim();
// A statement's text exactly, for entries that name a query its module exports instead of copying the string.
const exact = sql => new RegExp(`^${flat(sql).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
// The owner unseen counts (src/owner-unseen.mjs), read through their own status cache key. A build without those exports
// (before 0.9.83) has no entries here, so its uncached unseen reads fail as unexpected history reads.
const UNSEEN = unseen.UNSEEN_SQL ? [
  { table: 'reports', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.UNSEEN_SQL.blocked_results),
    reason: 'blocked results nobody took in (owner unseen counts): scans reports for outcome blocked, about 17% of finished jobs; an index on reports.outcome would need a schema change; bounded by the 60 s status cache' },
  { table: 'assignments', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.UNSEEN_SQL.blocked_notes),
    reason: 'blocked notes on open jobs (owner unseen counts): finds the open jobs by walking the narrow covering index assignments_worker_status (about 6 ms live), then reads progress per open job; bounded by the 60 s status cache' },
  { table: 'notifications', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.UNSEEN_SQL.held),
    reason: 'held items in the owner unseen counts: the partial index notifications_held holds only held notices, a few dozen live; bounded by the 60 s status cache' },
] : [];

// Each entry: sql matches the statement (whitespace collapsed), table names the history table it reads, cache names the
// cachedStatusRead key every execution must run under (null: uncached), reason says why the read is intended. Keep entries
// narrow; a changed statement must earn its entry again.
export const ALLOWED = [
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
  { table: 'progress', sql: /^SELECT id row_id,request_id,created_at at FROM progress ORDER BY id DESC LIMIT \?$/,
    cache: null, reason: 'status evidence (src/status-evidence.mjs): walks the primary key backwards and stops at LIMIT, so it reads a fixed number of the newest notes' },
  // Notification states that only a few rows hold at once (live 2026-12-15: 39 held and open, 0 uncertain, 37
  // uncertain_terminal of 171,144). The held reads use the partial index on held_kind, which holds only held rows.
  { table: 'notifications', sql: /^SELECT count\(\*\) n FROM notifications WHERE held_kind IS NOT NULL AND state IN \('pending','quiet'\)$/,
    cache: null, reason: 'held wakes (Store.status): the partial index notifications_held holds only held notices, a few dozen live' },
  { table: 'notifications', sql: /^SELECT count\(\*\) n FROM notifications WHERE state='uncertain' AND kind IN /,
    cache: null, reason: 'uncertain deliveries (Store.status): a transient state that settles to uncertain_terminal; 0 rows live' },
  { table: 'notifications', sql: /^SELECT id,id notice_id,.* FROM notifications WHERE state='uncertain_terminal' ORDER BY terminal_at DESC LIMIT 20$/,
    cache: null, reason: 'released deliveries (Store.status): only deliveries that ended unconfirmed reach this state, 37 rows live' },
  ...UNSEEN,
];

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

/** executed: Map(sql -> Set(cache key or null)). Returns {explained, reads}: the history reads every SELECT plan makes. */
export function historyReads(db, executed) {
  const reads = [];
  let explained = 0;
  for (const [sql, keys] of executed) {
    if (!/^\s*(SELECT|WITH)\b/i.test(sql)) continue;
    explained++;
    const aliases = aliasesOf(sql);
    for (const { detail } of db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()) {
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
  return { explained, reads };
}

/** Sort reads against ALLOWED. Prints every finding; returns {unexpected, uncached, stale}. */
export function judgeReads(reads, allowed = ALLOWED) {
  for (const entry of allowed) if (!(entry.reason?.length > 20 && 'cache' in entry)) throw new Error(`ALLOWED ${entry.sql} needs a reason and a cache key`);
  const used = new Set(), uncached = [];
  const unexpected = reads.filter(read => {
    const entry = allowed.find(a => a.table === read.table && a.sql.test(read.sql));
    if (!entry) return true;
    used.add(entry);
    if (read.keys.some(key => key !== entry.cache)) uncached.push({ ...read, entry });
    return false;
  });
  const stale = allowed.filter(entry => !used.has(entry));
  for (const read of uncached) console.log(`OUTSIDE CACHE ${read.table}: ran under ${read.keys.map(k => k ?? 'no cache').join(', ')}, allowed only under ${read.entry.cache ?? 'no cache'}\n  ${read.sql.slice(0, 300)}`);
  for (const read of unexpected) console.log(`HISTORY READ ${read.table}: ${read.detail}\n  ${read.sql.slice(0, 400)}`);
  for (const entry of stale) console.log(`STALE ALLOWED ${entry.table} ${entry.sql}: ${entry.reason}`);
  return { unexpected, uncached, stale };
}

/** The spy log of a bridge, as the statements one path ran on one database file: Map(sql -> Set(cache key or null)). */
export function executedOf(log, path, dbFile) {
  const executed = new Map();
  for (const { path: p, db, sql, cache } of log) {
    if (p !== path || db !== dbFile) continue;
    if (!executed.has(sql)) executed.set(sql, new Set());
    executed.get(sql).add(cache);
  }
  return executed;
}
