// Query-plan rules for the owner status read, shared by scripts/status-query-plan-test.mjs (every statement a real /status
// request runs, on a small store) and scripts/status-cost-test.mjs (the same, on a store the size of the live one).
// A plan fails when it reads a history table through a whole-table scan, or through an index on a column that only sorts
// jobs into a few large groups. Intended history reads are listed in ALLOWED with a reason and the Store.cachedStatusRead
// key every execution must run under (null: it runs on every request). Plans come from schema and indexes alone (neither a
// fresh store nor the live bridge database has sqlite_stat1), so the result does not depend on data or host load.

import { DatabaseSync } from 'node:sqlite';
import { statSync } from 'node:fs';
import * as unseen from '../../src/owner-unseen.mjs';
import * as chooser from '../../src/w1-chooser.mjs';
import { OPEN_SQL } from '../../src/work-owner.mjs';
import { KNOWN_READS } from './status-known-reads.mjs';

// Every table in the bridge schema is a history table unless BOUNDED_TABLES names it with a reason: a table nobody listed is
// assumed to grow with use, so a new table is judged strictly from its first read. Bounded means a row count set by
// configuration or capacity (workers, tools, lanes, one-row state), not by how many jobs ran.
export const BOUNDED_TABLES = new Map([
  ['admission_reservations', 'one row per worker (primary key worker), 0 rows live 2026-12-15'],
  ['subscriptions', 'one row per subscribing worker connection; a re-subscribe deletes the old row (src/store.mjs), 1 row live 2026-12-15'],
  ['learned_limits', 'primary key name is checked to two limit names, so at most two rows'],
  ['registered_tools', 'one row per registered tool name, set by tool registration, 148 rows live 2026-12-15'],
  ['worker_activity', 'one row per worker (primary key worker), 7 rows live 2026-12-15'],
  ['w1_domain_pointer', 'one row per chooser domain (primary key domain, next_index 0 to 3), 0 rows live 2026-12-15'],
  ['w1_scan', 'one row per chooser domain (primary key domain), 0 rows live 2026-12-15'],
  ['w1_pools', 'one row per pool (primary key pool, src/w1-pool.mjs), set by pool configuration, not by jobs run'],
  ['w1_tenants', 'one row per (pool, tenant) pair (primary key pool,tenant, src/w1-pool.mjs; a second tenant is refused, src/w1-tenants.mjs), set by configuration'],
  ['w2_bindings', 'one row per owner route binding, set by configuration, 1 row live 2026-12-15'],
  ['pickup_digest', 'one row per (worker, stage) pair (primary key worker,stage; two pickup stages), new 2026-12-15, 0 rows live'],
]);
// Columns that split a table into a few large groups. An index lookup on these alone still reads a growing slice.
export const LOW_CARDINALITY = new Set(['status', 'state', 'type', 'kind', 'worker', 'target_worker', 'consumer', 'held_kind',
  'subscription_id', 'wake_kind', 'decision', 'outcome', 'disposition', 'tenant', 'action_kind', 'owner_ref']);
// Equality on one of these names one row or the rows of one job, however large the table is.
export const JOB_KEYS = new Set(['request_id', 'claim_id', 'job', 'id', 'rowid', 'report_id']);
// Job states that only open jobs hold. Their count is bounded by queue and lane capacity, not by history.
const OPEN_STATES = new Set(['queued', 'claimed']);

