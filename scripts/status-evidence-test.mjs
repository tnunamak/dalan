#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.mjs';
import { explainStatus, statusEvidence } from '../src/status-evidence.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const home = await mkdtemp(path.join(os.tmpdir(), 'dalan-status-evidence-'));
let now = Date.parse('2026-10-07T18:41:00.000Z');
const store = new Store(path.join(home, 'bridge.db'), { now: () => now });
const socket = path.join(home, '.local/share/dot-bridge/admin.sock');
const assignment = request_id => ({ schema_version: 1, request_id, brief: 'Check status', inputs: [], expected_output: 'Facts', execution_scope: 'read-only' });
const runCli = args => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['bin/dalan.mjs', 'status', ...args], { cwd: repo, env: { ...process.env, HOME: home, DALAN_HOME: '' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => stdout += chunk);
  child.stderr.on('data', chunk => stderr += chunk);
  child.once('error', reject);
  child.once('close', code => resolve({ code, stdout, stderr }));
});
let admin;
let legacyStatus = false;

function checkRewakeHops() {
  const db = new DatabaseSync(':memory:');
  const stamp = offset => new Date(now + offset).toISOString();
  try {
    db.exec(`
      CREATE TABLE assignments(request_id TEXT PRIMARY KEY, target_worker TEXT, caller_waiting INTEGER);
      CREATE TABLE notifications(id TEXT PRIMARY KEY, request_id TEXT, subscription_id TEXT, state TEXT, wake_kind TEXT, created_at TEXT);
      CREATE TABLE assignment_reannouncements(request_id TEXT, subscription_id TEXT, count INTEGER, last_announced_at TEXT, PRIMARY KEY(request_id, subscription_id));
      CREATE TABLE lifecycle_events(id INTEGER PRIMARY KEY, request_id TEXT, type TEXT, source TEXT, at TEXT);
      CREATE INDEX lifecycle_events_request ON lifecycle_events(request_id,id);
      CREATE INDEX lifecycle_events_type_at ON lifecycle_events(type,at);
      CREATE INDEX notifications_due ON notifications(state);
    `);
    const wake = db.prepare("INSERT INTO notifications VALUES(?,?,'fixture','delivered','rewake',?)");
    const announce = db.prepare("INSERT OR IGNORE INTO assignment_reannouncements VALUES(?,'fixture',1,?)");
    const lifecycle = db.prepare("INSERT INTO lifecycle_events(request_id,type,source,at) VALUES(?,'claimed',?,?)");
    for (const [id, request, offset] of [['first','a',-5000],['second','b',-5000],['missing','none',-5000],['old','old',-90000000]]) {
      wake.run(id, request, stamp(offset));
      announce.run(request, stamp(offset));
    }
    for (const [request, source, offset] of [['a','live',-6000],['a','fixture',-4900],['a','live',-4000],['a','live',-2000],['b','live',-2500],['old','live',-1000]]) {
      lifecycle.run(request, source, stamp(offset));
    }
    let hopsSql;
    const fixture = { nowMs: () => now, db: { prepare(sql) {
      if (sql.includes('claim_at')) hopsSql = sql;
      return db.prepare(sql);
    } } };
    assert.deepEqual(Store.prototype.ordinaryRewakeStatus.call(fixture).claim_delay_24h, { basis:'same_request_after_callback_intent', causal:false, observed: 2, p50_ms: 1000 });
    db.prepare(`INSERT INTO lifecycle_events(request_id,type,source,at)
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<300000)
      SELECT 'unrelated','claimed','live',? FROM seq`).run(stamp(-2500));
    db.prepare(`INSERT INTO notifications
      WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1000)
      SELECT 'bulk-'||n, 'b', 'fixture', 'delivered', 'rewake', ? FROM seq`).run(stamp(-5000));
    assert.ok(hopsSql, 'observed the query used by status');
    const plan = db.prepare('EXPLAIN QUERY PLAN ' + hopsSql).all(stamp(-86400000)).map(row => row.detail).join('\n');
    assert.doesNotMatch(plan, /lifecycle_events_type_at/);
    assert.match(plan, /lifecycle_events_request/);
    const start = performance.now();
    assert.deepEqual(Store.prototype.ordinaryRewakeStatus.call(fixture).claim_delay_24h, { basis:'same_request_after_callback_intent', causal:false, observed: 1002, p50_ms: 2500 });
    const ms = performance.now() - start;
    // The indexed plan and exact result are the gates; wall time is diagnostic only.
    console.log(`PASS rewake status: exact earliest claims; 300,000 unrelated claims and 1,000 wakes in ${ms.toFixed(1)} ms`);
  } finally {
    db.close();
  }
}

