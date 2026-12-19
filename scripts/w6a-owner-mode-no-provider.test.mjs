#!/usr/bin/env node
// v3 W6.3 (row W6a-27): "Split provider dependency out of the owner-managed installer: owner mode imports no provider package, reads no
// credentials, needs no provider route record." scripts/first-run-steps-test.mjs shows the installed service starts with the Gozar
// package blocked. This file adds the other two clauses on the same real path: an own-address install through the real installer, then
// the real src/server.mjs with the package blocked, a provider state folder holding a canary credential, and every file read and
// every environment lookup of the server process traced. The server must touch none of the provider's files, look up none of the
// provider's environment names, and the install leaves no provider route record.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setImmediate } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { defaultPath } from '../src/paths.mjs';
import { installService } from '../src/service.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const freePort = () => new Promise(resolve => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });
const files = dir => fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile()).map(e => path.join(e.parentPath ?? e.path, e.name));

// Loaded with --import into the server process. It reports to a log file: the path of every file-system call, and every environment name
// looked up. It changes no behaviour.
const TRACE = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const log = process.env.W6A_TRACE_LOG, append = fs.appendFileSync.bind(fs);
const note = line => { try { append(log, line + '\\n'); } catch {} };
for (const name of ['openSync', 'readFileSync', 'statSync', 'lstatSync', 'existsSync', 'readdirSync', 'accessSync', 'opendirSync', 'realpathSync', 'readlinkSync', 'createReadStream']) {
  const original = fs[name]; if (typeof original !== 'function') continue;
  fs[name] = function (target, ...rest) { if (typeof target === 'string' || target instanceof URL) note('fs ' + name + ' ' + String(target)); return original.call(this, target, ...rest); };
}
for (const name of ['open', 'readFile', 'stat', 'lstat', 'access', 'readdir', 'opendir', 'realpath']) {
  const original = fs.promises[name];
  fs.promises[name] = function (target, ...rest) { if (typeof target === 'string' || target instanceof URL) note('fs ' + name + ' ' + String(target)); return original.call(this, target, ...rest); };
}
syncBuiltinESMExports();
process.env = new Proxy(process.env, { get(target, key, receiver) { if (typeof key === 'string') note('env ' + key); return Reflect.get(target, key, receiver); },
  has(target, key) { if (typeof key === 'string') note('env ' + key); return Reflect.has(target, key); } });
