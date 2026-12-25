import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DEFAULT_PAUSE_MS, MAX_PAUSE_MS, pauseLength } from './operator-pause.mjs';
import { Store, SUPPORTED_SCHEMA_VERSION } from './store.mjs';
import { formatStatusSummary, statusVerdict } from './status-summary.mjs';

const MIN = 60_000, HOUR = 60 * MIN, START = Date.parse('2026-12-24T12:00:00.000Z');
const iso = ms => new Date(ms).toISOString();
const job = id => ({ schema_version: 1, request_id: id, brief: 'Synthetic fixture', inputs: [], expected_output: 'One line', execution_scope: 'read-only' });

// Two clocks that a test moves apart: `wall` follows the computer's time of day, `elapsed` only counts on.
function clocks(t) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-pause-')), 'bridge.db');
  t.after(() => fs.rmSync(path.dirname(file), { recursive: true, force: true }));
  const c = { wall: START, elapsed: 0, pass(ms) { c.wall += ms; c.elapsed += ms; } };
  let store;
  c.open = () => { store?.db.close(); store = new Store(file, { now: () => c.wall, wallNow: () => c.wall }); store.monotonicNow = () => c.elapsed; return store; };
  t.after(() => store?.db.close());
  c.stored = () => store.db.prepare('SELECT paused_at FROM operator_state WHERE id=1').get().paused_at;
  return c;
}

test('a pause without a length ends after 60 minutes, and jobs go out without a command', t => {
  const c = clocks(t), store = c.open();
  store.submit(job('req_waits'), { mode: 'none' }, null, 'owner');
  assert.deepEqual(store.setPause('fixture'), { paused: true, reason: 'fixture', until: iso(START + DEFAULT_PAUSE_MS) });
  c.pass(DEFAULT_PAUSE_MS - 1);
  assert.throws(() => store.claim('req_waits', 'worker'), /^Error: bridge paused/);
  assert.equal(store.status().paused_until, iso(START + DEFAULT_PAUSE_MS));
  c.pass(1);
  // No maintenance has run yet: the end alone opens the queue, and nothing reports a pause.
  const status = store.status();
  assert.deepEqual([status.paused, status.pause_reason, status.paused_until], [false, null, null]);
  assert.ok(store.claim('req_waits', 'worker').claim_id);
  assert.equal(store.settlePause().state, 'ended');
  assert.equal(c.stored(), null);
  assert.equal(store.settlePause(), null);
});

test('a pause ends at the time that was asked for, also when the clock moves on before it is stored', t => {
  const c = clocks(t), store = c.open(), asked = iso(START + 30 * MIN), now = START;
  const length = pauseLength({ until: asked }, now);
  c.pass(1);
  assert.equal(store.setPause('fixture', length, now).until, asked);
  assert.equal(store.pause().until, Date.parse(asked));
});

test('pausing again sets a new end, and resume ends the pause at once', t => {
  const c = clocks(t), store = c.open();
  store.setPause('first', 10 * MIN);
  c.pass(5 * MIN);
  assert.equal(store.setPause('second', 30 * MIN).until, iso(START + 35 * MIN));
  c.pass(20 * MIN);
  assert.equal(store.pause().reason, 'second');
  assert.deepEqual(store.setPause(null), { paused: false, reason: null, until: null });
  assert.equal(store.paused(), false);
});

test('a pause survives a restart and still ends at its time', t => {
  const c = clocks(t);
  c.open().setPause('fixture', 30 * MIN);
  c.pass(10 * MIN);
  const store = c.open();
  assert.equal(store.pause().until, START + 30 * MIN);
  c.pass(20 * MIN);
  assert.equal(store.paused(), false);
  c.open().setPause('fixture', 30 * MIN);
  c.wall += 5 * HOUR; c.elapsed = 0; // the computer was off
  assert.equal(c.open().paused(), false);
});

test('a pause that an older version set gets 60 minutes from when this version first sees it', t => {
  const c = clocks(t);
  c.open().db.prepare("UPDATE operator_state SET paused_at=?,reason='old' WHERE id=1").run(iso(START - 5 * HOUR));
  const store = c.open();
  assert.equal(store.paused(), true);
  assert.equal(store.status().paused_until, null);
  assert.deepEqual(store.settlePause(), { state: 'given_an_end', reason: 'old', until: iso(START + HOUR) });
  c.pass(HOUR - 1); assert.equal(store.settlePause(), null); assert.equal(store.paused(), true);
  c.pass(1); assert.equal(store.paused(), false);
});