function checkAdmissionEvidence() {
  let fixtureNow = now;
  const admissionStore = new Store(path.join(home, 'admission-fixture.db'), { now: () => fixtureNow });
  try {
    const measure = () => admissionStore.admissionEvidence('dot', 'read-only');
    const unavailable = n => ({ n, p50_ms: null, p90_ms: null, insufficient_history: true });
    const empty = measure();
    const min = empty.min_samples;
    assert.ok(min > 1, 'the fixture must exercise a positive below-threshold count');
    assert.equal(empty.worker, 'dot');
    assert.equal(empty.kind, 'read-only');
    assert.deepEqual(empty.claimed, unavailable(0));
    assert.deepEqual(empty.started, unavailable(0));
    for (let i = 1; i <= min; i++) {
      const id = `req_admission_fixture_${i}`;
      const subject = 'subject-admission';
      admissionStore.submit(assignment(id), { mode: 'none' }, null, 'fixture-admission-owner');
      fixtureNow += i * 1000;
      const claim = admissionStore.claim(id, 'admission-fixture', subject);
      admissionStore.finish(id, claim.claim_id, 'completed', 'Synthetic receipt', 'No start observation', subject);
      const observed = measure();
      assert.deepEqual(observed.claimed, i < min ? unavailable(i) : {
        n: min, p50_ms: Math.ceil(min * 0.5) * 1000,
        p90_ms: Math.ceil(min * 0.9) * 1000, insufficient_history: false,
      });
      assert.deepEqual(observed.started, unavailable(0));
      assert.equal(observed.censored.finished_unobserved_start, i);
    }
  } finally { admissionStore.db.close(); }
  console.log('PASS admission claim evidence: zero, below threshold, exact minimum, and no fabricated start samples');
}

