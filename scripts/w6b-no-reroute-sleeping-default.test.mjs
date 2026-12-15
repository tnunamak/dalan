// v3 W6.5 P2-4, mutant RerouteSleepingDefault: a job for a selected worker that is asleep is never given to another worker.
// Runs the real server with two configured workers: alpha (selected, never polls first) and beta (connected and polling).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const fetch = fetchForPublicHost('fixture.invalid');
const repo = path.resolve(new URL('..', import.meta.url).pathname);
fs.mkdirSync(path.join(os.homedir(), '.tmp'), { recursive: true });
const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6b-reroute-'));
const config = path.join(home, '.config/dalan'), data = path.join(home, '.local/share/dalan');
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'reroute-fixture', alg: 'RS256', use: 'sig' };
const jwks = http.createServer((_q, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ keys: [jwk] })); });
await new Promise(r => jwks.listen(0, '127.0.0.1', r));
const issuer = `http://127.0.0.1:${jwks.address().port}/realm`, audience = 'https://fixture.invalid/mcp';
const token = worker => {
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: jwk.kid })).toString('base64url');
  const c = Buffer.from(JSON.stringify({ iss: issuer, aud: audience, exp: Math.floor(Date.now() / 1000) + 3600, sub: 'owner', azp: worker, scope: 'dot-bridge.read dot-bridge.work' })).toString('base64url');
  return `${h}.${c}.${sign('RSA-SHA256', Buffer.from(`${h}.${c}`), privateKey).toString('base64url')}`;
};
const env = { ...process.env };
for (const k of Object.keys(env)) if (k.startsWith('DALAN_') && k !== 'DALAN_HOST_CHECK_UNIT_SUFFIX' || k.startsWith('DOT_BRIDGE_')) delete env[k];
Object.assign(env, { HOME: home, NODE_ENV: 'test', DALAN_PORT: '0', DALAN_BIND_HOST: '127.0.0.1', DALAN_AUTH_MODE: 'oauth', DALAN_TEST_OAUTH: '1',
  DALAN_ENABLE_WORKSPACE: '0', DALAN_CATALOG_PROFILE: 'batch-claim-v1' });
let server, db, port, secret, stderr = '', exited = false;

