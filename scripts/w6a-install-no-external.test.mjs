#!/usr/bin/env node
// W6a-31 (v3: install, repair and uninstall never modify the owner's external DNS, TLS or proxy, and private paths stay
// out of logs). `dalan service install --public-url` with an address the owner serves, the same command run again over the
// same home (the repair: it rewrites the units and the receipt), and `dalan service uninstall` run over a temp home.
// Three things are proved and each fails if the guard it names is removed:
//   1. The only programs started are the systemd user manager and loginctl, with the verbs that manage Dalan's own units.
//      A recorder stands in for every spawn, and stub DNS, TLS and proxy tools on PATH record any bypass of that seam.
//   2. Every file written or removed is inside the Dalan home, the unit directory or Dalan's own config folder.
//   3. The resource path secret appears in no printed line, no recorded command, no receipt and no unit file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { serviceMain } from '../src/service.mjs';
import { defaultPath } from '../src/paths.mjs';

// Tools that would touch the owner's DNS, TLS or proxy. Each is a stub on PATH that only records that it ran.
const FOREIGN_TOOLS = ['dig', 'nslookup', 'host', 'resolvectl', 'certbot', 'acme.sh', 'mkcert', 'openssl', 'update-ca-certificates',
  'caddy', 'nginx', 'traefik', 'haproxy', 'apachectl', 'gozar', 'curl', 'wget', 'iptables', 'nft'];
// The systemd verbs that manage Dalan's own units, and the one linger read. Nothing else may be started.
const SYSTEMCTL_VERBS = new Set(['show-environment', 'daemon-reload', 'enable', 'disable', 'restart', 'show']);

function rig(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(path.join(os.homedir(), '.tmp')), 'w6a-noext-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const userHome = path.join(root, 'user'), xdg = path.join(userHome, '.config'), unitDir = path.join(xdg, 'systemd/user');
  const home = path.join(userHome, 'dalan-home'), stubs = path.join(root, 'stubs'), record = path.join(root, 'stub-calls.txt');
  for (const dir of [userHome, xdg, unitDir, home, stubs]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const tool of FOREIGN_TOOLS) { const file = path.join(stubs, tool); fs.writeFileSync(file, `#!/bin/sh\necho "${tool} $*" >> '${record}'\n`, { mode: 0o755 }); }
  // The owner's own proxy, DNS and certificate files sit beside Dalan's. They must come through byte for byte.
  const ownerFiles = { [path.join(xdg, 'caddy/Caddyfile')]: 'owner.example.test { reverse_proxy 127.0.0.1:8799 }\n', [path.join(xdg, 'letsencrypt/owner.pem')]: 'CERT\n',
    [path.join(unitDir, 'owner-proxy.service')]: '[Service]\nExecStart=/usr/bin/caddy run\n', [path.join(userHome, 'resolv.conf')]: 'nameserver 192.0.2.53\n' };
  for (const [file, text] of Object.entries(ownerFiles)) { fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 }); fs.writeFileSync(file, text); }
  const env = { ...process.env, HOME: userHome, XDG_CONFIG_HOME: xdg, PATH: stubs };
  delete env.DALAN_HOME;
  const calls = [], lines = [];
  const spawn = (command, args, options) => { calls.push({ command, args, env: options?.env }); return { status: 0, stdout: args[1] === 'show' ? 'LoadState=not-found\nActiveState=inactive\n' : '', stderr: '' }; };
  const gozar = new Proxy({}, { get(_, name) { throw new Error(`install touched the Gozar route tool (${String(name)}) for an owner-managed address`); } });
  const snapshot = () => {
    const files = new Map();
    const walk = dir => { for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (!file.startsWith(stubs) && file !== record) files.set(file, entry.isSymbolicLink() ? 'link' : createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
    } };
    walk(root);
    return files;
  };
  // Run one `dalan service` command with every seam recording, and return what it started, printed and changed.
  async function run(argv) {
    const before = snapshot(), startedAt = calls.length, printed = [];
    const saved = { log: console.log, error: console.error, warn: console.warn };
    for (const key of Object.keys(saved)) console[key] = (...args) => printed.push(args.join(' '));
    let result;
    try {
      result = await serviceMain(argv, { env, platform: 'linux', node: '/usr/bin/node', repo: '/opt/dalan', spawn, gozar, waitForSocket: async () => true,
        confirmRouteStop: async () => { throw new Error('uninstall asked to stop a route the owner manages'); }, out: line => printed.push(line), err: line => printed.push(line) });
    } finally { Object.assign(console, saved); }
    const after = snapshot();
    const changed = [...new Set([...before.keys(), ...after.keys()])].filter(file => before.get(file) !== after.get(file));
    lines.push(...printed);
    return { result, printed, changed, started: calls.slice(startedAt) };
  }
  const install = ['install', '--accept-same-uid', '--worker', 'dot', '--home', home, '--public-url', 'https://owner.example.test', '--port', '8799', '--target', '127.0.0.1:8799'];
  return { root, home, unitDir, ownerFiles, xdg, env, record, calls, lines, run, install, uninstall: ['uninstall', '--home', home] };
}
const inside = (dir, file) => file === dir || file.startsWith(`${dir}${path.sep}`);
// Uninstall keeps the owner's data by renaming the home to a sibling `<home>.removed-<time>`.
const insideRemoved = (home, file) => file.startsWith(`${home}.removed-`);

