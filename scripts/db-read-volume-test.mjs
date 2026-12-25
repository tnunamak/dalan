#!/usr/bin/env node
// The queries that run on a timer or on every owner read must use an index. On the live database (428 MB) these scanned whole
// tables, 2.7 GB per minute, and under memory pressure each scan was a disk read that blocked the event loop for seconds.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { lifecycleMetrics } from '../src/lifecycle.mjs';
import { ensureRecentOwnerInboxIndexes } from '../src/w2-owner-inbox.mjs';
import { parseWorkers } from '../src/workers.mjs';
import { statusEvidence, EVIDENCE_LOOKBACK } from '../src/status-evidence.mjs';

const dir = mkdtempSync(join(tmpdir(), 'dalan-read-volume-'));
let now = Date.parse('2026-11-24T00:00:00.000Z');
const limits = { intervalMs: 600000, maxCount: 3, silenceMs: 1200000, leaseMs: 3600000, laneCapacity: 6 };
const open = (name, options = {}) => new Store(join(dir, `${name}.db`), { now: () => now, random: () => 0.5, capacity: 6, limits, ...options });
const payload = id => ({ schema_version: 1, request_id: id, brief: `read volume ${id}`, inputs: [], expected_output: 'one result', execution_scope: 'read-only' });
const pass = message => console.log(`PASS ${message}`);

// The statements one call runs, each with its query plan.
function plansOf(store, call, include = () => true) {
  const seen = [];
  const prepare = store.db.prepare.bind(store.db);
  store.db.prepare = sql => { seen.push(sql); return prepare(sql); };
  try { call(); } finally { store.db.prepare = prepare; }
  return seen.filter(include).map(sql => {
    const marks = (sql.match(/\?/g) ?? []).length;
    return { sql: sql.replace(/\s+/g, ' '), plan: prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(marks).fill(null)).map(row => row.detail) };
  });
}
const fullScans = plans => plans.filter(p => /^SCAN (assignments|notifications|progress|reports)$/.test(p));
const find = (statements, text) => { const hit = statements.find(s => s.sql.includes(text)); assert(hit, `no statement containing ${text}`); return hit; };