const flat = sql => sql.replace(/\s+/g, ' ').trim();
// A statement as the allow list compares it: whitespace collapsed, and the parts that change per call (ISO timestamps, epoch
// milliseconds bound as text) replaced by ?. The comparison is whole-statement equality, so a statement that only starts like
// an allowed one does not pass.
// The expiry predicate and the protocol-retention predicate (src/store.mjs expired() and live()) sit inside most queue
// statements; each is replaced by a marker so an entry names the statement around them. A statement that changes either
// predicate no longer matches.
const EXPIRED = /\(valid_until IS NOT NULL AND valid_until<='\?' AND NOT \(COALESCE\(valid_until_source,''\)='queue_p90' AND request_id IN \(SELECT request_id FROM claims\)\) AND NOT \(EXISTS \(SELECT 1 FROM job_questions q WHERE q\.request_id=(?:assignments|a)\.request_id AND q\.answered_at IS NOT NULL\) AND NOT EXISTS \(SELECT 1 FROM job_questions q WHERE q\.request_id=(?:assignments|a)\.request_id AND q\.answered_at IS NULL\)\)\)/g;
const PROTOCOL_LIVE = /\(request_id NOT IN \(SELECT request_id FROM protocol_jobs\) OR request_id IN \( SELECT p\.request_id FROM protocol_jobs p JOIN job_retention_policy r ON r\.job=p\.request_id WHERE CAST\(json_extract\(p\.settings,'\$\.retain_until_ms'\) AS INTEGER\)>'\?' AND NOT EXISTS \(SELECT 1 FROM job_retention_tombstones t WHERE t\.job=p\.request_id\) \)\)/g;
export const normalize = sql => flat(sql).replace(/'\d{4}-\d\d-\d\dT[\d:.]+Z'/g, "'?'").replace(/'\d{9,}'/g, "'?'")
  .replace(EXPIRED, '<EXPIRED>').replace(PROTOCOL_LIVE, '<PROTOCOL_LIVE>');
const exact = normalize;
// The owner unseen counts (src/owner-unseen.mjs), read through their own status cache key. A build without those exports
// (before 0.9.83) has no entries here, so its uncached unseen reads fail as unexpected history reads.
const UNSEEN = unseen.UNSEEN_SQL ? [
  { table: 'reports', cache: `${unseen.OWNER_UNSEEN_CACHE_KEY}_slow`, sql: exact(unseen.UNSEEN_SQL.blocked_results),
    reason: 'blocked results nobody took in (owner unseen counts): scans reports for outcome blocked, about 17% of finished jobs; an index on reports.outcome would need a schema change; kept 1 to 15 minutes, 500 times as long as it took' },
  { table: 'job_revisions', cache: `${unseen.OWNER_UNSEEN_CACHE_KEY}_slow`, sql: exact(unseen.UNSEEN_SQL.blocked_results),
    reason: 'each blocked result checks for a non-cancelled correction by the existing job_revisions_prior index; same cached count' },
  { table: 'assignments', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.UNSEEN_SQL.blocked_notes),
    reason: 'blocked notes on open jobs (owner unseen counts): finds the open jobs by walking the narrow covering index assignments_worker_status (about 6 ms live), then reads progress per open job; bounded by the 60 s status cache' },
  { table: 'w2_inbox_dispositions', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.UNSEEN_SQL.held),
    reason: 'held jobs in the active owner-inbox scope: active scope through the w2_inbox_dispositions_open index, then exact report and obligation, bounded by the 60 s status cache' },
  { table: 'w2_effects', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.UNSEEN_SQL.unresolved_alerts),
    reason: 'unresolved alerts: owner_ref and parked states through the w2_effects_window index; the exact condition key is checked against the episode; bounded by the 60 s status cache' },
  { table: 'claims', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.UNSEEN_SQL.unresolved_alerts),
    reason: 'the newest claim of the worker an unresolved alert names: one row from the end of the covering index claims_worker_time (ORDER BY claimed_at DESC LIMIT 1); bounded by the 60 s status cache' },
  { table: 'w2_effects', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.UNSEEN_SQL.parked_effects),
    reason: 'non-alert parked effects: owner_ref and parked states through the w2_effects_window index; bounded by the 60 s status cache' },
  { table: 'held_followups', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.UNSEEN_SQL.held),
    reason: 'follow-ups held for a result in the owner unseen held count: the held_followups_state index, 7 rows live 2026-12-15; bounded by the 60 s status cache' },
] : [];
// The per-installation scope read exists only in builds that export ACTIVE_INBOX_SCOPES_SQL; an older build that exports
// UNSEEN_SQL alone has no such read, so it gets no entry (and normalize() is never handed undefined).
const UNSEEN_SCOPES = unseen.ACTIVE_INBOX_SCOPES_SQL ? [
  { table: 'w2_installations', cache: unseen.OWNER_UNSEEN_CACHE_KEY, sql: exact(unseen.ACTIVE_INBOX_SCOPES_SQL),
    reason: 'active owner installations naming the held count inbox scope: one row per paired installation; bounded by the 60 s status cache' },
] : [];

