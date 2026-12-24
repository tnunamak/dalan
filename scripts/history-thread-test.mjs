#!/usr/bin/env node
// With a long history, `dalan status` and each send held up everybody else while Dalan counted every finished job. Those counts
// are now made on a thread of their own. They must be the numbers that the Store counts itself, the thread that answers
// everybody must not run them, and a history thread that fails must cost no answer.
import assert from 'node:assert/strict';
import http from 'node:http';
import { join } from 'node:path';
import { createHistoryThread } from '../src/history-thread.mjs';
import { HISTORY_READS, Store } from '../src/store.mjs';
import { fillRandomHistory, prepareRefill, seeded } from './lib/random-history.mjs';
import { buildStatusCostFixture, LIVE_SHAPE } from './lib/status-cost-fixture.mjs';
import { dataDir, diskHome, prepareHome, startStatusBridge } from './lib/status-server.mjs';

const pass = message => console.log(`PASS ${message}`);
const MIN = 60000, STATUS_READS = Object.keys(HISTORY_READS).filter(name => name !== 'forecast');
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
  for (const name of STATUS_READS) {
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

// A real bridge: what the thread that answers everybody runs for /status.
const JOBS = 600, HISTORY_CACHE_KEYS = new Set(STATUS_READS);
buildStatusCostFixture(join(dataDir(home), 'bridge.db'), { shape: { ...LIVE_SHAPE, finished: JOBS, cancelled: 0, queued: 0, claimed: 0, wakes: 0, payloadBytes: 200, resultBytes: 100 } });
const bridge = await startStatusBridge(home, { extraEnv: { STATUS_SPY_HISTORY_THREAD: '1' } });
const call = (path, body) => new Promise((resolve, reject) => {
  const request = http.request({ socketPath: bridge.socket, path, method: body ? 'POST' : 'GET', headers: body ? { 'content-type': 'application/json' } : {} }, response => {
    let text = ''; response.on('data', part => { text += part; }).on('end', () => resolve({ status: response.statusCode, body: JSON.parse(text) }));
  });
  request.on('error', reject).end(body && JSON.stringify(body));
});
let log, status;
try {
  status = await call('/status');
} finally { log = await bridge.stop(); }
assert.equal(status.status, 200);
assert.ok(status.body.use_states.finished > JOBS - 10, 'the oldest results may just have left the window of 30 days');
assert.ok(status.body.use_states.computed_at);
const ran = log.filter(row => row.path === '/status');
assert.ok(ran.length > 50, `the spy saw the status request (${ran.length} statements)`);
assert.deepEqual([...new Set(ran.map(row => row.cache).filter(key => HISTORY_CACHE_KEYS.has(key)))], [], 'the thread that answers everybody made a count over the history');
pass('a status request leaves the counts over the history to the history thread');
