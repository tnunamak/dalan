#!/usr/bin/env node
// v3 W6 rows W6a-08 and W6a-21.
//
// Rule 1 (v3, Default and worker modes): "A setup sentence, mode flag or successful pairing never grants repository, host
// checks, spend, publication or recipient access." A real bridge process pairs a worker through the real OAuth path
// (`connect start`, dynamic client registration, PKCE, `connect approve`, token). Afterwards the worker has no repository, no
// tool beyond the built-in claim-bound verbs, no publication grant, no subscription, no destination approval, and a host-check
// request to it is refused. `worker add` brings the same empty grants.
//
// Rule 2 (v3, Amendment 4): stock harness routes are "confirmation-required or explicit manual, not silently advertised as W7
// native direct intent". No requester profile, convenience, route record or status line claims W7, direct intent or a
// direct-act capability.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { reservedPort } from '../src/test-support/port.mjs';
import { CALLBACK, Vendor } from './live-trial/fake-vendor.mjs';
import { loadEffectiveOwnerWorkers } from '../src/workers.mjs';
import { REQUESTER_CLIENTS } from '../src/requester-client-profile.mjs';
import { callerRoutes, callerRouteLines } from '../src/caller-route-status.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// A bridge process in built-in authorization mode with its own home. Host checks are switched ON, so a refused host check
// below is refused for lack of a grant, not because the feature is off.
class Bridge {
  constructor(root, workers) {
    this.home = path.join(root, 'home');
    this.config = path.join(this.home, '.config/dot-bridge');
    this.data = path.join(this.home, '.local/share/dot-bridge');
    this.workers = workers;
  }
  get env() {
    const env = { ...process.env, HOME: this.home, DOT_BRIDGE_PORT: String(this.port), DOT_BRIDGE_AUTH_MODE: 'builtin', DOT_BRIDGE_TEST_OAUTH: '1',
      NODE_ENV: 'test', DALAN_HOST_CHECKS: '1', DALAN_T3CODE_BIN: path.join(this.home, 'no-t3') };
    for (const key of Object.keys(env)) if (key.startsWith('DALAN_HOST_CHECK_UNIT')) delete env[key];
    return env;
  }
  cli(args, input) {
    const r = spawnSync(process.execPath, ['bin/dot-worker.mjs', ...args], { cwd: repo, env: this.env, input, encoding: 'utf8' });
    return { code: r.status, stdout: r.stdout, stderr: r.stderr, json: () => JSON.parse(r.stdout) };
  }
  async start() {
    this.port = await reservedPort();
    this.pub = `http://127.0.0.1:${this.port}`;
    fs.mkdirSync(this.config, { recursive: true });
    fs.writeFileSync(path.join(this.config, 'workers.json'), JSON.stringify({ workers: this.workers }), { mode: 0o600 });
    const init = this.cli(['as-init', '--public-url', this.pub]);
    assert.equal(init.code, 0, init.stderr + init.stdout);
    this.child = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env: this.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let ready = false; this.stderr = '';
    this.child.stdout.on('data', b => { if (/MCP listening on/.test(String(b))) ready = true; });
    this.child.stderr.on('data', b => { this.stderr += b; });
    for (let i = 0; i < 400 && !ready && this.child.exitCode === null; i++) await sleep(50);
    assert.ok(ready, `bridge did not start: ${this.stderr}`);
    const secret = fs.readFileSync(path.join(this.config, 'env'), 'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
    this.resource = `${this.pub}/${secret}/mcp`;
    assert.equal(this.cli(['connect', 'allow-callback', CALLBACK]).code, 0);
  }
  async stop() {
    if (this.child && this.child.exitCode === null && this.child.signalCode === null) {
      this.child.kill('SIGTERM');
      await new Promise(resolve => this.child.once('exit', resolve));
    }
  }
  sql(query, ...args) {
    const db = new DatabaseSync(path.join(this.data, 'bridge.db'), { readOnly: true });
    try { db.exec('PRAGMA busy_timeout=5000'); return db.prepare(query).all(...args); } finally { db.close(); }
  }
  // The one place a test asks for a paired worker. If the pairing approval step changes, adapt only this method.
  start_window(worker, extra = []) {
    this.cli(['connect', 'stop', '--json']);
    const r = this.cli(['connect', 'start', '--worker', worker, ...extra, '--json']);
    assert.equal(r.code, 0, r.stderr + r.stdout);
    return r.json();
  }
  approve(code, worker, replace = true) {
    const pending = this.cli(['connect', 'pending', '--json']);
    assert.equal(pending.code, 0, pending.stderr);
    const pairing = pending.json().pending.find(item => item.code === code);
    return this.cli(['connect', 'approve', code, '--worker', worker, ...(pairing?.native ? ['--confirm-redirect', pairing.redirect_uri] : []), ...(replace ? ['--replace'] : []), '--json']);
  }
  async pair(worker, { startArgs = [] } = {}) {
    const vendor = new Vendor(this);
    this.start_window(worker, startArgs);
    assert.equal((await vendor.register()).status, 201);
    const flow = await vendor.begin();
    assert.ok(flow.code, `no pairing code: ${flow.res.status}`);
    const approved = this.approve(flow.code, worker);
    assert.equal(approved.code, 0, approved.stderr + approved.stdout);
    const callback = await vendor.finish(flow);
    assert.ok(callback.code, JSON.stringify(callback).slice(0, 300));
    const tokens = await vendor.exchange(callback.code, flow.pkce.verifier);
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    return { vendor, approval: approved.json(), access: tokens.body.access_token };
  }
  async tool(bearer, name, args = {}) {
    const res = await fetch(this.resource, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) });
    const body = await res.json();
    return { status: res.status, error: body.result?.isError === true, text: body.result?.content?.[0]?.text ?? '' };
  }
}