test('an older version still sees the pause: the column is set, and the database version is the same', t => {
  const c = clocks(t), store = c.open();
  store.setPause('fixture', 30 * MIN);
  assert.equal(c.stored(), `${iso(START)}/${iso(START + 30 * MIN)}`);
  assert.equal(store.db.prepare('PRAGMA user_version').get().user_version, SUPPORTED_SCHEMA_VERSION);
  assert.equal(SUPPORTED_SCHEMA_VERSION, 92);
});

test('a computer that sleeps, or a clock that is put back, does not make a pause longer', t => {
  const c = clocks(t), store = c.open();
  store.setPause('sleep', 2 * HOUR);
  c.pass(MIN); assert.equal(store.paused(), true);
  c.wall += 8 * HOUR; // the elapsed clock stands still during a sleep
  assert.equal(store.paused(), false);
  store.settlePause();

  const from = c.wall;
  store.setPause('put back', HOUR);
  c.pass(20 * MIN); assert.equal(store.paused(), true);
  c.wall -= 24 * HOUR;
  assert.equal(store.settlePause().state, 'clock_put_back');
  assert.equal(store.pause().until, from - 24 * HOUR + HOUR, 'the 40 minutes that were left');
  const again = c.open();
  c.pass(40 * MIN - 1); assert.equal(again.paused(), true);
  c.pass(1); assert.equal(again.paused(), false);
});

test('a clock put back while Dalan was stopped costs at most the length of the pause again', t => {
  const c = clocks(t);
  c.open().setPause('fixture', HOUR);
  c.wall -= 24 * HOUR; c.elapsed = 0;
  const store = c.open();
  assert.equal(store.settlePause().state, 'clock_put_back');
  c.pass(HOUR); assert.equal(store.paused(), false);
});

test('the time of a pause is not time that the worker passed a job over', t => {
  const c = clocks(t), store = c.open();
  store.submit(job('req_waits'), { mode: 'none' }, null, 'owner');
  const list = () => store.recordListed(store.listPending('dot'), 1, 'dot');
  list(); store.setPause('fixture', 6 * HOUR); c.pass(6 * HOUR); list();
  assert.equal(store.db.prepare("SELECT skipped_at FROM assignments WHERE request_id='req_waits'").get().skipped_at, null);
  assert.equal(c.stored(), null);
});

test('the asked length: minutes, hours or a time, at most 24 hours', () => {
  assert.equal(pauseLength({}, START), DEFAULT_PAUSE_MS);
  assert.equal(pauseLength({ for: '30m' }, START), 30 * MIN);
  assert.equal(pauseLength({ for: '24h' }, START), MAX_PAUSE_MS);
  assert.equal(pauseLength({ until: '2026-12-24T06:30:00-06:00' }, START), 30 * MIN);
  for (const asked of [{ for: '25h' }, { for: '1441m' }, { until: '2026-12-25T12:00:01Z' }])
    assert.throws(() => pauseLength(asked, START), { code: 'pause_too_long', message: /at most 24 hours/ });
  for (const asked of [{ for: '0m' }, { for: '-5m' }, { for: '30' }, { for: '1.5h' }, { for: 30 }, { until: '18:30' }, { until: '2026-12-24T12:00:00Z' }, { until: '2026-12-24T18:30:00' }, { for: '5m', until: '2026-12-24T13:00:00Z' }])
    assert.throws(() => pauseLength(asked, START), { code: 'invalid_pause_end' }, JSON.stringify(asked));
});

test('status and health say when the pause ends', () => {
  const status = { paused: true, pause_reason: 'fixture', paused_until: iso(START + HOUR), by_worker: {}, counts: [] };
  assert.match(formatStatusSummary(status, { home: '/h' }), /paused until 2026-12-24 13:00 UTC/);
  assert.match(statusVerdict(status).summary, /paused until 2026-12-24 13:00 UTC/);
  assert.match(statusVerdict({ ...status, paused_until: undefined }).summary, /the bridge is paused, so/);
});