test('W6a-31: install, repair and uninstall start only systemd and loginctl, never a DNS, TLS or proxy tool', async t => {
  const r = rig(t);
  const steps = [['install', await r.run(r.install)]];
  fs.rmSync(path.join(r.unitDir, fs.readdirSync(r.unitDir).find(name => name.endsWith('.service') && !name.includes('-update'))));
  steps.push(['repair', await r.run(r.install)]);
  steps.push(['uninstall', await r.run(r.uninstall)]);
  for (const [name, step] of steps) {
    assert.ok(step.started.length > 0, `${name} started nothing, so the recorder proves nothing`);
    for (const { command, args } of step.started) {
      const what = [command, ...args].join(' ');
      if (command === 'systemctl') { assert.equal(args[0], '--user', `${name}: ${what}`); assert.ok(SYSTEMCTL_VERBS.has(args[1]), `${name} ran an unexpected systemctl verb: ${what}`); }
      else if (command === 'loginctl') assert.deepEqual(args.slice(0, 1), ['show-user'], `${name}: ${what}`);
      else assert.fail(`${name} started ${what}, which is neither systemd nor loginctl`);
    }
  }
  const bypass = fs.existsSync(r.record) ? fs.readFileSync(r.record, 'utf8') : '';
  assert.equal(bypass, '', `a DNS, TLS or proxy tool ran outside the spawn seam:\n${bypass}`);
  assert.equal(steps[0][1].result.route_checked, false);
});

test('W6a-31: install, repair and uninstall change files only in the Dalan home, the unit folder and Dalan\'s own config folder', async t => {
  const r = rig(t);
  const own = [r.home, r.unitDir, path.join(r.xdg, 'dalan')];
  const steps = [['install', await r.run(r.install)], ['repair', await r.run(r.install)], ['uninstall', await r.run(r.uninstall)]];
  for (const [name, step] of steps) for (const file of step.changed) assert.ok(own.some(dir => inside(dir, file)) || insideRemoved(r.home, file), `${name} changed ${file}, outside the Dalan folders`);
  assert.ok(steps[0][1].changed.some(file => inside(r.unitDir, file)), 'install wrote no unit, so the check proves nothing');
  for (const [file, text] of Object.entries(r.ownerFiles)) assert.equal(fs.readFileSync(file, 'utf8'), text, `${file} was changed or removed`);
});

test('W6a-31: the resource path secret reaches no printed line, recorded command, receipt or unit file', async t => {
  const r = rig(t);
  const install = await r.run(r.install);
  const secret = /^BRIDGE_PATH_SECRET=([a-f0-9]{64})$/m.exec(fs.readFileSync(defaultPath(r.home, '.config/dot-bridge', 'env'), 'utf8'))?.[1];
  assert.ok(secret, 'the install wrote no path secret to find');
  const repair = await r.run(r.install);
  const receiptFile = defaultPath(r.home, '.config/dot-bridge', 'service-install.json');
  const receipt = fs.readFileSync(receiptFile, 'utf8');
  const units = fs.readdirSync(r.unitDir).map(name => fs.readFileSync(path.join(r.unitDir, name), 'utf8')).join('\n');
  const spoken = JSON.stringify([install.printed, repair.printed, install.result, repair.result, r.calls.map(({ command, args }) => [command, args])]);
  // The connector file is the one place the secret path lives for the owner: it is private and the output only names it.
  assert.equal(fs.statSync(path.join(r.home, 'resource-url')).mode & 0o777, 0o600);
  const uninstall = await r.run(r.uninstall);
  const everything = { printed_and_commands: spoken + JSON.stringify(uninstall.printed) + JSON.stringify(uninstall.result), receipt, units };
  for (const [where, text] of Object.entries(everything)) {
    assert.ok(!text.includes(secret), `the path secret appears in ${where}`);
    assert.ok(!/\/mcp\b/.test(text.replace(/dot-bridge\.mcp/g, '')) || !text.includes(`/${secret}`), `a private route appears in ${where}`);
  }
  assert.ok(install.printed.some(line => line.includes('(keep private): in ')), 'the output no longer points the owner to the private connector file');
});
