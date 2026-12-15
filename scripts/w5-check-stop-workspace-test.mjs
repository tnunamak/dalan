#!/usr/bin/env node
// workspace_result shows each check's stop proof from the check row. An interrupted check writes no run record,
// so before this its stop proof never reached the worker, and an honest worker would not start the next host check.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-check-stop-'));
process.env.HOME = home;
process.env.DOT_BRIDGE_WORKSPACE_ROOT = path.join(home, 'work');
const run = (cmd, args, cwd) => { const x = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); if (x.status !== 0) throw new Error(x.stderr || x.stdout); return x.stdout.trim(); };
const sourceRepo = path.join(home, 'source-repo'), repo = path.join(home, 'repo');
fs.mkdirSync(sourceRepo);
run('git', ['init', '-q'], sourceRepo); run('git', ['config', 'user.email', 't@example.com'], sourceRepo); run('git', ['config', 'user.name', 'T'], sourceRepo);
fs.writeFileSync(path.join(sourceRepo, 'hello.txt'), 'base\n');
run('git', ['add', '.'], sourceRepo); run('git', ['commit', '-qm', 'base'], sourceRepo);
run('git', ['clone', '-q', pathToFileURL(sourceRepo).href, repo], home);
const base = run('git', ['rev-parse', 'HEAD'], repo);
process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE = repo;
const { Workspace } = await import('../src/workspace.mjs');
const { Store } = await import('../src/store.mjs');
const store = new Store(path.join(home, 'db.sqlite'));
try {
  const ws = new Workspace(store);
  const id = 'req_check_stop_workspace', payload = { schema_version: 1, request_id: id, brief: 'fixture', inputs: [{ github_repo: 'example-owner/fixture', base_sha: base }], expected_output: 'patch', execution_scope: 'implementation' };
  store.submit(payload, 'thread', 'environment', 'owner', false, null, 'normal', null, payload, null, null, null);
  const claim = store.claim(id, 'dot', 'subject', 99).claim_id;
  ws.ensure(id, claim, 'subject');
  const host = (reason, verified = true) => ({ host: { verified, reason, remaining_pids: [] } });
  const rows = [
    ['check_interrupted', 'interrupted', 1, host('durable_systemd_control_group_stopped')],
    ['check_completed', 'completed', 1, host('systemd_control_group_stopped')],
    ['check_failed', 'failed', 0, host('service_stop_not_observed', false)],
    ['check_cancelled', 'cancelled', 1, host('systemd_control_group_stopped')],
    ['check_running', 'running', null, null],
  ];
  const insert = store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified,stop_evidence)
    VALUES(?,?,?,?,?,?,?,?,?)`);
  rows.forEach(([checkRunId, status, verified, evidence], i) => insert.run(checkRunId, id, claim, 'default', '0'.repeat(64), status,
    `2026-12-15T02:0${i}:00.000Z`, verified, evidence && JSON.stringify(evidence)));
  const shown = new Map(ws.result(id, claim, 'subject').checks.map(check => [check.check_run_id, check]));
  for (const [checkRunId, status, verified, evidence] of rows) {
    const check = shown.get(checkRunId);
    assert.ok(check, `${checkRunId} listed`);
    assert.equal(check.status, status);
    assert.equal(check.stop_verified, verified === null ? null : verified === 1, `${checkRunId} stop_verified`);
    assert.deepEqual(check.stop_evidence, evidence, `${checkRunId} stop_evidence`);
  }
  assert.equal(shown.get('check_interrupted').evidence, null, 'an interrupted check has no run record');
  console.log('PASS workspace_result shows the stop proof of every check, interrupted ones included');
} finally {
  store.db.close();
  fs.rmSync(home, { recursive: true, force: true });
}