// Everything a pairing or `worker add` must not create for a worker. One snapshot, compared before and after.
function grantsOf(bridge, worker) {
  const policy = loadEffectiveOwnerWorkers(path.join(bridge.config, 'workers.json')).repoPolicy(worker);
  return {
    repos: policy?.repos ?? null,
    tool_grants: bridge.sql('SELECT tool FROM tool_grants WHERE worker=? ORDER BY tool', worker).map(r => r.tool),
    relationships: bridge.sql('SELECT counterpart_ref,publish_grant,ended_at FROM relationships WHERE counterpart_ref=?', worker),
    subscriptions: bridge.sql('SELECT COUNT(*) AS n FROM subscriptions')[0].n,
    destination_approvals: bridge.sql('SELECT COUNT(*) AS n FROM destination_approvals')[0].n,
  };
}
// Verbs every configured worker owns at start, each bound to a claim the worker must already hold (see setting-not-grant-test).
const BUILT_IN = ['ask_question', 'checkpoint', 'consume_answer', 'finish_provider_refusal'];

test('a successful pairing and `worker add` grant a worker no repository, tool, publication, subscription or destination', async t => {
  const root = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'w6a-grants-'));
  const bridge = new Bridge(root, { lark: {} });
  t.after(async () => { await bridge.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  await bridge.start();

  const before = grantsOf(bridge, 'lark');
  assert.deepEqual(before.repos, []);
  assert.deepEqual(before.tool_grants, BUILT_IN, 'a configured worker owns only the built-in claim-bound verbs');
  const { access, approval } = await bridge.pair('lark');
  assert.ok(approval.connection_id, 'the pairing committed a connection');

  const after = grantsOf(bridge, 'lark');
  assert.deepEqual(after.repos, [], 'pairing grants no repository');
  assert.deepEqual(after.tool_grants, BUILT_IN, 'pairing grants no tool beyond the built-in claim-bound verbs');
  assert.deepEqual(after.tool_grants, before.tool_grants, 'pairing changed no tool grant');
  assert.equal(after.relationships.length, 1, 'pairing enrolled one relationship');
  assert.equal(after.relationships[0].publish_grant, null, 'pairing grants no publication');
  assert.equal(after.relationships[0].ended_at, null);
  assert.equal(after.subscriptions, 0, 'pairing creates no wake subscription');
  assert.equal(after.destination_approvals, 0, 'pairing approves no recipient');

  // A host-check request for a repository, aimed at the paired worker, is refused at submit; nothing is queued.
  const job = { schema_version: 1, request_id: 'req_w6a_host_check', brief: 'run the checks', inputs: [{ github_repo: 'acme/project', base_sha: 'a'.repeat(40) }],
    expected_output: 'report', execution_scope: 'implementation', checks: ['default'] };
  const submit = bridge.cli(['submit', '--stdin', '--json', '--worker', 'lark', '--execution', 'host'], JSON.stringify(job));
  assert.notEqual(submit.code, 0, submit.stdout);
  console.log('REFUSAL (host check to a paired worker):', (submit.stderr + submit.stdout).replace(/\s+/g, ' ').slice(0, 300));
  assert.equal(bridge.sql('SELECT COUNT(*) AS n FROM assignments')[0].n, 0, 'the refused host-check request was not queued');
  assert.ok(access);

  // `worker add` brings the same empty grants, and says so.
  const added = bridge.cli(['worker', 'add', 'newbie']);
  assert.equal(added.code, 0, added.stderr + added.stdout);
  assert.match(added.stdout, /no repositories granted/);
  const fresh = grantsOf(bridge, 'newbie');
  assert.deepEqual(fresh.repos, []);
  assert.deepEqual(fresh.tool_grants, []);
  assert.equal(fresh.relationships.length, 1);
  assert.equal(fresh.relationships[0].publish_grant, null);
  assert.equal(fresh.subscriptions, 0);
  assert.equal(fresh.destination_approvals, 0);
});