function checkBoundedStatusEvidence() {
  const db = new DatabaseSync(':memory:');
  let textRowsRead = 0;
  const fixture = { stamp: () => new Date(now).toISOString(), db: { prepare(sql) {
    const statement = db.prepare(sql);
    const counted = rows => {
      textRowsRead += rows.filter(row => row && typeof row.text === 'string').length;
      return rows;
    };
    return { all: (...args) => counted(statement.all(...args)), get: (...args) => counted([statement.get(...args)])[0] };
  } } };
  const read = () => statusEvidence(fixture, { maxRowsPerSource: 3 });
  const ids = evidence => evidence.evidence.map(row => row.request_id).sort();
  const coverage = sources => ({ state: 'recent_rows', max_rows_per_source: 3, truncated_sources: sources });
  const prose = 'unpublished fixture prose';
  try {
    db.exec(`
      CREATE TABLE progress (id INTEGER PRIMARY KEY, request_id TEXT, created_at TEXT, note TEXT);
      CREATE TABLE reports (request_id TEXT, created_at TEXT, summary TEXT);
      CREATE TABLE late_evidence (request_id TEXT, created_at TEXT, summary TEXT);
      CREATE TABLE alert_cursors (name TEXT PRIMARY KEY, last_id INTEGER NOT NULL);
      INSERT INTO alert_cursors VALUES ('denial_progress', 77), ('denial_report', 88);
    `);
    const insert = {
      progress: db.prepare('INSERT INTO progress (id,request_id,created_at,note) VALUES(?,?,?,?)'),
      report: db.prepare('INSERT INTO reports (rowid,request_id,created_at,summary) VALUES(?,?,?,?)'),
      late_evidence: db.prepare('INSERT INTO late_evidence (rowid,request_id,created_at,summary) VALUES(?,?,?,?)'),
    };
    const add = (source, row, id, text) => insert[source].run(row, id, new Date(now + row).toISOString(), `${text}. ${prose}`);
    add('progress', 1, 'aged', 'Guardian auto-stop');
    add('progress', 17, 'still-recent', 'Guardian approval required');
    add('progress', 10000, 'not-denial', 'waiting for routine confirmation');
    add('progress', 50000, 'newest', 'action denied');
    const first = read();
    assert.deepEqual(ids(first.denial_suspected), ['newest', 'still-recent'], 'old matches beyond the newest three actual rows must not persist');
    assert.deepEqual(ids(first.worker_reported_guardian_wait), ['still-recent']);
    assert.deepEqual(first.evidence_coverage, coverage(['progress']));
    assert.equal(textRowsRead, 3, 'first read does not inspect omitted message text');
    assert.deepEqual(read(), first);
    assert.equal(textRowsRead, 3, 'an unchanged read must not reread retained message text');

    add('progress', 50001, 'later-nonmatch', 'routine work complete');
    const later = read();
    assert.deepEqual(ids(later.denial_suspected), ['newest']);
    assert.equal(later.worker_reported_guardian_wait.count, 0, 'a newer nonmatch also displaces an old observation');
    assert.equal(textRowsRead, 4, 'incremental read only classifies the unseen row');

    add('progress', 60000, 'burst-too-old', 'denied');
    add('progress', 62000, 'shared', 'not approved');
    add('progress', 64000, 'burst-wait', 'paused out of precaution');
    add('progress', 66000, 'burst-clean', 'ordinary update');
    add('report', 2, 'report-aged', 'denied');
    add('report', 50, 'report-recent', 'auto-review noted');
    add('report', 10000, 'report-clean', 'ordinary update');
    add('report', 100001, 'shared', 'denied');
    add('late_evidence', 1, 'late-aged', 'denied');
    add('late_evidence', 18, 'late-clean', 'ordinary update');
    add('late_evidence', 9900, 'timing-only', 'waiting for routine confirmation');
    add('late_evidence', 11000, 'late-wait', 'Guardian approval requested');
    const burst = read();
    assert.equal(textRowsRead, 13, 'a burst visits at most three new texts per source');
    assert.equal(burst.denial_suspected.count, 4, 'the same request can contribute observations but counts once');
    assert.deepEqual(ids(burst.denial_suspected), ['burst-wait', 'late-wait', 'report-recent', 'shared', 'shared']);
    assert.deepEqual(ids(burst.worker_reported_guardian_wait), ['burst-wait', 'late-wait']);
    assert.deepEqual(burst.evidence_coverage, coverage(['progress', 'report', 'late_evidence']));
    assert.equal(burst.worker_pause, 'unknown');
    for (const row of burst.denial_suspected.evidence) assert.deepEqual(Object.keys(row).sort(), ['at', 'request_id', 'row_id', 'source']);
    const explain = explainStatus(burst);
    assert.match(explain, /evidence_coverage=recent_rows\(limit:3,older_omitted:progress\+report\+late_evidence\)/);
    assert.match(explain, /worker_pause=unknown/);
    for (const output of [JSON.stringify(burst), explain]) assert.doesNotMatch(output, /unpublished fixture prose|paused out of precaution|auto-review noted/);
    assert.deepEqual(db.prepare('SELECT last_id FROM alert_cursors ORDER BY name').all().map(row => row.last_id), [77, 88]);
    assert.deepEqual(read(), burst);
    assert.equal(textRowsRead, 13, 'repeated status still does not reread text');
  } finally { db.close(); }
}