// Each entry: sql is the whole statement (normalized), table names the history table it reads, cache names the
// cachedStatusRead key every execution must run under (null: uncached), reason says why the read is intended. Keep entries
// narrow; a changed statement must earn its entry again. A regular expression is refused: it would have to be anchored at both
// ends, and then it is an exact string with extra steps.
export const ALLOWED = [
  { table: "settlement_envelopes", cache: null, scope: 'idle', sql: "SELECT 1 FROM settlement_envelopes WHERE tenant=? AND state IN ('open','isolated') LIMIT 1",
    reason: "whether any obligation is open: stops at the first row of the covering index settlement_due, and finished obligations are in another state" },
  { table: "settlement_envelopes", cache: null, sql: "SELECT count(*) n FROM settlement_envelopes WHERE kind='batch_slot' AND due_source='admission' AND admitted_at>=? AND admitted_at<=?",
    reason: "release-fill slot count: bounded by the requested time window and answered from the partial covering index settlement_batch_admitted (batch slots only), never a walk of all envelopes" },
  { table: "w2_effects", cache: null, sql: "SELECT e.binding_id, count(*) FILTER (WHERE e.state IN ('host_accepted','turn_started','used')) AS accepted_alerts_24h, count(*) FILTER (WHERE e.state='suppressed' AND e.reason GLOB 'suppressed:attention_cap*' AND NOT EXISTS (SELECT 1 FROM w2_effects newer WHERE newer.owner_ref=e.owner_ref AND newer.request_id=e.request_id AND newer.event_id=e.event_id AND newer.action_kind=e.action_kind AND newer.revision>e.revision)) AS cap_suppressed_24h FROM w2_effects e WHERE e.owner_ref=? AND e.action_kind='attention' AND e.reserved_ms>? GROUP BY e.binding_id",
    reason: "wake alert counts over the last 24 hours (reserved_ms window): bounded by the 24-hour window and the w2_effects_window index, not by history size" },
  { table: "worker_response_meters", cache: null, sql: "SELECT count(*) n FROM worker_response_meters WHERE worker='dot' AND bytes IS NULL AND minute>?",
    reason: "incomplete response meters for the last hour and day of minutes (minute window): at most one row per minute, bounded by the rolling-usage window" },
  { table: 'reports', cache: 'use_states', sql: "SELECT count(*) finished, coalesce(sum(EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id AND d.decision='stale')),0) stale, coalesce(sum(NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='consumed')),0) unread, coalesce(sum(EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='consumed') OR EXISTS(SELECT 1 FROM workspaces w WHERE w.request_id=a.request_id AND w.fetched_at IS NOT NULL)),0) fetched, coalesce(sum(json_extract(dr.fields,'$.verification.state')='passed'),0) verified, coalesce(sum(EXISTS(SELECT 1 FROM delegated_result_obligations o WHERE o.report_id=r.receipt_id AND o.kind='landing' AND o.state='done' AND json_extract(dr.fields,'$.landing.state') IS NOT 'not_requested') OR EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id AND d.decision='applied')),0) landed, coalesce(sum(u.request_id IS NOT NULL OR EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='integrated')),0) used, coalesce(sum(u.revision IS NULL AND (u.request_id IS NOT NULL OR EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='integrated'))),0) used_revision_unknown FROM reports r CROSS JOIN assignments a ON a.request_id=r.request_id LEFT JOIN delegated_results dr ON dr.report_id=r.receipt_id LEFT JOIN owner_use_receipts u ON u.request_id=a.request_id WHERE a.status='finished' AND r.created_at>=? AND NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=a.request_id AND e.type='consumed' AND e.reason='deleted')",
    reason: 'owner use counts (useStateCounts, src/owner-use.mjs): one range of recent_owner_reports, the reports of its 30-day window, then one row per report by key; never the jobs before the window; bounded by the 60 s status cache' },
  { table: 'assignments', cache: 'unconsumed_results', sql: "SELECT a.consumer consumer, count(*) n, min(r.created_at) oldest FROM assignments a INDEXED BY assignments_status_consumer JOIN reports r INDEXED BY reports_when ON r.request_id=a.request_id WHERE a.status='finished' AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer) AND NOT EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id WHERE v.prior_id=a.request_id AND n.status<>'cancelled') GROUP BY a.consumer",
    reason: 'unread results per reader (unreceiptedRows, src/consumption.mjs): counts every finished result nobody took in, from two indexes that hold no job or report text; bounded by the 60 s status cache' },
  { table: 'job_revisions', cache: 'unconsumed_results', sql: "SELECT a.consumer consumer, count(*) n, min(r.created_at) oldest FROM assignments a INDEXED BY assignments_status_consumer JOIN reports r INDEXED BY reports_when ON r.request_id=a.request_id WHERE a.status='finished' AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer) AND NOT EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id WHERE v.prior_id=a.request_id AND n.status<>'cancelled') GROUP BY a.consumer",
    reason: 'the same count leaves out corrected results: the revisions of one job by the index job_revisions_prior' },
  { table: 'reports', cache: 'result_decisions', sql: "WITH recent AS MATERIALIZED (SELECT r.request_id,r.created_at FROM reports r WHERE r.created_at>=? AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=r.request_id)) SELECT count(*) FILTER (WHERE x.created_at<?) n,min(x.created_at) FILTER (WHERE x.created_at<?) oldest, count(*) FILTER (WHERE x.created_at<? AND a.consumer<>'unnamed-legacy' AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)) unread, count(*) FILTER (WHERE x.created_at>=? AND a.consumer<>'unnamed-legacy' AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)) fresh_unread FROM recent x CROSS JOIN assignments a ON a.request_id=x.request_id WHERE a.status='finished' AND NOT EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id WHERE v.prior_id=x.request_id AND n.status<>'cancelled')",
    reason: 'finished results without a decision (decisionCounts, src/open-results.mjs): the last 14 days of reports from the covering index recent_owner_reports; bounded by the 60 s status cache' },
  { table: 'job_revisions', cache: 'result_decisions', sql: "WITH recent AS MATERIALIZED (SELECT r.request_id,r.created_at FROM reports r WHERE r.created_at>=? AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=r.request_id)) SELECT count(*) FILTER (WHERE x.created_at<?) n,min(x.created_at) FILTER (WHERE x.created_at<?) oldest, count(*) FILTER (WHERE x.created_at<? AND a.consumer<>'unnamed-legacy' AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)) unread, count(*) FILTER (WHERE x.created_at>=? AND a.consumer<>'unnamed-legacy' AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id) AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)) fresh_unread FROM recent x CROSS JOIN assignments a ON a.request_id=x.request_id WHERE a.status='finished' AND NOT EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id WHERE v.prior_id=x.request_id AND n.status<>'cancelled')",
    reason: 'the same count leaves out corrected results: the revisions of one job by the index job_revisions_prior' },
  { table: 'decisions', cache: 'result_decisions', sql: "SELECT count(*) n FROM decisions f WHERE f.at>=? AND f.decision='stale' AND f.via='sweep' AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=f.request_id AND d.id>f.id) AND NOT EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id WHERE v.prior_id=f.request_id AND n.status<>'cancelled')",
    reason: 'results that the sweep filed as stale in the last 7 days (decisionCounts, src/open-results.mjs): no index on the time of a decision, so it reads the table; 12 to 25 ms for both counts on live 2026-12-24, bounded by the 60 s status cache' },
  { table: 'job_revisions', cache: 'result_decisions', sql: "SELECT count(*) n FROM decisions f WHERE f.at>=? AND f.decision='stale' AND f.via='sweep' AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=f.request_id AND d.id>f.id) AND NOT EXISTS(SELECT 1 FROM job_revisions v JOIN assignments n ON n.request_id=v.request_id WHERE v.prior_id=f.request_id AND n.status<>'cancelled')",
    reason: 'the same count leaves out corrected results: the revisions of one job by the index job_revisions_prior' },
  { table: 'reports', sql: 'SELECT rowid row_id,request_id,created_at at FROM reports ORDER BY rowid DESC LIMIT ?',
    cache: null, reason: 'status evidence (src/status-evidence.mjs): walks rowid backwards and stops at LIMIT, so it reads a fixed number of the newest reports' },
  { table: 'status_assignment_counts', cache: null,
    sql: "SELECT status,sum(count) count FROM status_assignment_counts WHERE status<>'queued' GROUP BY status",
    reason: 'One counter per worker and stored state, not rows per job; global status needs each worker contribution.' },
  { table: 'status_assignment_counts', cache: null,
    sql: "SELECT status,count FROM status_assignment_counts WHERE worker=? AND status<>'queued'",
    reason: 'Primary-key lookup of the bounded stored status buckets for one worker.' },
  { table: 'status_assignment_counts', cache: null,
    sql: 'SELECT DISTINCT worker FROM status_assignment_counts',
    reason: 'Reads only worker/status buckets; the status response itself names every represented worker.' },
  { table: 'progress', sql: 'SELECT id row_id,request_id,created_at at FROM progress ORDER BY id DESC LIMIT ?',
    cache: null, reason: 'status evidence (src/status-evidence.mjs): walks the primary key backwards and stops at LIMIT, so it reads a fixed number of the newest notes' },
  // Notification states that only a few rows hold at once (live 2026-12-15: 39 held and open, 0 uncertain, 37
  // uncertain_terminal of 171,144). The held reads use the partial index on held_kind, which holds only held rows.
  { table: 'notifications', sql: "SELECT count(*) n FROM notifications WHERE held_kind IS NOT NULL AND state IN ('pending','quiet') AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=notifications.request_id)",
    cache: null, reason: 'held wakes (Store.status): the partial index notifications_held holds only held notices, a few dozen live, and each looks up one request in decisions_request' },
  { table: 'notifications', sql: "SELECT count(*) n FROM notifications WHERE state='uncertain' AND kind IN ('t3','watch','blocker','break','event')",
    cache: null, reason: 'uncertain deliveries (Store.status): a transient state that settles to uncertain_terminal; 0 rows live' },
  { table: 'notifications', sql: "SELECT id,id notice_id,request_id,message_id,subscription_id,attempt_id,attempt_started_at,terminal_at,terminal_reason FROM notifications WHERE state='uncertain_terminal' ORDER BY terminal_at DESC LIMIT 20",
    cache: null, reason: 'released deliveries (Store.status): only deliveries that ended unconfirmed reach this state, 37 rows live' },
  { table: 'agent_messages', sql: "SELECT count(*) n,min(created_at) oldest FROM agent_messages WHERE read_at IS NULL AND state<>'delivered'",
    cache: unseen.OWNER_UNSEEN_CACHE_KEY, reason: 'messages of agents that did not reach the owner (src/agent-messages.mjs): the partial index agent_messages_undelivered holds only these, at most 50 for each worker' },
  // W1 pool charges (src/w1-pool.mjs): status reads open stop-unproved holds per worker only with the W1 chooser on
  // (DALAN_W1_LIVE=1), so the entry exists only then; otherwise the unused-entry check would refuse it.
  ...(chooser.w1Live?.() ? [{ table: 'stop_unproved_holds', sql: 'SELECT request_id,subject FROM stop_unproved_holds WHERE worker=? AND resolved_at IS NULL',
    cache: null, reason: 'open stop-unproved holds per pool (W1-46): the partial index stop_unproved_holds_open holds only unresolved holds; each keeps one seat charged, so a worker has at most its pool cap K of them' }] : []),
  // What no agent took (src/work-owner.mjs): 20 ms for all of them on live 2026-12-25, with 1,467 reports in a day and 113 open results.
  { table: 'reports', cache: null, sql: exact(OPEN_SQL.reports), reason: 'results that are open: the reports of the last day by the index recent_owner_reports; only the first look after a start goes further back' },
  { table: 'assignments', cache: null, sql: exact(OPEN_SQL.ended), reason: 'jobs that ended without a worker: the cancellations of the last day by the index recent_owner_cancellations' },
  { table: 'assignments', cache: null, sql: exact(OPEN_SQL.uncorrected), reason: 'originals whose correction was cancelled: the cancellations of the last day by the index recent_owner_cancellations' },
  ...['reports', 'uncorrected', 'known'].map(name => ({ table: 'job_revisions', cache: null, sql: exact(OPEN_SQL[name]), reason: 'an open result leaves out a corrected one: the revisions of one job by the index job_revisions_prior' })),
  ...UNSEEN,
  ...UNSEEN_SCOPES,
  ...KNOWN_READS.map(read=>read.sql?{...read,sql:exact(read.sql)}:read),
];

