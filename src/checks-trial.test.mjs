// The one trial after `dalan checks enable`: it runs the committed code only, reports what came out, and leaves nothing behind.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-trial-'));
process.env.DALAN_WORKSPACE_ROOT = path.join(home, 'work'); process.env.HOME = process.env.DALAN_HOME = home;
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const { tryCheck, describeTrial } = await import('./checks-trial.mjs');
const { Workspace } = await import('./workspace.mjs');

const dir = path.join(home, 'repo'), git = (...args) => assert.equal(spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args]).status, 0);
fs.mkdirSync(dir); fs.writeFileSync(path.join(dir, 'a.txt'), 'committed'); git('init', '-q'); git('add', '.'); git('commit', '-qm', 'a');
fs.writeFileSync(path.join(dir, 'a.txt'), 'not committed');
const spec = { argv: ['/usr/bin/true'], host_budget: { cpu_ms: 1000, wall_ms: 900000, memory_bytes: 1 << 28, processes: 16, disk_write_bytes: 1 << 20, output_bytes: 4096 } };
const attempt = (ended, asked = {}) => tryCheck({ repo: 'o/r', dir, spec }, { run: async options => { Object.assign(asked, options, { text: fs.readFileSync(path.join(options.dir, 'a.txt'), 'utf8') }); return typeof ended === 'function' ? ended() : ended; } });
const done = (code, text = '') => ({ phases: [{ name: 'check', exit: { code } }], bytes: Buffer.from(text) });

test('the tests run once on the committed code, within the limits of the check, and the copy goes away', async () => {
  const asked = {}, trial = await attempt(done(0), asked);
  assert.equal(trial.outcome, 'passed');
  assert.equal(asked.text, 'committed');
  assert.deepEqual(asked.phases, [{ name: 'check', argv: spec.argv }]);
  assert.deepEqual(asked.budgets, { ...spec.host_budget, wall_ms: 300000 });
  assert.deepEqual(fs.readdirSync(path.join(home, 'work', 'caches')), []);
  assert.match(describeTrial(trial, 'o/r'), /the tests pass on the unchanged code/);
});

test('a test that fails before any change is said plainly, with its last lines and the way out', async () => {
  const trial = await attempt(done(1, 'one\ntwo\n'));
  assert.deepEqual([trial.outcome, trial.exit, trial.last_lines], ['failed', 1, ['one', 'two']]);
  assert.match(describeTrial(trial, 'o/r'), /FAIL on the unchanged code[\s\S]*Every job on o\/r would come back as failed[\s\S]*dalan checks disable o\/r/);
});

test('a trial that ran out of time or never started is not called a failed test', async () => {
  assert.equal((await attempt({ phases: [], error: 'budget exceeded: wall' })).outcome, 'timeout');
  const trial = await attempt(() => { throw new Error('no box'); });
  assert.deepEqual([trial.outcome, trial.reason], ['not_run', 'no box']);
  assert.match(describeTrial(trial, 'o/r'), /could not start: no box[\s\S]*come back untested/);
  assert.deepEqual(fs.readdirSync(path.join(home, 'work', 'caches')), []);
});

test('a file that the owner marked as sensitive is hidden from the setup and from the tests', async t => {
  const policy = path.join(home, '.config/dot-bridge/submission-policy.json');
  fs.mkdirSync(path.dirname(policy), { recursive: true, mode: 0o700 });
  fs.writeFileSync(policy, JSON.stringify({ version: 1, sensitive_paths: ['a.txt'], exceptions: [] }), { mode: 0o600 });
  try {
    const asked = {}, withSetup = { ...spec, setup: { argv: ['/usr/bin/true'], inputs: ['a.txt'] } };
    // The step that every job uses too; the box itself has its own tests.
    t.mock.method(Workspace.prototype, 'prepareOwnerSetup', async ({ masks, maskPaths, cancelled }) => { asked.setup = [masks, maskPaths(dir), cancelled()]; return { state: 'built', treePath: home }; });
    const trial = await tryCheck({ repo: 'o/r', dir, spec: withSetup }, { run: async options => { asked.check = options.maskPaths; return done(0); } });
    assert.equal(trial.outcome, 'passed', trial.reason);
    assert.deepEqual(asked, { setup: [['a.txt'], ['a.txt'], false], check: ['a.txt'] });
  } finally { fs.rmSync(policy); }
});

test('Ctrl-C stops the box and leaves no copy behind', async () => {
  const before = process.listenerCount('SIGINT');
  const trial = await tryCheck({ repo: 'o/r', dir, spec }, { run: async options => {
    assert.equal(options.cancelled(), false); process.emit('SIGINT'); assert.equal(options.cancelled(), true);
    return { phases: [], error: 'cancelled' };
  } });
  assert.equal(trial.outcome, 'stopped');
  assert.match(describeTrial(trial, 'o/r'), /was stopped: the check is on/);
  assert.equal(process.listenerCount('SIGINT'), before);
  assert.deepEqual(fs.readdirSync(path.join(home, 'work', 'caches')).filter(name => name.startsWith('checks-trial')), []);
});
