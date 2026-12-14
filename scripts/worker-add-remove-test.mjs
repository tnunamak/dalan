import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { defaultPath } from '../src/paths.mjs';
import { addWorker, removeWorker, readWorkerRepoHistory, loadOwnerWorkers, updateWorkerRepoPolicy } from '../src/workers.mjs';
import { installService, serviceRestartCommand } from '../src/service.mjs';
import { createFakeGozar } from '../src/test-support/gozar-fake.mjs';

// dalan worker add / remove: file rules, audit line, refusal while claimed, a reinstall that adds names, and the linger warning.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const scratch = process.env.TMPDIR ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true, mode: 0o700 });
const root = fs.mkdtempSync(path.join(fs.realpathSync(scratch), 'wa-'));
try {
  const dir = path.join(root, 'cfg'), file = path.join(dir, 'workers.json'), auditFile = path.join(dir, 'workers-audit.jsonl');
  fs.mkdirSync(dir, { mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ workers: { dot: { repos: ['octo/cli'] } }, default_execution: 'none' }) + '\n', { mode: 0o600 });
  const before = fs.readFileSync(file, 'utf8');

  // add: the entry `service install --worker` writes, mode 0600, a backup of the old file, one audit line.
  assert.equal(addWorker(file, 'muse'), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { workers: { dot: { repos: ['octo/cli'] }, muse: { repos: [] } }, default_execution: 'none' });
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(`${file}.bak`).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), before, 'the backup is the file as it was before the change');
  const added = readWorkerRepoHistory(auditFile).events.filter(event => event.worker === 'muse');
  assert.equal(added.length, 1);
  assert.equal(added[0].source, 'worker-add');
  assert.deepEqual([added[0].before.repos, added[0].after.repos], [[], []], 'an add grants no repository');
  assert.equal(addWorker(file, 'muse'), false, 'a second add of the same name changes nothing');
  assert.equal(readWorkerRepoHistory(auditFile).events.filter(event => event.worker === 'muse').length, 1);
  for (const bad of ['Muse', 'pool', 'unknown', '1abc', 'a'.repeat(33), '../x', '']) assert.throws(() => addWorker(file, bad), /invalid worker name/, bad);
  // A new worker has no grants, and a grant still goes through the normal allow path.
  updateWorkerRepoPolicy(file, 'muse', 'allow', 'octo/web');
  assert.deepEqual(loadOwnerWorkers(file).repoPolicy('muse').repos, ['octo/web']);
  // A file with the wrong mode, or a symlink, is refused.
  fs.chmodSync(file, 0o644);
  assert.throws(() => addWorker(file, 'extra'), /mode 0600/);
  fs.chmodSync(file, 0o600);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).workers.extra, undefined);

  // remove: refuses while claimed, else removes and records the grants it dropped.
  assert.throws(() => removeWorker(file, 'muse', 2), /worker_has_claims: 2 jobs claimed; wait or abandon them/);
  assert.ok(loadOwnerWorkers(file).workers.has('muse'), 'a refused remove changes nothing');
  assert.throws(() => removeWorker(file, 'nobody'), /unknown worker "nobody"/);
  assert.equal(removeWorker(file, 'muse'), true);
  assert.equal(loadOwnerWorkers(file).workers.has('muse'), false);
  const removed = readWorkerRepoHistory(auditFile).events.at(-1);
  assert.deepEqual([removed.worker, removed.source, removed.before.repos, removed.after.repos], ['muse', 'worker-remove', ['octo/web'], []]);
  assert.equal(addWorker(file, 'muse'), true);
  assert.deepEqual(loadOwnerWorkers(file).repoPolicy('muse').repos, [], 're-adding a removed name starts with no grants');
  assert.throws(() => removeWorker(file, 'dot') && removeWorker(file, 'muse'), /cannot remove the only worker/);

  // The CLI: add, claims refusal, remove, and the restart command.
  const cliHome = path.join(root, 'home'), cliConfig = defaultPath(cliHome, '.config/dot-bridge'), cliData = defaultPath(cliHome, '.local/share/dot-bridge');
  fs.mkdirSync(cliConfig, { recursive: true, mode: 0o700 }); fs.mkdirSync(cliData, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(cliConfig, 'workers.json'), JSON.stringify({ workers: { dot: { repos: [] } } }) + '\n', { mode: 0o600 });
  fs.writeFileSync(path.join(cliConfig, 'operator.key'), 'k'.repeat(64) + '\n', { mode: 0o600 });
  const dalan = (...args) => spawnSync(process.execPath, ['bin/dalan.mjs', ...args], { cwd: repo, encoding: 'utf8',
    env: { ...process.env, HOME: cliHome, DALAN_HOME: cliHome, XDG_CONFIG_HOME: path.join(cliHome, '.config'), DALAN_WORKERS_FILE: path.join(cliConfig, 'workers.json') } });
  let run = dalan('worker', 'add', 'muse');
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /added worker muse/);
  assert.match(run.stdout, /Restart your Dalan service so it takes effect/, 'with no installed service the reply still says a restart is needed');
  assert.match(run.stdout, /dalan connect start --worker muse/);
  assert.equal(dalan('worker', 'add', 'muse').status === 0, false);
  run = dalan('worker', 'add', 'Bad_Name');
  assert.notEqual(run.status, 0); assert.match(run.stderr, /invalid worker name/);
  const db = new DatabaseSync(path.join(cliData, 'bridge.db'));
  db.exec("CREATE TABLE assignments (request_id TEXT PRIMARY KEY, target_worker TEXT, status TEXT); INSERT INTO assignments VALUES ('r1','muse','claimed'),('r2','muse','done')");
  db.close();
  run = dalan('worker', 'remove', 'muse');
  assert.notEqual(run.status, 0); assert.match(run.stderr, /worker_has_claims: 1 job claimed; wait or abandon them/);
  assert.ok(JSON.parse(fs.readFileSync(path.join(cliConfig, 'workers.json'), 'utf8')).workers.muse);
  const db2 = new DatabaseSync(path.join(cliData, 'bridge.db')); db2.exec("UPDATE assignments SET status='done'"); db2.close();
  run = dalan('worker', 'remove', 'muse', '--json');
  assert.equal(run.status, 0, run.stderr);
  assert.equal(JSON.parse(run.stdout).worker, 'muse');
  assert.equal(JSON.parse(fs.readFileSync(path.join(cliConfig, 'workers.json'), 'utf8')).workers.muse, undefined);
  run = dalan('worker', 'list', 'dot');
  assert.equal(run.status, 0, run.stderr);

  // service install: a reinstall may add names; it never drops one; Linux warns when lingering is off.
  const userHome = path.join(root, 'user'), gozarHome = path.join(root, 'gozar');
  fs.mkdirSync(userHome, { mode: 0o700 }); fs.mkdirSync(gozarHome, { mode: 0o700 });
  const env = { ...process.env, HOME: userHome, USER: 'tester', XDG_CONFIG_HOME: path.join(userHome, '.config'), GOZAR_HOME: gozarHome };
  const calls = [], gozar = createFakeGozar();
  let linger = 'Linger=no\n';
  const spawn = (command, args) => { calls.push([command, ...args]); return { status: 0, stdout: command === 'loginctl' ? linger : '', stderr: '' }; };
  const install = (workers, extra = {}) => installService({ home: path.join(root, 'bridge'), origin: 'https://bridge.example.test', port: 8787,
    target: '192.0.2.10:8787', lanPort: 8787, workers }, { consent: async () => true, gozar, env, platform: 'linux', node: '/usr/bin/node', repo,
    proxy: '/usr/lib/systemd/systemd-socket-proxyd', spawn, waitForSocket: async () => true, ...extra });
  const bridge = path.join(root, 'bridge'), bridgeConfig = defaultPath(bridge, '.config/dot-bridge');
  const first = await install(['dot']).catch(error => { throw new Error(`first install: ${error.message}`); });
  assert.ok(calls.some(call => call[0] === 'loginctl' && call.join(' ') === 'loginctl show-user tester -p Linger'));
  assert.deepEqual(first.warnings?.filter(text => /Linger/.test(text)), ['Linger is off for tester, so the bridge stops when you log out and does not start after a reboot until you log in. Fix: loginctl enable-linger tester']);
  linger = 'Linger=yes\n';
  assert.equal((await install(['dot'])).warnings?.some(text => /Linger/.test(text)) ?? false, false, 'no warning when lingering is on');
  linger = 'Linger=no\n';
  const failing = (command, args) => command === 'loginctl' ? { status: 1, stdout: '', stderr: 'no such user' } : spawn(command, args);
  assert.equal((await install(['dot'], { spawn: failing })).started, true, 'an unreadable linger state never fails the install');

  addWorker(path.join(bridgeConfig, 'workers.json'), 'muse');
  assert.deepEqual((await install([])).workers, ['dot', 'muse'], 'a reinstall with no --worker keeps the added name');
  await assert.rejects(install(['dot']), /already exists with worker muse; pass the whole worker set or omit --worker/);
  const widened = await install(['dot', 'muse', 'gemini']);
  assert.deepEqual(widened.workers, ['dot', 'gemini', 'muse']);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(bridgeConfig, 'workers.json'), 'utf8')).workers).sort(), ['dot', 'gemini', 'muse']);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(bridgeConfig, 'service-install.json'), 'utf8')).workers, ['dot', 'gemini', 'muse'], 'the install record names the added worker');
  assert.equal(readWorkerRepoHistory(path.join(bridgeConfig, 'workers-audit.jsonl')).events.filter(event => event.source === 'worker-add').map(event => event.worker).sort().join(), 'gemini,muse');
  assert.equal((await install(['dot', 'muse', 'gemini'])).already_installed, true, 'the same set installs again unchanged');

  // The restart command comes from the install record.
  assert.match(serviceRestartCommand(bridge, { platform: 'linux' }), /^systemctl --user restart dalan-[0-9a-f]{10}\.service$/);
  assert.match(serviceRestartCommand(bridge, { platform: 'darwin', uid: 501 }), /^launchctl kickstart -k user\/501\/org\.dalan\.dalan-[0-9a-f]{10}$/);
  assert.equal(serviceRestartCommand(path.join(root, 'none')), null);
  console.log('worker-add-remove-test: ok');
} finally { fs.rmSync(root, { recursive: true, force: true }); }
