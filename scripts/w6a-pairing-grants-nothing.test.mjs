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
import { test } from 'node:test';
import { Bridge, repo } from './w6a-bridge-fixture.mjs';
import { loadEffectiveOwnerWorkers } from '../src/workers.mjs';
import { REQUESTER_CLIENTS } from '../src/requester-client-profile.mjs';
import { callerRoutes, callerRouteLines } from '../src/caller-route-status.mjs';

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
const BUILT_IN = ['ask_question', 'checkpoint', 'consume_answer', 'finish_provider_refusal', 'read_archive_input'];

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
