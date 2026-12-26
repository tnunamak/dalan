#!/usr/bin/env node
// With a long history, `dalan status` and each send held up everybody else while Dalan counted every finished job. Those counts
// are now made on a thread of their own. They must be the numbers that the Store counts itself, the thread that answers
// everybody must not run them, and a history thread that fails must cost no answer.
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { createHistoryThread } from '../src/history-thread.mjs';
import { HISTORY_READS, Store } from '../src/store.mjs';
import { fillRandomHistory, KINDS, prepareRefill, seeded, WORKERS } from './lib/random-history.mjs';
import { buildStatusCostFixture, LIVE_SHAPE } from './lib/status-cost-fixture.mjs';
import { dataDir, diskHome, prepareHome, startStatusBridge } from './lib/status-server.mjs';

const pass = message => console.log(`PASS ${message}`);
const MIN = 60000, COUNTS = Object.keys(HISTORY_READS).filter(name => name !== 'forecast');
const STATUS_READS = COUNTS.filter(name => name !== 'worker_results'); // that one is read by an alert, not by /status
const plain = value => JSON.parse(JSON.stringify(value));
const home = diskHome('dalan-history-thread-');
prepareHome(home);

let now = Date.parse('2026-12-01T00:00:00.000Z');
const file = join(home, 'random.db'), store = new Store(file, { now: () => now });
prepareRefill(store.db);
const thread = createHistoryThread({ file });
const own = name => HISTORY_READS[name](store.db, now, { staleDays: store.decisionStaleDays });

// The counts of /status, 200 made-up histories.
const ROUNDS = 200, seen = new Set();
for (let seed = 1; seed <= ROUNDS; seed++) {
  fillRandomHistory(store.db, { random: seeded(seed), now });
  for (const name of COUNTS) {
    const read = await thread.read(name, now, { staleDays: store.decisionStaleDays });
    assert.equal(read.at, now);
    assert.deepEqual(plain(read.value), plain(own(name)), `${name}, history ${seed}`);
    seen.add(JSON.stringify([name, read.value]));
  }
}
assert.ok(seen.size > ROUNDS, `the histories differ (${seen.size} different answers)`);
pass(`the status counts of the thread and of the Store agree on ${ROUNDS} made-up histories`);

// Which thread counts, and what happens when the history thread fails.
{
  store.hasLongHistory = () => true;
  store.historyThread = thread;
  await store.refreshStatusReads();
  const first = store.cachedStatusRead('use_states', () => assert.fail('the Store counted again'));
  assert.equal(first.at, now);
  now += MIN - 1;
  await store.refreshStatusReads();
  assert.equal(store.keptStatusRead('use_states').at, first.at, 'a count is kept for a minute');
  now += 15 * MIN;
  await store.refreshStatusReads();
  assert.equal(store.keptStatusRead('use_states').at, now, 'a count that ran out is made again');

  const failures = [], broken = createHistoryThread({ file: join(home, 'missing.db'), log: entry => failures.push(entry.kind) });
  now += 16 * MIN;
  store.historyThread = broken;
  await store.refreshStatusReads();
  assert.equal(store.keptStatusRead('use_states'), null);
  assert.deepEqual(plain(store.cachedStatusRead('use_states', () => own('use_states')).value), plain(own('use_states')));
  assert.equal(failures.length, STATUS_READS.length);

  // A thread that never answers is ended at the deadline, and the next read starts a new one.
  const ended = [], silent = () => ({ on() {}, ref() {}, unref() {}, postMessage() {}, terminate() { ended.push(1); } });
  const stuck = createHistoryThread({ file, createWorker: silent, deadlineMs: 20 });
  const one = stuck.read('use_states', now), same = stuck.read('use_states', now);
  assert.equal(one, same, 'callers that ask for the same count at the same time share it');
  await assert.rejects(one, /no answer after 20 ms/);
  await assert.rejects(stuck.read('use_states', now), /no answer/);
  assert.equal(ended.length, 2);
  pass('a count is kept as long as before, and the Store counts itself when the thread fails or does not answer');
}

