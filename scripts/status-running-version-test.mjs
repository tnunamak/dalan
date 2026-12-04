import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { get } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const expected = JSON.parse(await readFile(new URL('package.json', root), 'utf8')).version;
assert.equal(typeof expected, 'string');
const home = await mkdtemp(join(tmpdir(), 'dalan-version-'));
const child = spawn(process.execPath, [fileURLToPath(new URL('src/server.mjs', root))], {
  cwd: root,
  env: {
    HOME: home, USERPROFILE: home, PATH: process.env.PATH, NODE_ENV: 'test',
    DALAN_PORT: '0', DALAN_BIND_HOST: '127.0.0.1',
    DALAN_DEV_ALLOW_UNAUTHENTICATED: '1', DALAN_LEGACY_PROFILE: '1',
    DALAN_LOOPBACK_PROBE_MS: '0', DALAN_CATALOG_PROFILE: 'legacy-v46',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const ended = new Promise(resolve => child.once('close', resolve));
let errors = '';
child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4096); });
const output = createInterface({ input: child.stdout });
let deadline;
try {
  const { socketPath, port } = await new Promise((resolve, reject) => {
    let socketPath, port;
    deadline = setTimeout(() => reject(new Error('Admin socket did not start: ' + errors)), 20_000);
    child.once('error', reject);
    child.once('exit', code => reject(new Error('Server exited (' + code + '): ' + errors)));
    output.on('line', line => {
      if (line.startsWith('admin socket ')) socketPath = line.slice('admin socket '.length);
      const listener = /^MCP listening on 127\.0\.0\.1:(\d+)$/.exec(line);
      if (listener) port = Number(listener[1]);
      if (socketPath && Number.isInteger(port) && port > 0) resolve({ socketPath, port });
    });
  });
  const status = await new Promise((resolve, reject) => {
    const req = get({ socketPath, path: '/status', signal: AbortSignal.timeout(5_000) }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { body += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try {
          assert.equal(res.statusCode, 200, body);
          resolve(JSON.parse(body));
        } catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
  });
  // Discover only the credential created by this disposable child, not
  // a legacy directory name or any installed configuration.
  const config = join(home, '.config');
  const files = await readdir(config, { recursive: true, withFileTypes: true });
  const envFiles = files.filter(file => file.isFile() && file.name === 'env');
  assert.equal(envFiles.length, 1, 'one private fixture env created');
  const fixtureEnv = await readFile(join(envFiles[0].parentPath, 'env'), 'utf8');
  const pathSecret = /^BRIDGE_PATH_SECRET=([a-f0-9]{64})$/m.exec(fixtureEnv)?.[1];
  assert.ok(pathSecret, 'fixture MCP route was generated');
  const initialized = await fetch('http://127.0.0.1:' + port + '/' + pathSecret + '/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize',
      params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fixture', version: '1' } } }),
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(initialized.status, 200);
  const handshake = await initialized.json();
  assert.equal(handshake.id, 1);
  const assertVersions = (adminVersion, compatibilityVersion) => {
    assert.equal(adminVersion, expected, 'admin must report the installed package version');
    assert.equal(compatibilityVersion, '0.2.0', 'legacy initialize must report the compatibility version');
  };
  const legacyVersion = handshake.result?.serverInfo?.version;
  assertVersions(status.version, legacyVersion);
  assert.throws(() => assertVersions(legacyVersion, status.version), /installed package version/);
  assert.equal(typeof status.default_worker, 'string');
  console.log('PASS admin running package version is distinct from legacy initialize');
} finally {
  clearTimeout(deadline);
  output.close();
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 3_000);
  try { await ended; } finally { clearTimeout(force); await rm(home, { recursive: true, force: true }); }
}