// Rule 2. The surfaces that name a stock harness route or print a route label.
const ROUTE_SURFACES = ['src/requester-client-profile.mjs', 'src/requester-client-setup.mjs', 'src/client-conveniences.json', 'src/client-convenience.mjs',
  'src/caller-route-status.mjs', 'src/route-custody.mjs', 'src/route-publication.mjs', 'src/route-setting.mjs', 'src/route-setup.mjs',
  'src/status-summary.mjs', 'src/status-evidence.mjs', 'src/doctor-layers.mjs',
  ...fs.readdirSync(path.join(repo, 'qualification/routes')).map(file => `qualification/routes/${file}`)];
const DIRECT_CLAIM = /\bW7\b|direct[\s_-]*intent|one[\s_-]*sentence|native[\s_-]*direct|direct[\s_-]*act/i;

test('no stock harness route profile, label or status line claims W7 or native direct intent', () => {
  for (const file of ROUTE_SURFACES) {
    const text = fs.readFileSync(path.join(repo, file), 'utf8');
    assert.doesNotMatch(text, DIRECT_CLAIM, `${file} claims direct intent or W7`);
  }
  // Data, not prose: no capability flag in a requester profile, a convenience or a route record names a direct act, and none is true.
  const walk = (value, where) => {
    if (Array.isArray(value)) return value.forEach((item, i) => walk(item, `${where}[${i}]`));
    if (typeof value === 'function' || value === null || typeof value !== 'object') return;
    for (const [key, item] of Object.entries(value)) {
      assert.doesNotMatch(key, DIRECT_CLAIM, `${where}.${key} is a direct-act capability flag`);
      walk(item, `${where}.${key}`);
    }
  };
  walk(REQUESTER_CLIENTS, 'REQUESTER_CLIENTS');
  walk(JSON.parse(fs.readFileSync(path.join(repo, 'src/client-conveniences.json'), 'utf8')), 'client-conveniences');
  for (const file of ROUTE_SURFACES.filter(f => f.startsWith('qualification/'))) walk(JSON.parse(fs.readFileSync(path.join(repo, file), 'utf8')), file);
  // The labels the owner actually reads: every caller route line.
  const routes = callerRoutes();
  assert.notEqual(routes, 'unavailable');
  for (const line of callerRouteLines(routes)) assert.doesNotMatch(line, DIRECT_CLAIM, line);
  for (const client of REQUESTER_CLIENTS) assert.doesNotMatch(JSON.stringify({ ...client, config: undefined }), DIRECT_CLAIM, client.id);
});
