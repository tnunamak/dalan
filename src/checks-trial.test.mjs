// The one trial after `dalan checks enable`: it runs the committed code only, reports what came out, and leaves nothing behind.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-trial-'));
process.env.DALAN_WORKSPACE_ROOT = path.join(home, 'work');
process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
const { tryCheck, describeTrial } = await import('./checks-trial.mjs');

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
