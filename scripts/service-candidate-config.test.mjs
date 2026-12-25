import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CALLBACKS, initAsFiles } from '../src/as-files.mjs';
import { defaultPath } from '../src/paths.mjs';
import { probeCandidate } from '../src/service-update-runtime.mjs';

function candidateHome(prefix, home=os.homedir()) {
  const root=path.join(home,'.tmp');
  fs.mkdirSync(root,{recursive:true,mode:0o700});
  return fs.mkdtempSync(path.join(root,prefix));
}

test('candidate fixture creates its temporary parent in a clean home', t => {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'candidate-clean-home-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  assert.equal(fs.existsSync(path.join(home,'.tmp')),false);
  const first=candidateHome('candidate-',home), second=candidateHome('candidate-',home);
  assert.equal(path.dirname(first),path.join(home,'.tmp'));
  assert.notEqual(first,second);
});

test('the candidate configuration uses the public origin and fresh defaults', async t => {
  const home = candidateHome('candidate-config-');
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

// An owner who set a non-default claim lease must still be able to update: the candidate runs with the same limits.json,
// so its claim tools advertise the same bounds as the live service and the catalogs compare equal.
test('the candidate self-check runs with the owner limits, so a non-default claim lease keeps the live catalog', async t => {
  const home = candidateHome('candidate-limits-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { codex: { repos: [] } } }), { mode: 0o600 });
  initAsFiles(config, { publicUrl: 'https://candidate-limits.example.test' });
  const leaseMs = 10_800_000;
  fs.writeFileSync(path.join(config, 'limits.json'), JSON.stringify({ claim_lease_ms: leaseMs, owner_thread_id: 'owner-real-thread' }), { mode: 0o600 });
  const repo = fileURLToPath(new URL('..', import.meta.url));
  let candidateLimits;
  const probe = await probeCandidate(home, { node: process.execPath, enable_workspace: false, enable_t3: false }, repo, {
    scratchBase: path.join(home, 'scratch'),
    spawn: (command, args, options) => {
      const file = defaultPath(options.env.HOME, '.config/dot-bridge', 'limits.json');
      candidateLimits = { value: JSON.parse(fs.readFileSync(file, 'utf8')), mode: fs.statSync(file).mode & 0o777 };
      return spawn(command, args, options);
    },
  });
  assert.deepEqual(candidateLimits, { value: { claim_lease_ms: leaseMs }, mode: 0o600 }, 'the candidate gets the lease but not the owner thread');
  const tool = name => probe.catalogs.codex.find(entry => entry.name === name);
  assert.equal(tool('claim').inputSchema.properties.lease_ms.maximum, leaseMs, 'claim advertises the owner lease, as the live service does');
});

// A local-only service answers at http://127.0.0.1:PORT. Its update must pass the same self-check as a service with a public address.
test('the candidate self-check passes for a local-only service', async t => {
  const home = candidateHome('candidate-local-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const config = path.join(home, '.config', 'dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(config, 'workers.json'), JSON.stringify({ workers: { assistant: { repos: [] } } }), { mode: 0o600 });
  initAsFiles(config, { publicUrl: 'http://127.0.0.1:8789', loopback: true });
  const probe = await probeCandidate(home, { node: process.execPath, enable_workspace: false, enable_t3: false }, fileURLToPath(new URL('..', import.meta.url)), {
    scratchBase: path.join(home, 'scratch'),
  });
  assert.ok(probe.catalogs.assistant.some(entry => entry.name === 'claim'));
});
