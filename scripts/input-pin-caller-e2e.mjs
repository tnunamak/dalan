#!/usr/bin/env node
// A repository named by a branch reaches the bridge pinned to that branch's commit (W4-52, v3 "Portable context":
// packaging is on the caller side and records byte identity). `dalan submit` and the MCP offer tool resolve the branch
// before they send; only a raw caller of the bridge sees the "send the commit SHA" refusal. Everything runs against a
// disposable bridge and a local fixture repository: gh is a stub that fails, and git reaches "GitHub" only through an
// insteadOf rewrite to the fixture, so no network is used.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { adminRequest } from '../src/admin-http-client.mjs';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';

const repo = path.resolve(new URL('..', import.meta.url).pathname);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-input-pin-'));
const fixture = path.join(home, 'fixture');
const env = fixtureEnv(home, { DOT_BRIDGE_PORT: '0', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1',
  DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE: fixture, DALAN_CONSUMER: 'owner-digest', PATH: `${path.join(home, 'bin')}:${process.env.PATH}`,
  GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: `url.${fixture}.insteadOf`, GIT_CONFIG_VALUE_0: 'https://github.com/test/fixture.git' });
delete env.DALAN_TEST_NO_GITHUB;
const git = (...args) => { const r = spawnSync('git', ['-C', fixture, ...args], { encoding: 'utf8', env }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
const dataDir = path.join(home, '.local/share/dot-bridge');
const stored = id => {
  const db = new DatabaseSync(path.join(dataDir, 'bridge.db'), { readOnly: true });
  try { const row = db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(id); return row ? JSON.parse(row.payload) : null; }
  finally { db.close(); }
};
const job = (request_id, inputs) => ({ schema_version: 1, request_id, brief: 'Summarize README.md.', inputs, expected_output: 'One paragraph.', execution_scope: 'read-only' });
const cliSubmit = (name, body, extra = {}) => {
  const file = path.join(home, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(body));
  return spawnSync(process.execPath, [path.join(repo, 'bin/dalan.mjs'), 'submit', '--worker', 'dot', '--execution', 'none', '--deliver', 'none', '--file', file, '--json'],
    { cwd: home, encoding: 'utf8', env: { ...env, DALAN_HOME: home, ...extra } });
};

let service, client;
try {
  fs.mkdirSync(path.join(home, 'bin'), { recursive: true });
  // The fixture runtime scrubs inherited Git config (the url rewrite below), so the stub answers the commit lookup from the disposable repository.
  fs.writeFileSync(path.join(home, 'bin', 'gh'), `#!/bin/sh\ncase "$2" in repos/test/fixture/commits/*) exec git -C ${JSON.stringify(fixture)} rev-parse --verify --quiet "\${2##*/}^{commit}";; esac\nexit 1\n`, { mode: 0o755 });
  fs.mkdirSync(path.join(home, '.config/dot-bridge'), { recursive: true });
  fs.writeFileSync(path.join(home, '.config/dot-bridge/workers.json'), JSON.stringify({ default_execution: 'none',
    workers: { dot: { connections: [{ issuer: 'https://fixture.invalid', subject: 'fixture', client_id: 'fixture' }], repos: ['test/fixture'] } } }), { mode: 0o600 });
  fs.mkdirSync(fixture, { recursive: true });
  git('init', '-b', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  fs.writeFileSync(path.join(fixture, 'README.md'), '# fixture\n');
  git('add', '-A'); git('commit', '-m', 'main');
  const mainSha = git('rev-parse', 'HEAD');
  git('checkout', '-b', 'feature');
  fs.writeFileSync(path.join(fixture, 'README.md'), '# fixture, feature\n');
  git('commit', '-am', 'feature');
  const featureSha = git('rev-parse', 'HEAD');
  git('checkout', 'main');
  assert.notEqual(mainSha, featureSha);

  service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const ready = await new Promise(resolve => {
    service.stdout.on('data', b => { output += b; if (output.includes('MCP listening')) resolve(true); });
    service.stderr.on('data', b => output += b);
    service.once('exit', () => resolve(false));
    setTimeout(() => resolve(false), 60000).unref();
  });
  assert(ready, output || 'server did not start');
  const pinned = { github_repo: 'test/fixture', base_sha: featureSha };

  // 1. dalan submit: the legacy {kind:'repo', repo, ref} entry and a pin that names a branch both arrive pinned to the branch's commit.
  for (const [id, inputs] of [['cli_alias_branch', [{ kind: 'repo', repo: 'test/fixture', ref: 'feature' }]],
                              ['cli_pin_branch', [{ github_repo: 'test/fixture', base_sha: 'feature' }]]]) {
    const run = cliSubmit(id, job(id, inputs));
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stderr, new RegExp(`feature.*${featureSha}`), run.stderr);
    // The branch the caller named is kept beside the pinned commit as base_ref (W3-09, W3-11).
    assert.deepEqual(stored(id)?.inputs, [{ ...pinned, base_ref: 'feature' }], id);
  }

  // 2. A branch the caller cannot resolve fails locally with a clear message, and nothing is sent.
  const unknown = cliSubmit('cli_unknown_branch', job('cli_unknown_branch', [{ kind: 'repo', repo: 'test/fixture', ref: 'no-such-branch' }]));
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stdout + unknown.stderr, /could not resolve no-such-branch of test\/fixture to a pushed commit/);
  assert.equal(stored('cli_unknown_branch'), null);
  // Without a way to GitHub (a proxy address where nothing listens) the advice is about the connection, not the name.
  const offline = cliSubmit('cli_offline', job('cli_offline', [{ kind: 'repo', repo: 'test/offline', ref: 'main' }]), { https_proxy: 'http://127.0.0.1:1', no_proxy: '', NO_PROXY: '' });
  assert.notEqual(offline.status, 0);
  const refusal = JSON.parse(offline.stderr.trim().split('\n').at(-1));
  assert.match(refusal.error, /could not reach GitHub from this computer, so Dalan could not look up main of test\/offline; nothing was sent/);
  assert.deepEqual(refusal.fix, ['check the internet connection of this computer, then run the same command again']);
  assert.equal(stored('cli_offline'), null);

  // 3. The MCP offer tool packages inputs on its own path (it posts to the bridge, not through dalan submit): same result.
  client = new Client({ name: 'input-pin', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(repo, 'bin/dalan.mjs'), 'mcp'], cwd: home, stderr: 'pipe',
    env: { ...env, DALAN_HOME: home, DOT_ACP_SOCKET: adminSocketPath(dataDir), DOT_ACP_SECRET_FILE: path.join(home, '.config/dot-bridge/acp-secret') } }), { timeout: 5000 });
  const offered = (await client.callTool({ name: 'dalan_work_offer', arguments: { worker: 'dot', execution: 'none',
    assignment: job('mcp_alias_branch', [{ kind: 'repo', repo: 'test/fixture', ref: 'feature' }]) } }, undefined, { timeout: 60000 })).structuredContent;
  assert.equal(offered.status, 'queued', JSON.stringify(offered));
  assert.deepEqual(stored('mcp_alias_branch')?.inputs, [{ ...pinned, base_ref: 'feature' }]);
  assert.ok(offered.filled_in?.some(line => line.includes(featureSha)), JSON.stringify(offered.filled_in));
  const offer = async (request_id, inputs, extra = {}) => (await client.callTool({ name: 'dalan_work_offer', arguments: { worker: 'dot', execution: 'none',
    assignment: { ...job(request_id, inputs), ...extra } } }, undefined, { timeout: 60000 })).structuredContent;
  // A warning about the job reaches the sender of an offer too. The brief of an offer is private text, which Dalan does not search
  // for file names; it does search the expected result.
  const noted = await offer('mcp_offer_warning', [{ ...pinned }], { scope_paths: ['README.md'], expected_output: 'One paragraph, as in other.txt.' });
  assert.equal(noted.status, 'queued', JSON.stringify(noted));
  assert.ok(noted.submission_warnings?.some(line => /other\.txt.*gives no access/.test(line)), JSON.stringify(noted));
  // The older entry with scope_paths is a repository job too: it is pinned and sent, not refused as having no repository.
  const scoped = await offer('mcp_alias_scoped', [{ kind: 'repo', repo: 'test/fixture', ref: 'feature' }], { scope_paths: ['README.md'] });
  assert.equal(scoped.status, 'queued', JSON.stringify(scoped));
  assert.deepEqual(stored('mcp_alias_scoped')?.inputs, [{ ...pinned, base_ref: 'feature' }]);
  // An older entry whose branch cannot be resolved sends nothing, scoped or not.
  for (const [id, extra] of [['mcp_alias_unknown', {}], ['mcp_alias_unknown_scoped', { scope_paths: ['README.md'] }]]) {
    const refused = await offer(id, [{ kind: 'repo', repo: 'test/fixture', ref: 'no-such-branch' }], extra);
    assert.notEqual(refused.status, 'queued', JSON.stringify(refused));
    assert.equal(stored(id), null);
  }
  // A full SHA in uppercase arrives in the lowercase form the bridge carries.
  const upper = await offer('mcp_upper_sha', [{ github_repo: 'test/fixture', base_sha: featureSha.toUpperCase(), head_sha: featureSha.toUpperCase() }]);
  assert.equal(upper.status, 'queued', JSON.stringify(upper));
  assert.deepEqual(stored('mcp_upper_sha')?.inputs, [{ ...pinned, head_sha: featureSha }]);

  // 4. A raw caller of the bridge that sends the branch is refused with the fix, and nothing is stored.
  const raw = await adminRequest(adminSocketPath(dataDir), '/submit', { method: 'POST', token: 'raw-caller-token',
    payload: { worker: 'dot', execution: 'none', delivery: 'none', consumer: 'owner-digest', owner_token: 'raw-caller-token',
      assignment: job('raw_alias_branch', [{ kind: 'repo', repo: 'test/fixture', ref: 'feature' }]) } }).then(() => null, error => error);
  assert.ok(raw, 'the raw submit must be refused');
  const reason = raw.reasons?.find(r => r.code === 'immutable_input_unsupported');
  assert.ok(reason, JSON.stringify(raw));
  assert.equal(reason.field, 'inputs');
  assert.match(reason.fix, /send the commit SHA/);
  assert.equal(stored('raw_alias_branch'), null);
  console.log('input-pin-caller-e2e: PASS');
} finally {
  await client?.close().catch(() => {});
  if (service && service.exitCode === null) { service.kill('SIGTERM'); await new Promise(r => service.once('close', r)); }
  fs.rmSync(home, { recursive: true, force: true });
}
