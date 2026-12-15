// A real bridge's /service-check reply carries the schema, issuer and workspace identity the updater compares after a switch.
// This starts the real server on a scratch home, reads the reply through the real probeService, and feeds it to the real cutoverMismatch.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultPath } from '../src/paths.mjs';
import { initAsFiles } from '../src/as-files.mjs';
import { issuerGeneration } from '../src/restore-witness.mjs';
import { SUPPORTED_SCHEMA_VERSION } from '../src/store.mjs';
import { probeService } from '../src/service-update-runtime.mjs';
import { cutoverMismatch } from '../src/service-update.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const base = process.env.TMPDIR ?? path.join(os.homedir(), '.tmp');
fs.mkdirSync(base, { recursive: true });

async function withServer(workspace, fn) {
  const home = fs.mkdtempSync(path.join(base, 'sci-'));
  const configDir = defaultPath(home, '.config/dot-bridge');
  fs.mkdirSync(configDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(defaultPath(home, '.local/share/dot-bridge'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(configDir, 'workers.json'), JSON.stringify({ workers: { fixture: { repos: [] } } }), { mode: 0o600 });
  initAsFiles(configDir, { publicUrl: 'https://dalan.example.test' });
  fs.writeFileSync(path.join(configDir, 'operator.key'), 'service-check-identity-key\n', { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, NODE_ENV: 'production', HOME: home, DALAN_HOME: home, DALAN_AUTH_MODE: 'builtin',
    DALAN_BIND_HOST: '127.0.0.1', DALAN_PORT: '0', DALAN_ENABLE_WORKSPACE: workspace ? '1' : '0', DALAN_ENABLE_T3_TOOLS: '0',
  };
  const child = spawn(process.execPath, [path.join(repo, 'src/server.mjs')], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', c => { out += c; }); child.stderr.on('data', c => { out += c; });
  try {
    for (let i = 0; i < 200 && !/MCP listening/.test(out); i++) {
      if (child.exitCode !== null) throw new Error(`server exited: ${out.slice(-800)}`);
      await new Promise(r => setTimeout(r, 100));
    }
    assert.match(out, /MCP listening/, `server did not start: ${out.slice(-800)}`);
    let live;
    for (let i = 0; i < 100 && !live; i++) {
      try { live = await probeService(home, { repo }); } catch (e) { if (i === 99) throw e; await new Promise(r => setTimeout(r, 100)); }
    }
    await fn({ live, configDir });
  } finally {
    const closed = new Promise(r => child.once('close', r));
    if (child.exitCode === null) child.kill('SIGTERM');
    await Promise.race([closed, new Promise(r => setTimeout(r, 5000))]);
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await closed; }
    fs.rmSync(home, { recursive: true, force: true });
  }
}

for (const workspace of [true, false]) {
  await withServer(workspace, ({ live, configDir }) => {
    const issuer = issuerGeneration(configDir);
    assert.equal(typeof issuer, 'string', 'the scratch home has an issuer key');
    assert.equal(live.schema_version, SUPPORTED_SCHEMA_VERSION);
    assert.equal(live.issuer_generation, issuer);
    assert.equal(live.enable_workspace, workspace, `workspace ${workspace ? 'on' : 'off'} is reported`);
    const promised = { schemaTo: SUPPORTED_SCHEMA_VERSION, issuer, workspace };
    assert.equal(cutoverMismatch(live, promised), null, 'matching identity gives no mismatch');
    assert.equal(cutoverMismatch(live, { ...promised, issuer: `${issuer}-old` })[0], 'candidate_issuer_mismatch');
    assert.equal(cutoverMismatch(live, { ...promised, schemaTo: SUPPORTED_SCHEMA_VERSION - 1 })[0], 'candidate_schema_mismatch');
    assert.equal(cutoverMismatch(live, { ...promised, workspace: !workspace })[0], 'candidate_workspace_mismatch');
  });
}
console.log('service-check-identity: ok');
