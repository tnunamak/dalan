// Amendment 14 part 3 on a real Workspace and a real git checkout: creating the checkout registers its directory generation
// (only with the opt-in on), and Workspace.workspaceReclaimer() reclaims exactly that checkout once the job is over.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, after } from 'node:test';
import { spawnSync } from 'node:child_process';

const scratch = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true });
const home = fs.mkdtempSync(path.join(scratch, 'dalan-reclaim-wiring-'));
process.env.HOME = home;
process.env.DOT_BRIDGE_WORKSPACE_ROOT = path.join(home, 'work');
const { Store } = await import('../src/store.mjs');
const { Workspace } = await import('../src/workspace.mjs');
const run = (cmd, args, cwd) => { const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(r.stderr || r.stdout); return r.stdout.trim(); };
const repo = path.join(home, 'repo');
fs.mkdirSync(repo);
run('git', ['init', '-q'], repo);
run('git', ['config', 'user.email', 'test@example.com'], repo);
run('git', ['config', 'user.name', 'Test'], repo);
fs.writeFileSync(path.join(repo, 'hello.txt'), 'base\n');
run('git', ['add', '.'], repo);
run('git', ['commit', '-qm', 'base'], repo);
const base = run('git', ['rev-parse', 'HEAD'], repo);
process.env.DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE = repo;

function job(store, id) {
  store.submit({ schema_version: 1, request_id: id, brief: 'reclaim wiring', inputs: [{ github_repo: 'example-owner/fixture', base_sha: base }], scope_paths: ['hello.txt'], expected_output: 'result', execution_scope: 'read-only' }, 'thread', 'environment', 'owner');
  return store.claim(id, 'dot', 'subject', 99);
}
const finish = (store, id, claim) => store.finish(id, claim.claim_id, 'completed', 'done', 'The fixture finished and reports a concrete result.', 'subject');

test('opt-in on: ensure registers the checkout generation and the reclaimer removes exactly that checkout after the job ends', t => {
  const store = new Store(path.join(home, 'on.sqlite'), { workspaceReclaimGate: { enabled: true } });
  t.after(() => store.db.close());
  const workspace = new Workspace(store);
  const claim = job(store, 'req_reclaim_on');
  workspace.ensure('req_reclaim_on', claim.claim_id, 'subject');
  const rows = store.db.prepare('SELECT * FROM workspace_directory_generations').all();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].request_id, rows[0].claim_id, rows[0].epoch, rows[0].worker, rows[0].name], ['req_reclaim_on', claim.claim_id, claim.epoch, 'dot', 'req_reclaim_on']);
  const dir = path.join(rows[0].root, rows[0].name);
  assert.equal(fs.existsSync(path.join(dir, 'hello.txt')), true);
  workspace.ensure('req_reclaim_on', claim.claim_id, 'subject'); // a second ensure keeps the one generation
  assert.equal(store.db.prepare('SELECT count(*) n FROM workspace_directory_generations').get().n, 1);
  const reclaimer = workspace.workspaceReclaimer();
  const exact = reclaimer.exactFor('req_reclaim_on', claim.claim_id, claim.epoch, rows[0].directory_generation);
  assert.equal(reclaimer.reclaim(exact).reason, 'no_stop_proof', 'a job that still holds its claim is not reclaimable');
  finish(store, 'req_reclaim_on', claim);
  assert.deepEqual(reclaimer.reclaim(exact), { reclaimed: true, acked: true });
  assert.equal(fs.existsSync(dir), false);
  assert.equal(store.db.prepare('SELECT count(*) n FROM workspaces').get().n, 0);
});

test('opt-in off: ensure registers nothing and the reclaimer refuses', t => {
  const store = new Store(path.join(home, 'off.sqlite'));
  t.after(() => store.db.close());
  const workspace = new Workspace(store);
  const claim = job(store, 'req_reclaim_off');
  workspace.ensure('req_reclaim_off', claim.claim_id, 'subject');
  assert.equal(store.db.prepare('SELECT count(*) n FROM workspace_directory_generations').get().n, 0);
  assert.equal(workspace.workspaceReclaimer().exactFor('req_reclaim_off', claim.claim_id, claim.epoch, 'dir_none'), null);
  assert.deepEqual(workspace.workspaceReclaimer().reclaim({ bridge: 'b', worker: 'dot', root: 'r', request: 'req_reclaim_off', claim: claim.claim_id, epoch: '1', directoryGeneration: 'dir_none' }), { reclaimed: false, reason: 'disabled' });
  assert.equal(fs.existsSync(path.join(home, 'work/worktrees/req_reclaim_off/hello.txt')), true);
});

after(() => fs.rmSync(home, { recursive: true, force: true }));
