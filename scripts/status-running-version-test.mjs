import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
    DALAN_LOOPBACK_PROBE_MS: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
const ended = new Promise(resolve => child.once('close', resolve));
let errors = '';
child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-4096); });
const output = createInterface({ input: child.stdout });
let deadline;
try {
  const socketPath = await new Promise((resolve, reject) => {
    deadline = setTimeout(() => reject(new Error('Admin socket did not start: ' + errors)), 20_000);
    child.once('error', reject);
    child.once('exit', code => reject(new Error('Server exited (' + code + '): ' + errors)));
    output.on('line', line => {
      if (line.startsWith('admin socket ')) resolve(line.slice('admin socket '.length));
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
  assert.equal(status.version, expected);
  assert.equal(typeof status.default_worker, 'string');
  console.log('PASS admin status reports its running package version');
} finally {
  clearTimeout(deadline);
  output.close();
  child.kill('SIGTERM');
  const force = setTimeout(() => child.kill('SIGKILL'), 3_000);
  try { await ended; } finally { clearTimeout(force); await rm(home, { recursive: true, force: true }); }
}
