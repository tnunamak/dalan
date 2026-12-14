// W4 owner and operator routes on the real server (rows W4-27, W4-46): a frozen test clock (scripts/conformance/clock-preload.mjs)
// drives the bridge's settlement clock, and every call goes through the admin socket exactly as `dalan` sends it.
//   GET /get        an authorized read of an exactly-due job ends it through the normal transition, grants nothing,
//                   and a foreign caller learns nothing (same answer as for an ID that does not exist).
//   POST /settlement the operator's acknowledge, attest-clock and reconcile-version actions; owner callers are refused.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { defaultPath } from '../src/paths.mjs';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { portFromListeningBanner } from '../src/test-support/port.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo = resolve(new URL('..', import.meta.url).pathname);
const HOUR = 3_600_000;
const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function startBridge(label) {
  const home = mkdtempSync(join(tmpdir(), `dalan-w4-http-${label}-`));
  const config = join(home, '.config/dot-bridge'), clockFile = join(home, 'clock'), ackFile = join(home, 'tick-ack');
  mkdirSync(config, { recursive: true });
  // One hour is the shortest settlement horizon limits.json accepts.
  writeFileSync(join(config, 'limits.json'), JSON.stringify({ settlement_horizon_ms: HOUR }), { mode: 0o600 });
  writeFileSync(clockFile, '0'); writeFileSync(ackFile, '0');
  const baseMs = Date.now();
  const env = { ...process.env, HOME: home, DALAN_LEGACY_PROFILE: '1', DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1',
    DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_T3_DRY_RUN: '1', DOT_BRIDGE_ENABLE_WORKSPACE: '0', NODE_ENV: 'test',
    CONFORMANCE_CLOCK_FILE: clockFile, CONFORMANCE_TICK_ACK_FILE: ackFile, CONFORMANCE_BASE_MS: String(baseMs) };
  for (const k of Object.keys(env)) if (k.startsWith('DALAN_') && k !== 'DALAN_LEGACY_PROFILE') delete env[k];
  const child = spawn(process.execPath, ['--import', './scripts/conformance/clock-preload.mjs', 'src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', b => out += b); child.stderr.on('data', b => out += b);
  const end = Date.now() + 15_000;
  while (!portFromListeningBanner(out) || !/admin socket /.test(out)) {
    if (child.exitCode !== null) throw new Error('server exited: ' + out);
    if (Date.now() > end) throw new Error('server not ready: ' + out);
    await sleep(25);
  }
  const socketPath = adminSocketPath(defaultPath(home, '.local/share/dot-bridge'));
  const operatorKey = readFileSync(join(config, 'operator.key'), 'utf8').trim();
  const dbFile = defaultPath(home, '.local/share/dot-bridge/bridge.db');
  function admin(route, payload, headers = {}, method = payload ? 'POST' : 'GET') {
    return new Promise((done, reject) => {
      const body = payload ? JSON.stringify(withConsumer(route, payload)) : '';
      const req = http.request({ socketPath, path: route, method,
        headers: { ...headers, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, res => {
        let text = ''; res.on('data', b => text += b);
        res.on('end', () => { try { done({ status: res.statusCode, body: JSON.parse(text) }); } catch (e) { reject(new Error(`${res.statusCode} ${text}`)); } });
      });
      req.setTimeout(10_000, () => req.destroy(new Error('admin timeout'))); req.on('error', reject); req.end(body);
    });
  }
  let now = 0;
  const bridge = {
    home, env, admin, operatorKey,
    get now() { return now; },
    advance(ms) { now += ms; writeFileSync(clockFile, String(now)); },
    // Runs the server's captured maintain/drain intervals once and waits for the acknowledgement.
    async tick() {
      const before = Number(readFileSync(ackFile, 'utf8'));
      child.kill('SIGUSR2');
      const stop = Date.now() + 5_000;
      while (Number(readFileSync(ackFile, 'utf8')) !== before + 1) { if (Date.now() > stop) throw new Error('tick not acknowledged'); await sleep(10); }
    },
    // Read-only view of the bridge database (a second connection; the server keeps writing).
    write(sql, ...args) { const db = new DatabaseSync(dbFile); try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(sql).run(...args); } finally { db.close(); } },
    read(sql, ...args) { const db = new DatabaseSync(dbFile, { readOnly: true }); try { return db.prepare(sql).all(...args); } finally { db.close(); } },
    async submit(extra = {}) {
      const id = `req_${randomUUID()}`, owner = randomBytes(32).toString('hex');
      const assignment = { schema_version: 1, request_id: id, brief: 'w4 http route fixture', inputs: [], expected_output: 'one report', execution_scope: 'read-only', ...extra };
      const r = await admin('/submit', { delivery: 'none', owner_token: owner, assignment });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return { id, owner };
    },
    async stop() {
      if (child.exitCode === null) { child.kill('SIGTERM'); await new Promise(r => child.once('exit', r)); }
      rmSync(home, { recursive: true, force: true });
    },
  };
  return bridge;
}

const envelope = (b, id) => b.read("SELECT state,outcome,due_ms FROM settlement_envelopes WHERE kind='job' AND request_id=?", id)[0];

test('W4-27 GET /get lazily ends an exactly-due job for its owner and tells a foreign caller nothing', async () => {
  const b = await startBridge('get');
  try {
    const due = await b.submit(), other = await b.submit();
    const e = envelope(b, due.id);
    assert.equal(e.state, 'open');
    // Before the deadline an owner read changes nothing.
    const early = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': due.owner });
    assert.equal(early.status, 200, JSON.stringify(early.body));
    assert.equal(early.body.settlement_read, undefined);
    assert.equal(envelope(b, due.id).state, 'open');

    // Past the deadline (and the clock's uncertainty) with no drain run: the job is exactly due and still open.
    b.advance(HOUR + 10 * 60_000);
    assert.equal(envelope(b, due.id).state, 'open', 'no drain ran, so only a read can end it');

    // A foreign caller gets the same refusal as for an ID that does not exist, and the read ends nothing.
    const foreign = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': randomBytes(32).toString('hex') });
    const absent = await b.admin(`/get?id=req_${randomUUID()}&peek=1`, null, { 'x-owner-capability': randomBytes(32).toString('hex') });
    assert.equal(foreign.status, absent.status);
    assert.deepEqual(Object.keys(foreign.body).sort(), Object.keys(absent.body).sort());
    assert.equal(foreign.body.error, absent.body.error);
    assert.equal(envelope(b, due.id).state, 'open', 'a foreign read is no presence signal and settles nothing');
    // Another owner's capability for a real job is foreign too.
    const crossed = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': other.owner });
    assert.equal(crossed.status, absent.status);
    assert.equal(crossed.body.error, absent.body.error);
    assert.equal(envelope(b, due.id).state, 'open');

    // The owner's read ends the job through the normal deadline transition.
    const read = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': due.owner });
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.settlement_read?.settlement, 'settled');
    assert.equal(read.body.settlement_read?.outcome, 'capacity_timeout');
    const after = envelope(b, due.id);
    assert.deepEqual([after.state, after.outcome, after.due_ms], ['settled', 'capacity_timeout', e.due_ms], 'the original deadline is kept');
    assert.equal(b.read('SELECT status FROM assignments WHERE request_id=?', due.id)[0].status, 'cancelled');
    // The read granted nothing: no claim exists, and a worker cannot claim the ended job.
    assert.deepEqual(b.read('SELECT claim_id FROM claims WHERE request_id=?', due.id), []);
    // A second read reports the settled state without ending anything again.
    const again = await b.admin(`/get?id=${due.id}&peek=1`, null, { 'x-owner-capability': due.owner });
    assert.equal(again.status, 200);
    assert.equal(again.body.settlement_read, undefined);
    assert.equal(again.body.status, 'cancelled');
  } finally { await b.stop(); }
});

test('W4 POST /settlement takes the operator key and refuses owners and unknown actions', async () => {
  const b = await startBridge('settlement');
  try {
    const job = await b.submit();
    const noKey = await b.admin('/settlement', { action: 'attest-clock' });
    assert.equal(noKey.status, 400);
    assert.match(noKey.body.error, /invalid operator key/);
    const asOwner = await b.admin('/settlement', { action: 'attest-clock' }, { 'x-owner-capability': job.owner });
    assert.match(asOwner.body.error, /invalid operator key/);
    const op = { 'x-operator-key': b.operatorKey };
    const bad = await b.admin('/settlement', { action: 'extend' }, op);
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /settlement action must be ack, attest-clock or reconcile-version/);
    // A verified clock needs no attestation; the call is still answered.
    await b.tick();
    const attest = await b.admin('/settlement', { action: 'attest-clock' }, op);
    assert.equal(attest.status, 200, JSON.stringify(attest.body));
    const reconcile = await b.admin('/settlement', { action: 'reconcile-version' }, op);
    assert.equal(reconcile.status, 200, JSON.stringify(reconcile.body));
    // Acknowledge needs a real incident: an unknown one is refused, a real one is acknowledged once.
    const unknown = await b.admin('/settlement', { action: 'ack', incident_id: `inc_${randomUUID()}` }, op);
    assert.equal(unknown.status, 400);
    // A fault incident written as the drain would write it (the frozen test clock cannot open a clock incident).
    const incident = `inc_${randomUUID()}`;
    b.write("INSERT INTO settlement_incidents(incident_id,kind,detail,opened_at) VALUES(?,'fault','fixture',?)", incident, new Date().toISOString());
    const incidents = b.read('SELECT incident_id FROM settlement_incidents');
    assert.equal(incidents.length, 1);
    const ack = await b.admin('/settlement', { action: 'ack', incident_id: incidents[0].incident_id }, op);
    assert.equal(ack.status, 200, JSON.stringify(ack.body));
    assert.ok(b.read('SELECT acked_at FROM settlement_incidents WHERE incident_id=?', incident)[0].acked_at, 'the incident is acknowledged');
    assert.equal(envelope(b, job.id).state, 'open', 'operator actions never end or extend a job');
  } finally { await b.stop(); }
});