// Every table an alias may name in the statement: an alias reused in a subquery names more than one.
const aliasesOf = sql => {
  const map = new Map(), skip = /^(where|join|on|using|indexed|cross|left|inner|group|order|limit|natural|union|select|as|not)$/i;
  const add = (name, table) => map.set(name, new Set([...(map.get(name) ?? []), table]));
  for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+(\w+)(?:\s+(?:AS\s+)?(\w+))?/gi)) {
    add(m[1].toLowerCase(), m[1].toLowerCase());
    if (m[2] && !skip.test(m[2])) add(m[2].toLowerCase(), m[1].toLowerCase());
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

/** Tables of a bridge database, and for each the column sets that name one row: the primary key and every unique index. */
export function schemaOf(db) {
  const tables = new Map();
  for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all()) {
    const unique = [];
    const pk = db.prepare(`PRAGMA table_info("${name}")`).all().filter(c => c.pk > 0).sort((x, y) => x.pk - y.pk).map(c => c.name);
    if (pk.length) unique.push(pk);
    for (const index of db.prepare(`PRAGMA index_list("${name}")`).all())
      if (index.unique) unique.push(db.prepare(`PRAGMA index_info("${index.name}")`).all().map(c => c.name));
    tables.set(name.toLowerCase(), { unique });
  }
  return tables;
}

