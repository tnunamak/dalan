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
import { formatStatusSummary } from '../src/status-summary.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const home = await mkdtemp(path.join(os.tmpdir(), 'dalan-status-evidence-'));
let now = Date.parse('2026-10-07T18:41:00.000Z');
const store = new Store(path.join(home, 'bridge.db'), { now: () => now });
const socket = path.join(home, '.local/share/dot-bridge/admin.sock');
const assignment = request_id => ({ schema_version: 1, request_id, brief: 'Check status', inputs: [], expected_output: 'Facts', execution_scope: 'read-only' });
const runCli = args => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, ['bin/dalan.mjs', 'status', ...args], { cwd: repo, env: { ...process.env, HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => stdout += chunk);
  child.stderr.on('data', chunk => stderr += chunk);
  child.once('error', reject);
  child.once('close', code => resolve({ code, stdout, stderr }));
});
let admin;
let legacyStatus = false;

function checkPickupGuidance() {
  const opts = { home: '/fixture-bridge', now };
  const render = snapshot => {
    const before = structuredClone(snapshot);
    const text = formatStatusSummary(snapshot, opts);
    assert.deepEqual(snapshot, before, 'plain status does not alter the snapshot or queue');
    const next = text.split('\n').find(line => line.startsWith('Next: '));
    assert.match(next, /dalan status --request REQUEST_ID --json/);
    assert.doesNotMatch(next, /\bdalan (?:resume|cancel|abandon|submit)\b/);
    assert.doesNotMatch(text, /\bin progress\b|\bworker (?:is )?running\b/i);
    return { next, text };
  };
  const queued = [{ status: 'queued', count: 1 }];
  const ready = {
    paused: false,
    counts: queued,
    worker_pull_offers: { fixture: { ready_queued: 1, free_lanes: 1 } },
    by_worker: { fixture: {
      counts: queued,
      event_subscription: { last_callback_2xx_at: new Date(now).toISOString(), eligible_queued: 1 },
      pickup: { open: 1, lapsed: 0, eligible_not_woken: 0 },
    } },
  };
  const woke = render(ready);
  assert.match(woke.next, /ready work is queued and unclaimed.*wake alone does not prove pickup/);
  assert.match(woke.text, /1 queued/);
  assert.doesNotMatch(woke.text, /\b1 claimed\b/);

  const claimed = [{ status: 'claimed', count: 1 }];
  const lease = render({ paused: false, counts: claimed, by_worker: { fixture: {
    counts: claimed, start: { open: 1, lapsed: 0, not_observable: 0 },
  } } });
  assert.match(lease.text, /1 claimed.*first work: 1 awaiting observation/);
  assert.match(lease.next, /a claim does not show that work started/);
  const unobservable = render({ paused: false, counts: claimed, by_worker: { fixture: { counts: claimed } } });
  assert.match(unobservable.text, /1 claimed.*first-work observation unavailable/);

  assert.match(render({ paused: false, counts: queued }).next, /work is queued.*does not confirm readiness/);
  const unknown = render({ by_worker: { fixture: {} } });
  assert.match(unknown.text, /queue count unknown/);
  assert.match(unknown.next, /pickup state is unknown/);
  const held = render({ ...ready, paused: true });
  assert.match(held.text, /1 queued/);
  assert.match(held.next, /dispatch is paused; queued jobs stay queued/);
  assert.doesNotMatch(held.next, /ready work is queued/);
  console.log('PASS plain pickup guidance keeps wake, claim, observed first work, pause and unknown separate');
}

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
    assert.deepEqual(Store.prototype.ordinaryRewakeStatus.call(fixture).claim_delay_24h, { observed: 2, p50_ms: 1000 });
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
    assert.deepEqual(Store.prototype.ordinaryRewakeStatus.call(fixture).claim_delay_24h, { observed: 1002, p50_ms: 2500 });
    const ms = performance.now() - start;
    assert.ok(ms < 300, `rewake status took ${ms.toFixed(1)} ms`);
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

try {
  checkPickupGuidance();
  checkRewakeHops();
  checkAdmissionEvidence();
  await mkdir(path.dirname(socket), { recursive: true, mode: 0o700 });
  // A pre-bridge Guardian report need not have a claim row.
  store.submit(assignment('req_denied_fixture'), { mode: 'none' }, null, 'owner-denied');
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