function admin(route, body, owner, method = 'POST') {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath: path.join(data, 'admin.sock'), path: route, method,
      headers: { 'content-type': 'application/json', ...(owner ? { 'x-owner-capability': owner } : {}) } }, res => {
      let text = ''; res.on('data', x => text += x); res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }));
    });
    req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(withConsumer(route, body)));
  });
}
async function rpc(worker, name, args) {
  const response = await fetch(`http://127.0.0.1:${port}/${secret}/mcp`, { method: 'POST',
    headers: { authorization: `Bearer ${token(worker)}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method: 'tools/call', params: { name, arguments: args } }) });
  const body = await response.json();
  if (body.error) return { error: body.error.message };
  if (body.result?.isError) return { error: body.result.content[0].text };
  return JSON.parse(body.result.content[0].text);
}
const assignment = id => ({ schema_version: 1, request_id: id, brief: 'Inspect the fixture.', inputs: [], expected_output: 'Findings.',
  execution_scope: 'read-only', prepared_at: new Date(Date.now() - 1000).toISOString(), valid_until: new Date(Date.now() + 3600000).toISOString() });
// The ACP adapter's submit body for a configured default worker (bin/dot-acp-agent.mjs): a named worker, caller waiting.
const acpBody = (id, worker) => ({ assignment: assignment(id), owner_token: `owner-${id}`, worker, delivery: 'none', caller_waiting: true, max_queued: 4,
  required_capabilities: [], meta: { source: 'agent' } });
const continuing = (id, worker) => ({ ...acpBody(id, worker), continuing_worker_selection: true, subagent_id: `sg_${randomUUID().replaceAll('-', '')}` });
const rows = (sql, ...p) => db.prepare(sql).all(...p);
const assignmentsNamingBeta = id => rows('SELECT request_id FROM assignments WHERE request_id=? AND target_worker<>?', id, 'alpha').length
  + rows('SELECT 1 FROM claims WHERE worker=?', 'beta').length;
// Every way beta can try to take work: list, claim by id, batch pull (next), get.
async function betaPulls(id) {
  const listed = await rpc('beta', 'list_pending', { free_slots: 4 });
  const byId = await rpc('beta', 'claim', { request_id: id, claimant: 'beta-fixture' });
  const batch = await rpc('beta', 'claim', { next: 4, acquisition_id: `beta-${randomUUID()}`, claimant: 'beta-fixture' });
  return { listed, byId, batch };
}
const seen = (reply, id) => JSON.stringify(reply).includes(id);

test.before(async () => {
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ default_execution: 'worker', workers: {
    alpha: { connections: [{ issuer, subject: 'owner', client_id: 'alpha' }], repos: [] },
    beta: { connections: [{ issuer, subject: 'owner', client_id: 'beta' }], repos: [] } } }), { mode: 0o600 });
  fs.writeFileSync(path.join(config, 'oauth.env'), `OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=${audience}\nOAUTH_JWKS_URI=http://127.0.0.1:${jwks.address().port}/jwks\nOAUTH_ALLOWED_SUBJECTS=owner\n`, { mode: 0o600 });
  server = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  server.stderr.on('data', x => stderr += x);
  // Wait for the listening line or the exit, not a fixed time: a loaded host can take many seconds to start a bridge.
  port = await new Promise(resolve => {
    let out = ''; server.stdout.on('data', x => { out += x; const m = /MCP listening on (?:0\.0\.0\.0|127\.0\.0\.1):(\d+)/.exec(out); if (m) resolve(Number(m[1])); });
    server.once('exit', () => { exited = true; resolve(null); });
  });
  assert.ok(port, stderr);
  secret = fs.readFileSync(path.join(config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  db = new DatabaseSync(path.join(data, 'bridge.db'), { readOnly: true });
  // beta is connected and polling; alpha has never connected, so it is asleep.
  assert.deepEqual((await rpc('beta', 'list_pending', { free_slots: 4 })).assignments, []);
});
test.after(async () => {
  db?.close();
  if (server && !exited) { server.kill('SIGTERM'); await new Promise(r => server.once('exit', r)); }
  await new Promise(r => jwks.close(r)); fs.rmSync(home, { recursive: true, force: true });
});

test('RerouteSleepingDefault: a continuing offer pinned to the sleeping worker is refused with a typed remedy, never sent to the available one', async () => {
  const id = 'req_w6b_reroute_pinned';
  const r = await admin('/submit', continuing(id, 'alpha'), `owner-${id}`);
  assert.equal(r.body.code, 'no_eligible_worker', JSON.stringify(r));
  assert.equal(r.body.selected_worker, null);
  assert.match(r.body.detail, /No active worker connection is available\./);
  assert.equal(rows('SELECT 1 FROM assignments WHERE request_id=?', id).length, 0);
  const pulls = await betaPulls(id);
  for (const [how, reply] of Object.entries(pulls)) assert.equal(seen(reply, id), false, `beta ${how} saw the refused job`);
  assert.equal(assignmentsNamingBeta(id), 0);
});

test('RerouteSleepingDefault: a job named for the sleeping worker waits for it; beta cannot list, claim, batch-pull or read it', async () => {
  const id = 'req_w6b_reroute_waiting';
  const r = await admin('/submit', acpBody(id, 'alpha'), `owner-${id}`);
  assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(rows('SELECT target_worker FROM assignments WHERE request_id=?', id)[0].target_worker, 'alpha');
  for (let round = 0; round < 2; round++) {
    const pulls = await betaPulls(id);
    assert.equal(seen(pulls.listed, id), false, 'beta list_pending names the job');
    assert.deepEqual(pulls.listed.assignments, [], 'beta list_pending offers work');
    assert.match(pulls.byId.error ?? '', /assignment not found/, 'beta claim by id must be refused');
    assert.deepEqual(pulls.batch.claims, [], 'beta batch pull took the job');
    assert.match((await rpc('beta', 'get', { request_id: id })).error ?? '', /not found/, 'beta read the job');
  }
  assert.equal(rows('SELECT status FROM assignments WHERE request_id=?', id)[0].status, 'queued');
  assert.equal(assignmentsNamingBeta(id), 0, 'assignments or claims name beta');
});

test('RerouteSleepingDefault: when the selected worker connects, it gets the waiting job', async () => {
  const id = 'req_w6b_reroute_waiting';
  const listed = await rpc('alpha', 'list_pending', { free_slots: 4 });
  assert.ok(seen(listed, id), JSON.stringify(listed));
  const claim = await rpc('alpha', 'claim', { request_id: id, claimant: 'alpha-fixture' });
  assert.ok(claim.claim_id, JSON.stringify(claim));
  const row = rows('SELECT worker FROM claims WHERE request_id=?', id);
  assert.deepEqual(row.map(x => x.worker), ['alpha']);
  assert.equal(assignmentsNamingBeta(id), 0);
});