// What one SEARCH or SCAN step of a plan reads. selective: true when the step names one row or one job, or ends at a LIMIT
// after a range; otherwise says why not.
function judgeStep(step, sql, table, schema) {
  if (step.kind === 'SCAN') return { selective: false, why: 'whole-table scan' };
  if (/USING INTEGER PRIMARY KEY/.test(step.rest)) return { selective: true };
  if (/AUTOMATIC/.test(step.rest)) return { selective: false, why: 'builds a temporary index over the whole table' };
  const terms = (/\(([^)]*)\)\s*(?:LEFT-JOIN)?\s*$/.exec(step.rest)?.[1] ?? '').split(' AND ').map(t => /^(<expr>|[\w.]+)\s*([<>=]+|IS)\s*\?$/.exec(t.trim())).filter(Boolean);
  const equal = new Set(terms.filter(t => t[2] === '=' || t[2] === 'IS').map(t => t[1])), ranged = terms.filter(t => /[<>]/.test(t[2]));
  if ([...equal].some(c => JOB_KEYS.has(c))) return { selective: true };
  if (schema.get(table)?.unique.some(set => set.length > 0 && set.every(c => equal.has(c)))) return { selective: true };
  if (equal.has('status') && openStatusOnly(sql)) return { selective: true };
  if (ranged.length && /\bLIMIT\b/i.test(sql)) return { selective: true };
  if (equal.size && [...equal].every(c => LOW_CARDINALITY.has(c))) return { selective: false, why: `equality only on low-cardinality column ${[...equal].join(', ')}` };
  if (ranged.length) return { selective: false, why: `range on ${ranged.map(t => t[1]).join(', ')} without a LIMIT` };
  return { selective: false, why: `no key of one row or one job in (${[...equal].join(', ')})` };
}