try {
  const store = open('main');
  const indexes = new Set(store.db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map(row => row.name));
  for (const name of ['notifications_due_live', 'notifications_held', 'progress_request', 'assignments_worker_status', 'claims_claimed_at', 'claims_acquisition', 'claims_worker_time']) assert(indexes.has(name), `missing index ${name}`);
  const version = store.db.prepare('PRAGMA user_version').get().user_version;
  store.db.close();
  const reopened = open('main');
  assert.equal(reopened.db.prepare('PRAGMA user_version').get().user_version, version, 'the indexes must not change the schema version, so older code can open the database');
  reopened.db.close();
  pass('read indexes exist, are created idempotently, and leave the schema version alone');

  const s = open('plans');
  ensureRecentOwnerInboxIndexes(s.db); // the server builds these at its start, before it answers anything
  for (const id of ['a', 'b', 'c']) s.submit(payload(id), { mode: 'none' }, null, 'owner');
  const claim = s.claim('a', 'dot', 'subject', 6);
  s.db.prepare('INSERT INTO progress(request_id,note,created_at) VALUES(?,?,?)').run('a', 'note', s.stamp());

  const due = plansOf(s, () => s.due());
  assert(find(due, 'FROM notifications WHERE kind IN').plan.some(p => p.includes('notifications_due_live')), 'due() must use the partial index');
  const get = plansOf(s, () => s.get('a'));
  const progress = find(get, 'FROM progress p').plan;
  assert(progress.some(p => /SEARCH p USING INDEX progress_request \(request_id=\?\)/.test(p)), 'get() must find progress by request_id');
  assert.deepEqual(progress.filter(p => /^SCAN (p|m)\b/.test(p)), [], 'get() must not scan progress or its worker-message join');
  assert.deepEqual(fullScans(get.flatMap(x => x.plan)), [], 'get() scans no whole table');
  // An inbox asks this for every one of up to 500 jobs in one call, so a scan here blocks the bridge for seconds.
  const settling = plansOf(s, () => s.verificationSettling('a'));
  find(settling, 'delegated_result_obligations');
  assert.deepEqual(settling.filter(x => x.plan.some(p => /^SCAN /.test(p))), [], 'an open owner check is found through the job\u2019s report, without a scan');
  const status = plansOf(s, () => s.status({ limits, capacity: 6 }));
  // A newest-rows window walks the rowid index backwards and stops at its LIMIT; it is not a whole-table scan.
  const windowed = x => /^SELECT [^;]* FROM \w+ ORDER BY (?:id|rowid) DESC LIMIT \?$/.test(x.sql.trim());
  const statusScans = fullScans(status.filter(x => !windowed(x)).flatMap(x => x.plan));
  assert.deepEqual(statusScans, [], `status() scans no whole table: ${JSON.stringify(statusScans)}`);
  // Whether a worker can run commands: both reads touch the reports of the last hour only, in their order, without a sort.
  s.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,worker) VALUES('b','c1','blocked','reason: other, No space left on device','','r1',?,'dot')").run(s.stamp());
  const commands = plansOf(s, () => assert(s.cannotRunCommands('dot')));
  assert.equal(commands.length, 2);
  for (const q of commands) {
    assert(q.plan.some(p => /^SEARCH (reports|r) USING INDEX recent_owner_reports \(created_at>\?\)$/.test(p)), `reads the last hour by index: ${q.plan}`);
    assert(!q.plan.some(p => /^SCAN|TEMP B-TREE/.test(p)), `no scan and no sort: ${q.plan}`);
  }
  assert(find(status, 'FROM status_assignment_counts WHERE worker=?').plan.some(p => /^SEARCH status_assignment_counts USING/.test(p)), 'status() reads one worker\u2019s counters by key');
  const indexedWorkerSearch = plan => plan.some(p => /SEARCH claims USING (?:COVERING )?INDEX claims_worker_time \(<expr>[=>]/.test(p));
  assert(indexedWorkerSearch(find(status, 'ORDER BY claimed_at DESC LIMIT 1').plan), 'status() seeks to the worker before looking for the last claim');
  assert(indexedWorkerSearch(find(status, 'CAST(worker AS TEXT)>=?').plan), 'status() seeks to the first worker instead of scanning claim rows');
  assert(indexedWorkerSearch(find(status, 'CAST(worker AS TEXT)>?').plan), 'status() seeks past all of the previous worker’s claims');
  assert.equal(s.status({ limits, capacity: 6 }).last_claim_at, s.stamp(), 'status publishes the default worker’s newest claim');
  const reserve = plansOf(s, () => s.reserveIdleMinutes24h('alpha', { ...limits, workerCallerReserve: { alpha: 1 } }, 6));
  assert(indexedWorkerSearch(find(reserve, 'ORDER BY claimed_at ASC LIMIT 1').plan), 'reserve metrics seek to the worker before looking for its first claim');
  // Finish hand-offs look up earlier grants by acquisition ID; ordering by claim time must not walk every claim.
  const handoffPlan = sql => s.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('dot', 'subject', 'handoff-x').map(row => row.detail);
  assert(handoffPlan('SELECT request_id,state FROM claims WHERE worker=? AND subject=? AND acquisition_id=?').some(p => p.includes('claims_acquisition')), 'a hand-off slot is found by acquisition ID');
  assert(!handoffPlan('SELECT c.request_id,c.state,c.acquisition_id,a.status FROM claims c JOIN assignments a USING(request_id) WHERE c.worker=? AND c.subject=? AND c.acquisition_id IN (?) ORDER BY +c.claimed_at,c.rowid').some(p => /^SCAN c\b/.test(p)), 'earlier hand-off grants are found without scanning every claim');
  for (const q of status.filter(q => /FROM claims c JOIN assignments a/.test(q.sql))) assert(!q.plan.some(p => /^SCAN c\b/.test(p)), `status() must not scan every claim: ${q.sql}`);
  // Old queued work must seek its own events, not walk all newer queued events
  // of other requests by type/time for every pending row.
  const oldNow = now;
  now += 1_000;
  s.lifecycle('b', 'queued', 'system', 'expired_requeued', null);
  const bQueuedAt = s.stamp();
  now += 1_000;
  s.lifecycle('c', 'queued', 'system', 'expired_requeued', null);
  const cQueuedAt = s.stamp();
  const queue = s.queuedRows();
  assert.equal(queue.find(row => row.request_id === 'b')?.queued_at, bQueuedAt);
  assert.equal(queue.find(row => row.request_id === 'c')?.queued_at, cQueuedAt);
  for (const [name, call] of [
    ['re-wake candidates', () => s.queuedRows()],
    ['unclaimed status', () => s.unclaimedAfterReannounce(limits, 'dot')],
  ]) {
    const plan = find(plansOf(s, call), 'SELECT max(l.at)').plan;
    assert(plan.some(detail => /SEARCH l USING (?:COVERING )?INDEX lifecycle_events_request \(request_id=\?\)/.test(detail)),
      `${name} must seek lifecycle events for the queued request: ${plan.join('; ')}`);
    assert(!plan.some(detail => detail.includes('lifecycle_events_type_at')), `${name} must not walk the global queued history`);
  }
  now = oldNow;
  pass('re-wake and unclaimed queues seek lifecycle events by request and preserve the last queued time');

  const finish = plansOf(s, () => s.finish('a', claim.claim_id, 'completed', 'done', 'done', 'subject'));
  assert(find(finish, "result superseded question").plan.some(p => p.includes('request_id=?')), 'finish() looks up its own notifications by request_id');
  assert.deepEqual(fullScans(find(finish, 'result superseded question').plan), [], 'finish() scans no whole table');
  s.db.close();
  pass('due(), get(), status() and finish() use indexes: no whole-table scan of assignments, notifications, progress or reports');

  const metrics = open('lifecycle-metrics-plans');
  const metricStart = now;
  try {
    metrics.submit({ ...payload('kind-history'), task_kind: 'fixture' }, { mode: 'none' }, null, 'owner');
    metrics.submit(payload('queue-history'), { mode: 'none' }, null, 'owner');
    const addEvent = metrics.db.prepare("INSERT INTO lifecycle_events(request_id,type,at,actor,source,reason) VALUES(?,?,?,'owner','live',?)");
    addEvent.run('kind-history', 'working', metrics.stamp(), null);
    addEvent.run('kind-history', 'completed', metrics.stamp(), 'outcome=completed');
    addEvent.run('kind-history', 'check_passed', metrics.stamp(), null);
    addEvent.run('missing-history', 'completed', metrics.stamp(), 'outcome=completed');
    now += 1000;
    let report;
    const evidence = plansOf(metrics, () => { report = lifecycleMetrics(metrics, { since: new Date(metricStart).toISOString() }); },
      sql => sql.includes('SELECT e.*') || sql.includes('FROM json_each(?) ids'));
    const timeline = find(evidence, 'SELECT e.* FROM lifecycle_events e');
    assert(!timeline.plan.some(p => /\bassignments\b|\ba USING INDEX\b/.test(p)), 'metrics timeline does not read assignments');
    const kinds = find(evidence, 'FROM json_each(?) ids LEFT JOIN assignments a');
    assert(kinds.plan.some(p => /SEARCH a USING .*INDEX .*\(request_id=\?\)/.test(p)), 'metrics seeks each relevant assignment by request_id');
    assert.equal(report.throughput.by_kind['fixture/normal'].value, 1, 'legacy payload kind is preserved');
    assert.equal(report.by_kind['fixture/normal'].checks.passed.value, 1, 'the same kind covers checks and completions');
    assert.equal(report.throughput.by_kind['unknown/normal'].value, 1, 'an event with no assignment retains its fallback kind');
  } finally {
    now = metricStart;
    metrics.db.close();
  }
  pass('metrics reads kind only for windowed check/completion jobs and preserves legacy and missing kinds');

  const initialTime = now;
  const workers = parseWorkers({ workers: {
    alpha: { connections: [{ issuer: 'https://fixture.example', subject: 'fixture-user', client_id: 'client-alpha' }] },
    beta: { connections: [{ issuer: 'https://fixture.example', subject: 'fixture-user', client_id: 'client-beta' }] },
  } });
  const history = open('claim-history', { workers });
  try {
    for (const [id, worker] of [['second', 'alpha'], ['first', 'alpha'], ['earlier', 'alpha'], ['other', 'beta']]) {
      const task = payload(id);
      history.submit(task, { mode: 'none' }, null, 'owner', false, null, 'normal', null, task, null, worker);
      // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; each job gets its own profile (domain) so the test can still claim them out of assignment order.
      history.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run(JSON.stringify([`w1-fixture-${id}`]), id);
    }
    // Claims enter in a different order from their assignments; the earliest timestamp is inserted last.
    history.claim('first', 'fixture-worker', 'fixture-user', 6, null, 'alpha');
    history.claim('second', 'fixture-worker', 'fixture-user', 6, null, 'alpha');
    now -= 1;
    history.claim('earlier', 'fixture-worker', 'fixture-user', 6, null, 'alpha');
    now -= 1;
    history.claim('other', 'fixture-worker', 'fixture-user', 6, null, 'beta');
    const latest = new Date(initialTime).toISOString();
    const earliest = new Date(initialTime - 1).toISOString();
    const otherTime = new Date(now).toISOString();
    assert.deepEqual(history.claims().map(({ request_id, claimed_at }) => [request_id, claimed_at]),
      [['other', otherTime], ['earlier', earliest], ['first', latest], ['second', latest]], 'active claims sort by timestamp, then claim insertion');
    assert.equal(history.claimHistoryTime('alpha'), earliest);
    assert.equal(history.claimHistoryTime('alpha', true), latest);
    assert.equal(history.claimHistoryTime('beta', true), otherTime);
    assert.equal(history.claimHistoryTime('absent', true), null);
    assert.deepEqual(history.claimHistoryWorkers(), ['alpha', 'beta'], 'each historical worker appears once');
    assert.equal(history.status({ limits, capacity: 6 }).last_claim_at, null, 'the default status does not borrow another worker’s claim history');
  } finally {
    now = initialTime;
    history.db.close();
  }
  pass('claim history preserves timestamp ties and keeps each worker’s history separate');

  // statusEvidence reads only new rows. Its answer must equal reading every row each time.
  const e = open('evidence');
  const denial = /auto-?review|guardian|denied|not approved|paused out of precaution/i;
  const waiting = /auto.?stop|paused out of precaution|(?:resume|confirmation|approval).*(?:required|requested|needed)|(?:waiting|wait).*(?:guardian|confirmation|approval)/i;
  const naive = () => {
    const rows = [
      ...e.db.prepare('SELECT request_id,id row_id,created_at at,note text FROM progress').all().map(r => ({ ...r, source: 'progress' })),
      ...e.db.prepare('SELECT request_id,rowid row_id,created_at at,summary text FROM reports').all().map(r => ({ ...r, source: 'report' })),
      ...e.db.prepare('SELECT request_id,rowid row_id,created_at at,summary text FROM late_evidence').all().map(r => ({ ...r, source: 'late_evidence' })),
    ];
    const summarize = predicate => {
      const matches = rows.filter(r => predicate(r.text)).sort((a, b) => b.at.localeCompare(a.at));
      return { count: new Set(matches.map(r => r.request_id)).size, last_at: matches[0]?.at ?? null, evidence: matches.slice(0, 20).map(({ request_id, row_id, at, source }) => ({ request_id, row_id, at, source })) };
    };
    return { denial_suspected: summarize(t => denial.test(t)), worker_reported_guardian_wait: summarize(t => denial.test(t) && waiting.test(t)) };
  };
  const incremental = () => { const { denial_suspected, worker_reported_guardian_wait } = statusEvidence(e); return { denial_suspected, worker_reported_guardian_wait }; };
  assert.deepEqual(incremental(), naive(), 'empty');
  const texts = ['Guardian auto-stop; confirmation requested', 'plain progress', 'Auto-review denied the change', 'waiting for guardian approval', 'nothing here', 'paused out of precaution'];
  let n = 0;
  for (let round = 0; round < 6; round++) {
    for (const text of texts.slice(0, 2 + round)) {
      const id = `r${n++}`;
      e.submit(payload(id), { mode: 'none' }, null, 'owner');
      now += 1000;
      e.db.prepare('INSERT INTO progress(request_id,note,created_at) VALUES(?,?,?)').run(id, text, e.stamp());
      // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; rows that get claimed sit in their own profile (domain) while the unclaimed ones stay queued.
      if (n % 2 === 0) { e.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run(JSON.stringify([`w1-fixture-${id}`]), id); const c = e.claim(id, 'dot', 'subject', 6); e.finish(id, c.claim_id, 'completed', text, 'result', 'subject'); }
      if (n % 3 === 0) e.db.prepare("INSERT INTO late_evidence(request_id,claim_id,epoch,worker,outcome,summary,result,full_sha256,truncated,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)").run(id, 'claim_x', 1, 'dot', 'completed', text, 'late', 'sha', 0, e.stamp());
    }
    assert.deepEqual(incremental(), naive(), `round ${round}`);
    assert.deepEqual(incremental(), naive(), `round ${round} repeated with no new rows`);
  }
  assert(naive().denial_suspected.count > 0, 'the fixture must contain denial evidence');
  e.db.close();
  pass('statusEvidence reads only new rows and still equals a full read after every batch of inserts');

  // A fresh store starts at the newest EVIDENCE_LOOKBACK rows of each source, so a restart does not read all history.
  const l = open('lookback');
  l.submit(payload('old'), { mode: 'none' }, null, 'owner');
  const note = l.db.prepare('INSERT INTO progress(request_id,note,created_at) VALUES(?,?,?)');
  l.db.exec('BEGIN');
  note.run('old', 'Auto-review denied the change', l.stamp());
  for (let i = 0; i < EVIDENCE_LOOKBACK; i++) note.run('old', 'plain progress', l.stamp());
  l.db.exec('COMMIT');
  assert.equal(statusEvidence(l).denial_suspected.count, 0, 'a denial older than the lookback is not read on the first call');
  note.run('old', 'Auto-review denied the change', l.stamp());
  assert.equal(statusEvidence(l).denial_suspected.count, 1, 'a later denial is read');
  l.db.close();
  pass('statusEvidence starts at the newest rows on a fresh store');
} finally { rmSync(dir, { recursive: true, force: true }); }