`;
const BLOCK = `import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent('export async function resolve(s, c, n) { if (s === "@tnunamak/gozar") throw new Error("GOZAR_LOADED"); return n(s, c); }'));\n`;

test('an own-address install and its running service load no provider package, read no provider credential and keep no provider route record', async t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(path.join(os.homedir(), '.tmp')), 'w6a-own-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userHome = path.join(root, 'user'); fs.mkdirSync(userHome, { mode: 0o700 });
  const xdg = path.join(userHome, '.config');
  const env = { ...process.env, HOME: userHome, XDG_CONFIG_HOME: xdg };
  const home = path.join(root, 'bridge'), port = await freePort();
  const result = await installService({ home, origin: 'https://own.example.test', port, target: `127.0.0.1:${port}`, workers: ['assistant'], autoUpdate: false }, {
    env, platform: 'linux', node: '/usr/bin/node', repo, waitForSocket: async () => true, spawn: () => ({ status: 0, stdout: '', stderr: '' }),
  });
  assert.equal(result.route, null, 'the install made no provider route');

  // No provider route record anywhere in what the install wrote: not in the receipt, not as a file, not as text.
  const config = defaultPath(home, '.config/dot-bridge');
  const receipt = JSON.parse(fs.readFileSync(path.join(config, 'service-install.json'), 'utf8'));
  for (const field of ['route_handle', 'gozar_home', 'route_custody']) assert.equal(Object.hasOwn(receipt, field), false, `${field} is recorded`);
  assert.equal(receipt.route ?? null, null, 'the receipt names no route');
  // What the install wrote, not the copy of the release it installed (home/current holds the package's own files).
  const written = [...files(home), ...files(path.join(xdg, 'systemd'))].filter(f => !f.startsWith(path.join(home, 'current') + path.sep));
  assert.deepEqual(written.filter(f => /gozar|route/i.test(path.basename(f))), [], 'no route or provider file');
  for (const file of written.filter(f => fs.statSync(f).size < 1e6 && !/\.db(-wal|-shm)?$/.test(f))) assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /route_handle|route_custody|gozar_home/, file);

  // A provider state folder with a canary credential, in the places the provider would look.
  const canary = 'CANARY-PROVIDER-CREDENTIAL-8d1f';
  const stateDirs = [path.join(root, 'gozar-state'), path.join(home, '.local/state/gozar'), path.join(userHome, '.local/state/gozar')];
  for (const dir of stateDirs) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(dir, 'credentials.json'), canary, { mode: 0o600 }); }

  const blocker = path.join(root, 'block.mjs'), trace = path.join(root, 'trace.mjs'), log = path.join(root, 'trace.log');
  fs.writeFileSync(blocker, BLOCK); fs.writeFileSync(trace, TRACE); fs.writeFileSync(log, '');
  const child = spawn(process.execPath, ['--import', pathToFileURL(blocker).href, '--import', pathToFileURL(trace).href, path.join(repo, 'src/server.mjs')], { cwd: repo,
    env: { PATH: process.env.PATH, HOME: home, DALAN_AUTH_MODE: 'builtin', DALAN_GOZAR_SERVICE: '0', DALAN_BIND_HOST: '127.0.0.1', DALAN_PORT: String(port),
      GOZAR_HOME: stateDirs[0], GOZAR_TOKEN: canary, W6A_TRACE_LOG: log }, stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; });
  const closed = once(child, 'close');
  try {
    let listening = false;
    for (const deadline = Date.now() + 20_000; child.exitCode === null && !listening && Date.now() < deadline;) {
      listening = await new Promise(resolve => { const s = net.connect(port, '127.0.0.1', () => { s.destroy(); resolve(true); }); s.on('error', () => resolve(false)); });
      if (!listening) await setImmediate();
    }
    assert.equal(listening, true, `the bridge must start without the provider: ${stderr.slice(0, 500)}`);
    assert.doesNotMatch(stderr, /GOZAR_LOADED/, 'no provider package was imported');
  } finally { child.kill('SIGTERM'); await closed; }

  const lines = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
  assert.ok(lines.filter(l => l.startsWith('fs ')).length > 50, 'the trace saw the server read its own files');
  const touched = lines.filter(l => l.startsWith('fs ') && stateDirs.some(dir => l.includes(dir)));
  assert.deepEqual(touched, [], 'no provider state file or folder is read');
  // The server sweeps its whole environment (to find retired DOT_BRIDGE_ names and the like), so a provider variable is seen as often as
  // HOME is. A provider variable looked up more often than that was asked for by name: a credential read.
  const lookups = new Map();
  for (const line of lines.filter(l => l.startsWith('env '))) lookups.set(line.slice(4), (lookups.get(line.slice(4)) ?? 0) + 1);
  const sweep = lookups.get('HOME');
  assert.ok(sweep >= 1, 'the trace saw the whole-environment sweep');
  const named = [...lookups].filter(([name, count]) => /gozar/i.test(name) && name !== 'DALAN_GOZAR_SERVICE' && count > sweep);
  assert.deepEqual(named, [], 'no provider variable is looked up by name');
  assert.ok(lookups.get('DALAN_GOZAR_SERVICE') >= 1, 'the switch that turns the provider off is read');
  // The canary credential is in the process environment and in the state folders; nothing the server wrote holds it.
  for (const file of files(home).filter(f => !f.startsWith(path.join(home, 'current') + path.sep) && !stateDirs.some(dir => f.startsWith(dir + path.sep))))
  {
    // A database side file (-shm, -wal) can vanish between the listing and the read when the service closes its last connection;
    // a file that is gone holds nothing. Every file that still exists is read and checked.
    let bytes;
    try { if (fs.statSync(file).size >= 5e6) continue; bytes = fs.readFileSync(file); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    assert.ok(!bytes.includes(canary), `${file} holds the canary credential`);
  }
  assert.doesNotMatch(stderr, new RegExp(canary), 'the canary credential is not printed');
});
