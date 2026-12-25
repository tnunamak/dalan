import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runWorker } from './worker-run.mjs';

test('a missing runner setup distinguishes a fresh home from an initialized home', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-unstarted-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = () => runWorker({ name: 'fixture', command: ['unused'] },
    { env: { DALAN_HOME: home }, cli: 'dalan' });
  await assert.rejects(run, error => {
    assert.match(error.message, /Dalan is not set up in .* yet/);
    assert.match(error.message, /try --local/);
    return true;
  });
  const dir = path.join(home, '.config', 'dalan');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'limits.json'), '{}');
  await assert.rejects(run, error => {
    assert.match(error.message, /Dalan has setup files/);
    assert.match(error.message, /service status/);
    assert.doesNotMatch(error.message, /not set up|try --local/);
    return true;
  });
});
