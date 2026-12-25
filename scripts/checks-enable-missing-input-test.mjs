import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-checks-missing-input-'));
process.env.HOME = home;
process.env.DALAN_WORKSPACE_ROOT = path.join(home, 'workspace');
try {
  const { planEnable } = await import('../src/checks-enable.mjs');
  const { commandHelp } = await import('../src/cli-help.mjs');
  assert.throws(() => planEnable({ repo: 'example/fixture' }), error =>
    error.code === 'checkout_needed' && /--dir.*--argv/.test(error.message));
  assert.match(commandHelp('checks'), /If no readable mirror is available, pass --dir CHECKOUT or --argv JSON/);
  assert.deepEqual(planEnable({ repo: 'example/fixture', argv: ['node', 'fixture.mjs'] }).entry.argv, ['node', 'fixture.mjs']);
  console.log('checks enable missing input: ok');
} finally { fs.rmSync(home, { recursive: true, force: true }); }