// The figures of a forecast: the thread reads them, the Store judges the leases. Compared with the Store's own methods.
{
  const figures = ['trackRecord', 'admissionEvidence', 'queueWaitEvidence'], different = new Set();
  const busyWeek = store.busyWeek;
  store.busyWeek = () => true;
  store.historyThread = thread;
  for (let seed = 1; seed <= ROUNDS; seed++) {
    now += 3 * MIN;
    fillRandomHistory(store.db, { random: seeded(seed), now });
    const kind = KINDS[seed % KINDS.length], runs = [];
    const ownFigures = WORKERS.map(worker => figures.map(name => plain(store[name](worker, kind))));
    for (const name of figures) store[name] = () => { runs.push(name); };
    await store.refreshForecasts(() => WORKERS, kind);
    const kept = WORKERS.map(worker => figures.map(name => plain(store.forecastFigure(name, worker, kind) ?? null)));
    for (const name of figures) delete store[name];
    assert.deepEqual(runs, [], 'the Store read the history itself');
    assert.deepEqual(kept, ownFigures, `forecast of ${kind}, history ${seed}`);
    different.add(JSON.stringify(kept));
  }
  assert.equal(different.size, ROUNDS, 'the histories differ');
  pass(`the forecast figures of the thread and of the Store agree on ${ROUNDS} made-up histories`);

  // How old a kept figure can be.
  const samples = () => store.queueWaitsMs('dot', 'review').length;
  const refresh = () => store.refreshForecasts(() => ['dot'], 'review');
  const add = () => store.db.exec(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,target_worker,task_kind)
    VALUES('req_added_${now}','{}','h','t','e','queued','${new Date(now - MIN).toISOString()}','dot','review');
    INSERT INTO lifecycle_events(request_id,epoch,type,at,actor,source,worker) VALUES('req_added_${now}',1,'claimed','${new Date(now).toISOString()}','x','live','dot')`);
  now += 3 * MIN; await refresh();
  const before = samples();
  add(); now += MIN; await refresh();
  assert.equal(samples(), before, 'up to a minute old, a figure is not read again');
  now += 1; await refresh();
  assert.equal(samples(), before + 1, 'after a minute the next send reads it again');
  add(); store.historyThread = createHistoryThread({ file: join(home, 'missing.db') });
  now += 2 * MIN; await refresh();
  assert.equal(samples(), before + 1);
  now += 1; await refresh();
  assert.equal(samples(), before + 2, 'a figure older than two minutes is never used, also when the thread fails');
  store.busyWeek = busyWeek;
  add();
  assert.equal(samples(), before + 3, 'in a week with few results each forecast is read afresh');
  pass('in a busy week a forecast figure is at most two minutes old, and in a quiet one it is exact');
}

// A real bridge: what the thread that answers everybody runs for /status and for a send.
// The made-up jobs are spread over 30 days, and only a week with more than 500 results is read on the thread: 2400 give 560.
const JOBS = 2400, HISTORY_CACHE_KEYS = new Set(STATUS_READS);
buildStatusCostFixture(join(dataDir(home), 'bridge.db'), { shape: { ...LIVE_SHAPE, finished: JOBS, cancelled: 0, queued: 0, claimed: 0, wakes: 0, payloadBytes: 200, resultBytes: 100 } });
{ // One connected worker, so that a send which names the other one has somebody to compare it with.
  const live = new Store(join(dataDir(home), 'bridge.db')), id = 'sub_connected', at = days => new Date(Date.now() + days * 24 * 60 * MIN).toISOString();
  live.db.prepare(`INSERT INTO subscriptions(id,principal,url,args,secret,expires_at,verified_at,state,last_event_2xx_at,auth_failures,rotation_blocked,worker,connection)
    VALUES(?,'fixture-dot','http://127.0.0.1:9/mcp','{}',?,?,?,'active',?,0,0,'dot',?)`).run(id, live.sealSubscription(id, 'secret', 'fixture-secret'), at(6), at(-1), at(0),
    live.sealSubscription(id, 'connection', JSON.stringify({ issuer: 'https://fixture.invalid', subject: 'fixture-' + WORKERS[0], client_id: 'fixture' })));
  live.db.close();
}
const bridge = await startStatusBridge(home, { extraEnv: { STATUS_SPY_HISTORY_THREAD: '1' } });
const call = (path, body) => new Promise((resolve, reject) => {
  const request = http.request({ socketPath: bridge.socket, path, method: body ? 'POST' : 'GET', headers: body ? { 'content-type': 'application/json' } : {} }, response => {
    let text = ''; response.on('data', part => { text += part; }).on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
  });
  request.on('error', reject).end(body && JSON.stringify(body));
});
let log, status, preview, silent;
try {
  status = await call('/status');
  const job = (path, worker = 'dot') => call(path, { assignment: { schema_version: 1, request_id: 'req_history_thread_send', brief: 'say one word', inputs: [], expected_output: 'one word', execution_scope: 'read-only' },
    owner_token: 'fixture-owner-token-for-one-send', worker, delivery: 'none', consumer: 'owner-digest', meta: { source: 'agent' } });
  // A worker that shows no sign of life: the send looks for a better one, so it asks for the forecast of the others too.
  // It goes first, before another send has read those figures.
  silent = await job('/submit-preview', 'muse');
  preview = await job('/submit-preview');
} finally { log = await bridge.stop(); }
assert.equal(status.status, 200);
assert.ok(status.body.use_states.finished > JOBS - 10, 'the oldest results may just have left the window of 30 days');
assert.ok(status.body.use_states.computed_at);
const ran = log.filter(row => row.path === '/status');
assert.ok(ran.length > 50, `the spy saw the status request (${ran.length} statements)`);
assert.deepEqual([...new Set(ran.map(row => row.cache).filter(key => HISTORY_CACHE_KEYS.has(key)))], [], 'the thread that answers everybody made a count over the history');
pass('a status request leaves the counts over the history to the history thread');
const HISTORY_SQL = /delegated_results dr|WITH selected AS MATERIALIZED|expired_requeued'\) requeued/;
const sending = log.filter(row => row.path === '/submit-preview');
assert.equal(preview.status, 200, JSON.stringify(preview.body).slice(0, 600));
assert.equal(silent.body.pickup_warning?.code, 'worker_not_listening', JSON.stringify(silent.body).slice(0, 600));
assert.ok(preview.body.admission?.track_record.n > 0, JSON.stringify(preview.body).slice(0, 600));
assert.ok(sending.length > 20, `the spy saw the send (${sending.length} statements)`);
assert.deepEqual(sending.filter(row => HISTORY_SQL.test(row.sql)).map(row => row.sql.slice(0, 80)), [], 'the thread that answers everybody read the history for a forecast');
pass('a send leaves the history behind its forecast to the history thread');