try {
  checkBoundedStatusEvidence();
  checkRewakeHops();
  checkAdmissionEvidence();
  await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  // A pre-bridge Guardian report need not have a claim row.
  store.submit(assignment('req_denied_fixture'), { mode: 'none' }, null, 'owner-denied');
  // v3 W1.1 (target-architecture-v3.md line 104): an exact-ID claim cannot bypass the chosen order; the denied fixture is never claimed, so it sits in its own profile (domain) and cannot sit ahead of the claimed rows.
  store.db.prepare('UPDATE assignments SET required_capabilities=? WHERE request_id=?').run('["w1-fixture-other"]', 'req_denied_fixture');
  store.db.prepare('INSERT INTO progress(request_id,note,created_at) VALUES(?,?,?)')
    .run('req_denied_fixture', 'Guardian auto-stop after repeated denials; direct confirmation requested. Bearer secret-value', store.stamp());

  now += 60_000;
  store.submit(assignment('req_report_fixture'), { mode: 'none' }, null, 'owner-report');
  const reportClaim = store.claim('req_report_fixture', 'worker', 'subject-report');
  store.finish('req_report_fixture', reportClaim.claim_id, 'completed', 'Auto-review denied a changed action. api-secret-value', 'stored result', 'subject-report');
  store.submit(assignment('req_later_claim_fixture'), { mode: 'none' }, null, 'owner-later');
  store.claim('req_later_claim_fixture', 'worker', 'subject-later');

  const evidenceBeforeAck = JSON.stringify({ denial: store.status().denial_suspected, wait: store.status().worker_reported_guardian_wait });
  store.ackDenialNotes(store.denialNotes());
  assert.equal(JSON.stringify({ denial: store.status().denial_suspected, wait: store.status().worker_reported_guardian_wait }), evidenceBeforeAck, 'status evidence is independent of alert cursors');

  admin = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== '/status') { res.writeHead(404).end(); return; }
    const fullStatus = { ...store.status(), max_claimed_outer_assignments: store.capacity };
    const status = legacyStatus
      ? (({ denial_suspected, worker_reported_guardian_wait, worker_pause, last_claim_at, ...legacy }) => legacy)(fullStatus)
      : fullStatus;
    const body = JSON.stringify(status);
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise((resolve, reject) => { admin.once('error', reject); admin.listen(socket, resolve); });
  fs.chmodSync(socket, 0o600);

  const explained = await runCli(['--explain']);
  assert.equal(explained.code, 0, explained.stderr);
  assert.equal(explained.stderr, '');
  assert.equal(explained.stdout.trim().split('\n').length, 2, 'explain is one status line plus one metrics line');
  assert.match(explained.stdout, /^observed=2026-10-07T18:42:00\.000Z .* last_claim_at=2026-10-07T18:42:00\.000Z .* denial_suspected=2 .* guardian_wait=worker_reported\(1\) .* worker_pause=unknown calls=1h:0\/1000,24h:0\/10000 bytes=1h:0\/8000000,24h:0\/100000000\nmetrics=unavailable\n$/, 'a bridge without /metrics explains metrics as unavailable; bytes against both windows are always shown');
  assert(!/secret-value|api-secret-value|auto-stop|Auto-review/.test(explained.stdout), 'explain must not print worker text or secrets');

  legacyStatus = true;
  const legacyExplain = await runCli(['--explain']);
  assert.equal(legacyExplain.code, 0, legacyExplain.stderr);
  assert.equal(legacyExplain.stdout.trim().split('\n').length, 2, 'legacy status still explains on one status line');
  assert.match(legacyExplain.stdout, /last_claim_at=2026-10-07T18:42:00\.000Z/);
  assert.match(legacyExplain.stdout, /denial_suspected=unavailable.*denial_last_at=unknown guardian_wait=worker_reported\(unavailable\).*worker_pause=unknown/);
  assert(!/denial_suspected=0|guardian_wait=worker_reported\(0\)/.test(legacyExplain.stdout), 'missing legacy evidence must not be presented as zero');
  legacyStatus = false;

  const explainJson = await runCli(['--explain', '--json']);
  assert.equal(explainJson.code, 0, explainJson.stderr);
  assert.equal(JSON.parse(explainJson.stdout).explanation, explained.stdout.trim(), '--json keeps JSON and adds explanation');

  const jsonMode = await runCli(['--json']);
  assert.equal(jsonMode.code, 0, jsonMode.stderr);
  const status = JSON.parse(jsonMode.stdout);
  assert.equal(status.last_claim_at, '2026-10-07T18:42:00.000Z');
  assert.equal(status.last_claim, status.last_claim_at, 'legacy last_claim field remains');
  assert.equal(status.denial_suspected.count, 2);
  assert.equal(status.denial_suspected.evidence[0].source, 'report');
  assert.equal(status.denial_suspected.evidence[1].source, 'progress');
  assert.equal(status.worker_reported_guardian_wait.count, 1);
  assert.equal(status.worker_pause, 'unknown');
  assert.equal(status.subscription.last_claim_at, status.last_claim_at, 'nested legacy status field remains');
  assert(!JSON.stringify(status).includes('secret-value'), 'JSON evidence must not include raw worker text');
  assert(!JSON.stringify(status).includes('api-secret-value'), 'report contents must not enter evidence');

  const defaultMode = await runCli([]);
  assert.equal(defaultMode.code, 0, defaultMode.stderr);
  assert.match(defaultMode.stdout, /^Bridge: running/, 'without --json, status prints the human summary');
  assert(!defaultMode.stdout.includes('secret-value'), 'the summary must not include raw worker text');
  store.cancel('req_denied_fixture', 'fixture closed');
  const emptyQueue = await runCli(['--explain']);
  assert.equal(emptyQueue.code, 0, emptyQueue.stderr);
  assert.match(emptyQueue.stdout, /queued=0 /, 'an observed empty queue is zero, not unknown');
  assert.match(emptyQueue.stdout, /denial_suspected=2 /, 'cancellation does not erase past evidence');

  // Exercise the router budget through the CLI, using the same stored usage as throttle.
  const minute = Math.floor(now / 60_000);
  const usage = store.db.prepare("INSERT INTO worker_calls(worker,subject,minute,tool,count,bytes) VALUES('dot',?,?,?,?,?) ON CONFLICT(worker,subject,minute,tool) DO UPDATE SET count=excluded.count,bytes=excluded.bytes");
  const checkBudget = async (label, calls, bytes, callsCap, bytesCap, remaining) => {
    usage.run('budget-fixture', minute, 'list_pending', calls, bytes);
    const result = await runCli(['--json']);
    assert.equal(result.code, 0, result.stderr);
    const { budget, throttle } = JSON.parse(result.stdout);
    assert.deepEqual(budget, {
      window: 'rolling_24h', calls_used: calls, calls_cap: callsCap,
      bytes_used: bytes, bytes_cap: bytesCap, remaining_fraction: remaining,
    }, label);
    assert.deepEqual(throttle, store.rollingUsage(), `${label}: throttle unchanged`);
    assert.deepEqual([budget.calls_used, budget.calls_cap, budget.bytes_used, budget.bytes_cap],
      [throttle.tool_calls_last_24h, throttle.max_tool_calls_per_24h, throttle.response_bytes_last_24h, throttle.max_response_bytes_per_24h],
      `${label}: budget and throttle agree`);
  };
  await checkBudget('empty usage', 0, 0, 10000, 100000000, 1);
  await checkBudget('calls bind, rounded up', 3333, 10000000, 10000, 100000000, 0.667);
  await checkBudget('bytes bind, rounded down', 1000, 66666666, 10000, 100000000, 0.333);
  await checkBudget('calls over cap', 10001, 0, 10000, 100000000, 0);
  await checkBudget('bytes over cap', 0, 100000001, 10000, 100000000, 0);
  store.learnFromBreak(1, { '24h': { tool_calls: 10000, response_bytes: 100000000 } });
  await checkBudget('learned calls cap binds', 3500, 0, 7000, 70000000, 0.5);
  await checkBudget('learned bytes cap binds', 0, 52500000, 7000, 70000000, 0.25);
  now += 24 * 60 * 60_000;
  const rolled = await runCli(['--json']);
  assert.equal(rolled.code, 0, rolled.stderr);
  assert.deepEqual(JSON.parse(rolled.stdout).budget, {
    window: 'rolling_24h', calls_used: 0, calls_cap: 7000,
    bytes_used: 0, bytes_cap: 70000000, remaining_fraction: 1,
  }, 'usage leaves rolling window');
  console.log('PASS status budget: empty usage, calls/bytes binding, rounding, over-cap clamps, learned caps, and rolling window');
  console.log('PASS Store and CLI status preserve legacy JSON, explain old and new responses, keep cursor-independent denial clues, and omit report text/secrets');
} finally {
  if (admin) await new Promise(resolve => admin.close(resolve));
  store.db.close();
  await rm(home, { recursive: true, force: true });
}
