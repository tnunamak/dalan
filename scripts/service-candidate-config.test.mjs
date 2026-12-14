import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DEFAULT_CALLBACKS } from '../src/as-files.mjs';
import { defaultPath } from '../src/paths.mjs';
import { probeCandidate } from '../src/service-update-runtime.mjs';

test('the candidate configuration uses the public origin and fresh defaults', async t => {
  const home = fs.mkdtempSync(path.join(os.homedir(), '.tmp', 'candidate-config-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  const publicUrl = 'https://fixture.example.test';
  fs.writeFileSync(path.join(config, 'as.json'), JSON.stringify({
    version: 1, public_url: publicUrl, callbacks: [], fixture_metadata: 'inert',
  }));
  fs.writeFileSync(path.join(home, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  let probeConfig;
  await assert.rejects(probeCandidate(home, {}, home, { spawn(_command, _args, { env }) {
    probeConfig = JSON.parse(fs.readFileSync(defaultPath(env.HOME, '.config/dot-bridge', 'as.json')));
    throw new Error('fixture stops before spawn');
  } }));
  assert.deepEqual(probeConfig, { version: 1, public_url: publicUrl, callbacks: [...DEFAULT_CALLBACKS] });
});
