#!/usr/bin/env node
// A pause ends by itself on a real server: for a worker that already waits in list_pending, and after a restart.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { defaultPath } from '../src/paths.mjs';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const root = process.env.DOT_BRIDGE_TEST_TMP || path.join(os.homedir(), '.tmp');
fs.mkdirSync(root, { recursive: true });
const home = fs.mkdtempSync(path.join(root, 'pause-end-'));
const env = fixtureEnv(home, { DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1', DOT_BRIDGE_RESUME_IDLE_MS: '0', DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
delete env.DALAN_LEGACY_PROFILE;
env.DALAN_WORKERS_FILE = path.join(home, 'workers.json');
fs.writeFileSync(env.DALAN_WORKERS_FILE, JSON.stringify({ workers: { dot: { unmediated_effects: false, pending_wait: { max_wait_ms: 20_000 },
  connections: [{ issuer: 'https://issuer.test', subject: 'local-principal', client_id: 'fixture' }] } }, default_execution: 'none' }), { mode: 0o600 });
const data = defaultPath(home, '.local/share/dot-bridge'), socketPath = adminSocketPath(data);

async function start() {
  const child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', errors = '', exited = false;
  const closed = new Promise(resolve => child.once('exit', () => { exited = true; resolve(); }));
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`bridge did not start: ${errors}`)), 15_000);
    child.stderr.on('data', b => { errors += b; });
    child.stdout.on('data', b => { output += b; const m = /^MCP listening on 127\.0\.0\.1:(\d+)\r?\n/m.exec(output); if (m) { clearTimeout(timer); resolve(Number(m[1])); } });
    closed.then(() => { clearTimeout(timer); reject(Error(`bridge stopped: ${errors}`)); });
  }).catch(async error => { if (!exited) { process.kill(-child.pid, 'SIGKILL'); await closed; } throw error; });
  const config = file => fs.readFileSync([`.config/dalan/${file}`, `.config/dot-bridge/${file}`].map(f => path.join(home, f)).find(f => fs.existsSync(f)), 'utf8');
  const secret = config('env').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1], operator = { 'x-operator-key': config('operator.key').trim() };
  const request = (method, route, body) => new Promise((resolve, reject) => {
    const q = http.request({ socketPath, path: route, method, headers: { 'content-type': 'application/json', ...operator } }, r => { let b = ''; r.on('data', x => { b += x; }); r.on('end', () => resolve({ status: r.statusCode, body: b ? JSON.parse(b) : null })); });
    q.on('error', reject); q.end(body ? JSON.stringify(withConsumer(route, body)) : undefined);
  });
  const list = async args => {
    const r = await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_pending', arguments: args } }) });
    const { result } = await r.json(); assert.equal(result.isError, false, JSON.stringify(result)); return JSON.parse(result.content[0].text);
  };
  return { admin: (route, body) => request('POST', route, body), status: async () => (await request('GET', '/status')).body, list,
    stop: async () => { if (!exited) { process.kill(-child.pid, 'SIGKILL'); await closed; } fs.rmSync(socketPath, { force: true }); } };
}
const submit = async (bridge, request_id) => assert.equal((await bridge.admin('/submit', { delivery: 'none', owner_token: 'synthetic-owner-capability',
  assignment: { schema_version: 1, request_id, brief: 'Synthetic fixture', inputs: [], expected_output: 'One line', execution_scope: 'read-only' } })).status, 200);
const inSeconds = n => new Date(Date.now() + n * 1000).toISOString();
// The one waiting call is sent during the pause and must come back with the job, not before the pause ends.
async function goesOutAtTheEnd(bridge, id, until) {
  assert.equal((await bridge.status()).paused_until, until, 'status shows the end');
  const listed = await bridge.list({ free_slots: 1, wait_ms: 20_000 });
  assert.ok(Date.now() >= Date.parse(until), 'nothing goes out before the end');
  assert.deepEqual([listed.claims_accepted, listed.assignments.map(x => x.request_id).includes(id)], [true, true], JSON.stringify(listed));
  const after = await bridge.status();
  assert.deepEqual([after.paused, after.paused_until], [false, null]);
}

let bridge;
try {
  bridge = await start();
  for (const [body, code] of [[{ for: '25h' }, 'pause_too_long'], [{ for: 'soon' }, 'invalid_pause_end']]) {
    const refused = await bridge.admin('/pause', { reason: 'fixture', ...body });
    assert.deepEqual([refused.status, refused.body.code], [400, code]);
  }
  assert.equal((await bridge.status()).paused, false, 'a refused pause pauses nothing');

  const before = Date.now(), byDefault = await bridge.admin('/pause', { reason: 'fixture' });
  assert.ok(Math.abs(Date.parse(byDefault.body.until) - before - 3_600_000) < 60_000, '60 minutes without a length');

  const first = inSeconds(3);
  assert.equal((await bridge.admin('/pause', { reason: 'fixture', until: first })).body.until, first, 'pausing again sets a new end');
  await submit(bridge, 'req_pause_end_poll');
  await goesOutAtTheEnd(bridge, 'req_pause_end_poll', first);
  console.log('PASS a worker that waits during a pause gets the job when the pause ends');

  const second = inSeconds(12);
  assert.equal((await bridge.admin('/pause', { reason: 'fixture', until: second })).status, 200);
  await bridge.stop(); bridge = await start();
  assert.ok(Date.now() < Date.parse(second), 'the restart was within the pause');
  await submit(bridge, 'req_pause_end_restart');
  await goesOutAtTheEnd(bridge, 'req_pause_end_restart', second);
  console.log('PASS a pause survives a restart and still ends by itself');

  // An older version wrote only the start time.
  await bridge.stop();
  const db = new DatabaseSync(path.join(data, 'bridge.db'));
  db.prepare("UPDATE operator_state SET paused_at=?,reason='older version' WHERE id=1").run('2026-01-01T00:00:00.000Z'); db.close();
  const started = Date.now(); bridge = await start();
  let old = await bridge.status();
  for (const deadline = Date.now() + 10_000; !old.paused_until && Date.now() < deadline;) old = await bridge.status();
  assert.equal(old.paused, true);
  const left = Date.parse(old.paused_until) - started;
  assert.ok(left >= 3_600_000 && left < 3_660_000, `an old pause ends 60 minutes after the start: ${left}`);
  assert.equal((await bridge.admin('/resume', {})).status, 200);
  assert.equal((await bridge.status()).paused, false);
  console.log('PASS a pause without an end gets one, and resume still works');
} finally {
  await bridge?.stop();
  if (process.env.KEEP_TEST_FIXTURES !== '1') fs.rmSync(home, { recursive: true, force: true });
}
