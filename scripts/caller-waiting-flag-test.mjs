import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/store.mjs';

const repo = fileURLToPath(new URL('..', import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-caller-waiting-'));
const fixture = path.join(home, 'repo');
const env = { ...process.env, HOME: home, DOT_BRIDGE_PORT: '0', CLAUDE_CODE_SESSION_ID: '',
  CODEX_THREAD_ID: '', DOT_BRIDGE_ALLOW_INSECURE_PUBLIC: '1', DOT_BRIDGE_BIND_HOST: '127.0.0.1',
  DOT_BRIDGE_T3_DRY_RUN: '1', DOT_BRIDGE_GITHUB_URL_TEST_FIXTURE: fixture };
delete env.DALAN_HOME;
delete env.DOT_BRIDGE_HOME;

function git(...args) {
  const result = spawnSync('git', args, { cwd: fixture, env, encoding: 'utf8', timeout: 10000 });
  assert.equal(result.status, 0, result.stderr || String(result.error));
  return result.stdout.trim();
}

function submit(job, ...args) {
  return spawnSync(process.execPath, ['bin/dalan.mjs', 'submit', '--stdin', '--json', ...args],
    { cwd: repo, env, input: JSON.stringify(job), encoding: 'utf8', timeout: 10000 });
}

let service;
try {
  const data = path.join(home, '.local/share/dot-bridge');
  const config = path.join(home, '.config/dot-bridge');
  fs.mkdirSync(data, { recursive: true });
  fs.mkdirSync(config, { recursive: true });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ default_execution: 'host',
    workers: { dot: { connections: [{ issuer: 'https://fixture.invalid', subject: 'fixture',
      client_id: 'fixture' }], repos: ['test/fixture'] } } }), { mode: 0o600 });
  fs.mkdirSync(fixture);
  git('init'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.test');
  fs.writeFileSync(path.join(fixture, 'safe.txt'), 'inert\n');
  git('add', '.'); git('commit', '-m', 'fixture');
  const base = git('rev-parse', 'HEAD');
  const job = () => ({ schema_version: 1, request_id: `req_${randomUUID()}`,
    brief: 'Inspect a local fixture', inputs: [{ github_repo: 'test/fixture', base_sha: base }],
    scope_paths: ['safe.txt'], expected_output: 'findings', execution_scope: 'read-only' });

  service = spawn(process.execPath, ['src/server.mjs'], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let ready = false, error = '';
  service.stdout.on('data', b => { if (String(b).includes('MCP listening')) ready = true; });
  service.stderr.on('data', b => { error += b; });
  for (let j = 0; j < 400 && !ready && service.exitCode === null; j++) await delay(25);
  assert.ok(ready, error);

  const older = job(), waiting = job();
  const normal = submit(older);
  assert.equal(normal.status, 0, normal.stderr);
  const prioritized = submit(waiting, '--caller-waiting');
  assert.equal(prioritized.status, 0, prioritized.stderr);

  const store = new Store(path.join(data, 'bridge.db'));
  try {
    const read = store.db.prepare('SELECT caller_waiting FROM assignments WHERE request_id=?');
    assert.equal(read.get(waiting.request_id).caller_waiting, 1);
    assert.ok([0, null].includes(read.get(older.request_id).caller_waiting));
    const queued = store.listPending('dot').map(row => row.request_id);
    assert.ok(queued.includes(older.request_id));
    assert.ok(queued.includes(waiting.request_id));
    assert.ok(queued.indexOf(waiting.request_id) < queued.indexOf(older.request_id));

    const preview = submit(older, '--dry-run', '--caller-waiting');
    assert.match(preview.stderr + preview.stdout, /caller_waiting changed/);
    assert.equal(preview.status, 2);
    const conflicting = job();
    const refusal = submit(conflicting, '--caller-waiting', '--background');
    assert.notEqual(refusal.status, 0);
    assert.match(refusal.stderr + refusal.stdout, /--caller-waiting cannot be combined with --background/);
    assert.equal(read.get(conflicting.request_id), undefined);
  } finally {
    store.db.close();
  }
  console.log('caller-waiting-flag-test: PASS');
} finally {
  if (service?.exitCode === null && service.signalCode === null) {
    const closed = once(service, 'exit');
    service.kill('SIGTERM');
    await closed;
  }
  fs.rmSync(home, { recursive: true, force: true });
}