/**
 * executed: Map(sql -> Set(cache key or null)); db: a read-only handle on the database those statements ran on. Every table
 * in its schema is history unless `bounded` names it. Returns {explained, reads}: the history reads every SELECT plan makes.
 */
export function historyReads(db, executed, { bounded = BOUNDED_TABLES } = {}) {
  const schema = schemaOf(db);
  for (const [name, reason] of bounded) if (!schema.has(name) || !(reason?.length > 20)) throw new Error(`bounded table ${name} is not in the schema or has no reason`);
  const reads = [];
  let explained = 0;
  for (const [sql, keys] of executed) {
    if (!/^\s*(SELECT|WITH)\b/i.test(sql)) continue;
    explained++;
    const aliases = aliasesOf(sql);
    for (const { detail } of db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all()) {
      const m = /^(SCAN|SEARCH) (\w+)(.*)$/.exec(detail);
      if (!m) continue;
      // An index the plan names says which table an ambiguous alias means.
      const indexed = /USING (?:COVERING )?INDEX (\S+)/.exec(m[3])?.[1];
      const owner = indexed ? db.prepare("SELECT lower(tbl_name) t FROM sqlite_master WHERE type='index' AND name=?").get(indexed)?.t : null;
      for (const table of owner ? [owner] : aliases.get(m[2].toLowerCase()) ?? [m[2].toLowerCase()]) {
        if (!schema.has(table) || bounded.has(table)) continue;
        const verdict = judgeStep({ kind: m[1], rest: m[3] }, sql, table, schema);
        if (!verdict.selective) reads.push({ sql: flat(sql), table, detail, why: verdict.why, keys: [...keys] });
      }
    }
  }
  return { explained, reads };
}

