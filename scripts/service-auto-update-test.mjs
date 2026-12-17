import assert from 'node:assert/strict';
import { createFakeGozar } from '../src/test-support/gozar-fake.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { autoUpdateUnits, setAutoUpdate } from '../src/service-auto-update.mjs';
import { installService, serviceMain } from '../src/service.mjs';
import { defaultPath } from '../src/paths.mjs';

const scratch = fs.realpathSync(os.tmpdir());
function fixture() {
  const root = fs.mkdtempSync(path.join(scratch, 'du-'));
  const home = path.join(root, 'h'), unitDir = path.join(root, 'systemd/user');
  const config = defaultPath(home, '.config/dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.mkdirSync(unitDir, { recursive: true });
  const receipt = { schema_version: 1, home, unit: 'dalan-123', unit_dir: unitDir, node: process.execPath, repo: '/opt/dalan', auto_update: true };
  fs.writeFileSync(path.join(config, 'service-install.json'), JSON.stringify(receipt), { mode: 0o600 });
  return { root, home, unitDir, receipt, config };
}

const properties = 'Id,LoadState,ActiveState,FragmentPath,DropInPaths,UnitFileState,NeedDaemonReload';
const show = timer => ['systemctl', '--user', 'show', '--no-pager', `--property=${properties}`, timer];
const stop = timer => ['systemctl', '--user', 'disable', '--now', timer];
const receiptFile = f => path.join(f.config, 'service-install.json');
function timerObservation(timer, file, overrides = {}) {
  return {
    status: 0,
    stdout: Object.entries({
      Id: timer, LoadState: file ? 'loaded' : 'not-found', ActiveState: file ? 'active' : 'inactive',
      FragmentPath: file ?? '', DropInPaths: '', UnitFileState: file ? 'enabled' : '', NeedDaemonReload: 'no',
      ...overrides,
    }).map(([key, value]) => `${key}=${value}\n`).join(''),
  };
}
function fakeManager(calls, observation, command = () => ({ status: 0 })) {
  return (name, args) => {
    assert.equal(name, 'systemctl', 'fixture never calls another manager or updater');
    assert.equal(args[0], '--user');
    calls.push([name, ...args]);
    return args[1] === 'show' ? observation(...args.slice(-1)) : command(...args.slice(1));
  };
}

test('daily update timer runs without consent and uses the selected package', () => {
  const { files, timer } = autoUpdateUnits({ home: '/home/test/bridge', unit: 'dalan-123', node: '/usr/bin/node' });
  assert.equal(timer, 'dalan-123-update.timer');
  assert.match(files[timer], /^OnCalendar=daily$/m);
  assert.match(files[timer], /^RandomizedDelaySec=1h$/m);
  assert.match(files[timer], /^Persistent=true$/m);
  const service = files['dalan-123-update.service'];
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /ExecStart=\/usr\/bin\/node \/home\/test\/bridge\/current\/bin\/dalan.mjs service update --home \/home\/test\/bridge --json/);
  assert(!service.includes('--yes'));
  assert(!service.includes('Environment=HOME='), 'timer needs operator HOME for systemctl and npm');
});

test('absent timer requires a passive platform observation and never installs or disables units', async () => {
  const f = fixture(), calls = [];
  try {
    const { timer } = autoUpdateUnits(f.receipt);
    const result = await setAutoUpdate({ home: f.home, enabled: false }, {
      spawn: fakeManager(calls, name => timerObservation(name, null)), platform: 'linux',
    });
    assert.deepEqual(calls, [show(timer)]);
    assert.deepEqual(fs.readdirSync(f.unitDir), [], 'turning updates off does not generate either unit');
    assert.equal(result.timer_state, 'not_installed');
    assert.deepEqual(JSON.parse(fs.readFileSync(receiptFile(f), 'utf8')), { ...f.receipt, auto_update: false });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('verified timer is disabled without rewriting it or adding its missing service; opt-in still works', async () => {
  const f = fixture(), calls = [];
  try {
    const { timer, files } = autoUpdateUnits(f.receipt);
    const file = path.join(f.unitDir, timer);
    fs.writeFileSync(file, files[timer]);
    const inode = fs.statSync(file).ino, time = new Date('2001-01-01T00:00:00Z');
    fs.utimesSync(file, time, time);
    const spawn = fakeManager(calls, name => timerObservation(name, file));
    await setAutoUpdate({ home: f.home, enabled: false }, { spawn, platform: 'linux' });
    assert.equal(JSON.parse(fs.readFileSync(receiptFile(f))).auto_update, false);
    assert.deepEqual(calls, [show(timer), stop(timer)]);
    assert.deepEqual(fs.readdirSync(f.unitDir), [timer]);
    assert.equal(fs.statSync(file).ino, inode);
    assert.equal(fs.statSync(file).mtimeMs, +time);
    assert.equal(fs.readFileSync(file, 'utf8'), files[timer]);
    await setAutoUpdate({ home: f.home, enabled: true }, { spawn, platform: 'linux' });
    assert.equal(JSON.parse(fs.readFileSync(receiptFile(f))).auto_update, true);
    assert.deepEqual(calls.slice(2), [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', timer]]);
    assert(fs.existsSync(path.join(f.unitDir, 'dalan-123-update.service')));
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('foreign or unverified timer status never invokes a write command or changes the preference', async () => {
  const f = fixture(), calls = [];
  try {
    const { timer, files } = autoUpdateUnits(f.receipt);
    const file = path.join(f.unitDir, timer);
    const before = fs.readFileSync(receiptFile(f));
    const disableWith = observation => setAutoUpdate({ home: f.home, enabled: false }, {
      spawn: fakeManager(calls, observation), platform: 'linux',
    });
    fs.writeFileSync(file, 'foreign fixture unit');
    await assert.rejects(disableWith(name => timerObservation(name, file)), /ownership|different contents|not Dalan/i);
    assert.deepEqual(calls, []);
    assert.equal(fs.readFileSync(file, 'utf8'), 'foreign fixture unit');
    fs.writeFileSync(file, files[timer]);
    for (const observation of [
      name => timerObservation(name, path.join(f.root, 'different-fragment.timer')),
      name => timerObservation(name, file, { DropInPaths: 'fixture timer override' }),
      name => timerObservation(name, file, { NeedDaemonReload: 'yes' }),
      name => timerObservation(name, null),
      name => timerObservation(name, file, { Id: 'unrelated.timer' }),
    ]) {
      calls.length = 0;
      await assert.rejects(disableWith(observation), /cannot verify|unowned|ownership/i);
      assert.deepEqual(calls, [show(timer)]);
      assert.deepEqual(fs.readFileSync(receiptFile(f)), before);
      assert.equal(fs.readFileSync(file, 'utf8'), files[timer]);
    }
    fs.rmSync(file);
    for (const observation of [
      _name => ({ status: 0, stdout: '' }),
      _name => ({ status: 1, stderr: 'fixture manager unavailable' }),
      name => timerObservation(name, path.join(f.root, 'different-fragment.timer')),
      name => timerObservation(name, null, { UnitFileState: 'enabled' }),
    ]) {
      calls.length = 0;
      await assert.rejects(disableWith(observation), /cannot verify|unowned|ownership/i);
      assert.deepEqual(calls, [show(timer)]);
      assert.deepEqual(fs.readFileSync(receiptFile(f)), before);
      assert.deepEqual(fs.readdirSync(f.unitDir), []);
    }
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('an injected timer stop failure preserves the receipt and never creates the service', async () => {
  const f = fixture(), calls = [];
  try {
    const { timer, files } = autoUpdateUnits(f.receipt);
    const file = path.join(f.unitDir, timer), before = fs.readFileSync(receiptFile(f));
    fs.writeFileSync(file, files[timer]);
    const spawn = fakeManager(calls, name => timerObservation(name, file),
      command => command === 'disable' ? { status: 1, stderr: 'fixture stop failed' } : { status: 0 });
    await assert.rejects(setAutoUpdate({ home: f.home, enabled: false }, { spawn, platform: 'linux' }), /fixture stop failed/);
    assert.deepEqual(calls, [show(timer), stop(timer)]);
    assert.deepEqual(fs.readFileSync(receiptFile(f)), before);
    assert.deepEqual(fs.readdirSync(f.unitDir), [timer]);
    assert.equal(fs.readFileSync(file, 'utf8'), files[timer]);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a killed updater releases the shared preference lock', { timeout: 10000 }, async () => {
  const f = fixture();
  const module = new URL('../src/service-update-lock.mjs', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e', `import { acquireUpdateLock } from ${JSON.stringify(module)}; acquireUpdateLock(${JSON.stringify(f.home)}); console.log('locked'); setInterval(()=>{},1000);`], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise(resolve => child.once('exit', resolve));
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.stdout.once('data', resolve);
      child.once('exit', () => reject(new Error('lock holder exited before acquiring')));
    });
    await assert.rejects(setAutoUpdate({ home: f.home, enabled: false }, { spawn: () => ({ status: 0 }), platform: 'linux' }), /already running/);
    child.kill('SIGKILL'); await exited;
    const afterLock = [];
    await setAutoUpdate({ home: f.home, enabled: false }, {
      spawn: fakeManager(afterLock, name => timerObservation(name, null)), platform: 'linux',
    });
    assert.deepEqual(afterLock, [show(autoUpdateUnits(f.receipt).timer)]);
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'))).auto_update, false);
  } finally { child.kill('SIGKILL'); await exited; fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('new installs default off and retries preserve the saved update choice', async () => {
  const f = fixture();
  fs.rmSync(f.home, { recursive: true });
  const calls = [];
  const env = { ...process.env, XDG_CONFIG_HOME: path.join(f.root, 'xdg') };
  const options = { gozar: true, home: f.home, origin: 'https://bridge.example.test', port: 18789, target: '127.0.0.1:18789', workers: ['fern'] };
  const reviewed = [];
  const approvals = [];
  const fakeGozar = createFakeGozar();
  const gozar = new Proxy({}, {
    get(_target, key) {
      const fake = fakeGozar;
      if (key !== 'ensureRoute') {
        const member = fake[key];
        return typeof member === 'function' ? member.bind(fake) : member;
      }
      return async request => {
        const digest = request.approval?.consentFactsDigest;
        assert.ok(digest && reviewed.includes(digest), 'the fixture must review this exact disclosure before allocation');
        approvals.push(digest);
        return fake.ensureRoute(request);
      };
    },
  });
  const consent = async candidate => {
    assert.ok(candidate.consentFactsDigest, 'the offered route has a disclosure digest');
    reviewed.push(candidate.consentFactsDigest);
    return true;
  };
  const seams = { env, platform: 'linux', node: process.execPath, gozar, consent, spawn: (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'systemctl' && args[1] === 'show') {
      const receipt = JSON.parse(fs.readFileSync(receiptFile(f), 'utf8'));
      const timer = args.at(-1), file = path.join(receipt.unit_dir, timer);
      return timerObservation(timer, fs.existsSync(file) ? file : null);
    }
    return { status: 0, stdout: cmd === 'gozar' ? JSON.stringify({ schemaVersion: 1, route: { origin: options.origin, target: options.target, verification: { status: 'verified' } } }) : '' };
  }, waitForSocket: async () => true };
  try {
    const installed = await installService(options, seams);
    assert.equal(reviewed.length, 1, 'the initial install asks for consent');
    assert.deepEqual(approvals, reviewed, 'the initial allocation consumes the reviewed digest');
    assert.equal(installed.auto_update, false);
    assert(fs.lstatSync(path.join(f.home, 'current')).isSymbolicLink());
    const receiptFile = path.join(f.config, 'service-install.json');
    const receipt = JSON.parse(fs.readFileSync(receiptFile));
    assert.equal(receipt.auto_update, false);
    assert.equal(receipt.approved_release, JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    assert(!calls.some(call => call[2] === 'enable' && call.some(arg => arg.endsWith('-update.timer'))),
      'a fresh install must never enable the update timer');
    const retried = await installService(options, seams);
    assert.equal(retried.auto_update, false);
    assert.equal(JSON.parse(fs.readFileSync(receiptFile)).auto_update, false);
    await setAutoUpdate({ home: f.home, enabled: true }, seams);
    const optedIn = await installService(options, seams);
    assert.equal(optedIn.auto_update, true);
    assert.equal(JSON.parse(fs.readFileSync(receiptFile)).auto_update, true);
    assert(receipt.unit_dir.startsWith(f.root));
    assert(calls.some(call => call[2] === 'enable' && call.some(arg => arg.endsWith('-update.timer'))));
    const oldReceipt = { ...receipt };
    for (const key of ['repo', 'node', 'unit_dir', 'auto_update', 'managed_entries', 'manifest_schema', 'operation_id']) delete oldReceipt[key]; // a legacy receipt has no manifest
    fs.writeFileSync(path.join(f.config, 'service-install.json'), JSON.stringify(oldReceipt));
    const serviceFile = path.join(receipt.unit_dir, `${receipt.unit}.service`);
    fs.writeFileSync(serviceFile, fs.readFileSync(serviceFile, 'utf8')
      .replace(/^ExecStartPre=.*\n/m, '') // 0.6.0 and 0.6.1 units have no recovery step
      .replace(/^WorkingDirectory=.*$/m, 'WorkingDirectory=/opt/previous-dalan')
      .replace(path.join(f.home, 'current', 'src/server.mjs'), '/opt/previous-dalan/src/server.mjs'));
    const enrolled = await installService(options, seams);
    assert.equal(enrolled.auto_update, false, 'old installs enroll without changing their update preference');
    assert(JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'))).unit_dir);
    // The unit was written, but the installer died before the old process restarted.
    fs.writeFileSync(path.join(f.config, 'service-install.json'), JSON.stringify(oldReceipt));
    calls.length = 0;
    await installService(options, seams);
    assert(calls.some(call => call[0] === 'systemctl' && call[2] === 'restart'), 'enrollment resumes even when the unit already matches');
    const pending = JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json')));
    fs.writeFileSync(path.join(f.config, 'service-install.json'), JSON.stringify({ ...pending, enrollment_pending: true }));
    calls.length = 0;
    await installService(options, seams);
    assert(calls.some(call => call[0] === 'systemctl' && call[2] === 'restart'), 'committed enrollment receipt still requires pending restart');
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'))).enrollment_pending, undefined);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('CLI rejects conflicting consent/options and unsupported platform', async () => {
  await assert.rejects(serviceMain(['auto-update', 'maybe']), /on\|off|on or off/);
  await assert.rejects(serviceMain(['update', '--check', '--yes']), /--check.*--yes|--yes.*--check/);
  const f = fixture();
  try {
    await assert.rejects(setAutoUpdate({ home: f.home, enabled: true }, { platform: 'win32' }), /Linux/);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});