// True when `table` is named in the statement only inside the predicate marker `via` (<PROTOCOL_LIVE>).
const insidePredicate = (sql, via, table) => sql.includes(via) && !new RegExp(`\\b${table}\\b`).test(sql.replaceAll(via, ''));

/** Sort reads against ALLOWED. Prints every finding; returns {unexpected, uncached, stale}. */
export function judgeReads(reads, every = ALLOWED, { reportStale = true, scope = 'status' } = {}) {
  // An entry with a scope belongs to that judgement only (idle: statements timers run); the others apply to every judgement.
  const allowed = every.filter(entry => !entry.scope || entry.scope === scope);
  for (const entry of allowed) {
    if (typeof (entry.sql ?? entry.via) !== 'string') throw new Error(`ALLOWED ${entry.table} must name a whole statement string, or a predicate marker in via`);
    if (!(entry.reason?.length > 20 && 'cache' in entry)) throw new Error(`ALLOWED ${entry.table} ${entry.sql ?? entry.via} needs a reason and a cache key`);
  }
  const used = new Set(), uncached = [];
  const unexpected = reads.filter(read => {
    const entry = allowed.find(a => a.table === read.table && (a.sql ? a.sql === normalize(read.sql) : insidePredicate(normalize(read.sql), a.via, read.table)));
    if (!entry) return true;
    used.add(entry);
    if (read.keys.some(key => key !== entry.cache)) uncached.push({ ...read, entry });
    return false;
  });
  const stale = allowed.filter(entry => !used.has(entry) && !entry.optional);
  for (const read of uncached) console.log(`OUTSIDE CACHE ${read.table}: ran under ${read.keys.map(k => k ?? 'no cache').join(', ')}, allowed only under ${read.entry.cache ?? 'no cache'}\n  ${read.sql.slice(0, 300)}`);
  for (const read of unexpected) console.log(`HISTORY READ ${read.table}: ${read.detail} (${read.why})\n  ${read.sql.slice(0, 400)}`);
  for (const entry of reportStale ? stale : []) console.log(`STALE ALLOWED ${entry.table} ${(entry.sql ?? entry.via).slice(0, 120)}: ${entry.reason}`);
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

/**
 * Every history read of one path in a spy log. Statements on `dbFile` are planned on it; statements on any other file the
 * bridge opened (side stores) are planned on that file with the same rules; a statement the spy tied to no file fails the
 * test (`unattributed`), because it cannot be planned and must not drop out. `extra` adds statements a test ran itself.
 * Returns {explained, reads, unattributed, sideFiles}.
 */
export function pathReads(log, path, dbFile, { extra = new Map() } = {}) {
  return readsOfEntries(log.filter(l => l.path === path), dbFile, { extra, label: path });
}

/** The same judgement for statement records {db, sql, cache} that need no request path (the idle spy's table). */
export function readsOfEntries(entries, dbFile, { extra = new Map(), label = 'idle' } = {}) {
  // SQLite's location and the fixture's spelling may differ under a sandbox or a symlink.
  // Only the same database file inherits the main bounded-table policy; other databases stay strict.
  const mainIdentity = statSync(dbFile, { bigint: true });
  const aliases = new Set([dbFile]);
  for (const name of new Set(entries.map(entry => entry.db).filter(Boolean))) {
    if (name === dbFile) continue;
    const observed = statSync(name, { bigint: true, throwIfNoEntry: false });
    if (observed?.dev === mainIdentity.dev && observed.ino === mainIdentity.ino) aliases.add(name);
  }
  const onPath = entries.map(entry => aliases.has(entry.db) ? { ...entry, db: dbFile } : entry);
  const unattributed = onPath.filter(l => !l.db), sideFiles = [...new Set(onPath.filter(l => l.db && l.db !== dbFile).map(l => l.db))];
  const executedOn = file => {
    const executed = new Map();
    for (const { db, sql, cache } of onPath) if (db === file) executed.set(sql, (executed.get(sql) ?? new Set()).add(cache ?? null));
    return executed;
  };
  const executed = executedOn(dbFile);
  for (const [sql, keys] of extra) executed.set(sql, new Set([...(executed.get(sql) ?? []), ...keys]));
  const main = new DatabaseSync(dbFile, { readOnly: true });
  if (main.prepare("SELECT count(*) n FROM sqlite_master WHERE name='sqlite_stat1'").get().n !== 0) throw new Error('plans assume no sqlite_stat1');
  let { explained, reads } = historyReads(main, executed);
  main.close();
  for (const file of sideFiles) {
    const side = new DatabaseSync(file, { readOnly: true });
    const found = historyReads(side, executedOn(file), { bounded: new Map() });
    side.close();
    explained += found.explained; reads = reads.concat(found.reads);
  }
  for (const l of unattributed) console.log(`NO DATABASE FILE ${label}: ${flat(l.sql).slice(0, 200)}`);
  return { explained, reads, unattributed, sideFiles };
}
