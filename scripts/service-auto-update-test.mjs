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

test('daily update timer runs without consent and uses the selected package', () => {
  const { files, timer } = autoUpdateUnits({ home: '/home/test/bridge', unit: 'dalan-123', node: '/usr/bin/node' });
  assert.equal(timer, 'dalan-123-update.timer');
  assert.match(files[timer], /^OnCalendar=daily$/m);
  assert.match(files[timer], /^RandomizedDelaySec=1h$/m);
  assert.match(files[timer], /^Persistent=true$/m);
  const service = files['dalan-123-update.service'];
  assert.match(service, /^Type=oneshot$/m);
  assert.match(service, /^TimeoutStartSec=33min$/m, 'the timer covers preparation, switch and recovery');
  assert.match(service, /ExecStart=\/usr\/bin\/node \/home\/test\/bridge\/current\/bin\/dalan.mjs service update --home \/home\/test\/bridge --json/);
  assert(!service.includes('--yes'));
  assert(!service.includes('Environment=HOME='), 'timer needs operator HOME for systemctl and npm');
});

test('on/off persist the preference and control only this timer', async () => {
  const f = fixture(), calls = [];
  try {
    const spawn = (cmd, args) => { calls.push([cmd, ...args]); return { status: 0 }; };
    const receipt = path.join(f.config, 'service-install.json');
    fs.writeFileSync(receipt, JSON.stringify({ ...JSON.parse(fs.readFileSync(receipt, 'utf8')), auto_update: false }));
    await setAutoUpdate({ home: f.home, enabled: false }, { spawn, platform: 'linux' });
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'))).auto_update, false);
    assert.deepEqual([fs.readdirSync(f.unitDir), calls], [[], []], 'off without an installed timer makes no files and asks systemd nothing');
    await setAutoUpdate({ home: f.home, enabled: true }, { spawn, platform: 'linux' });
    await setAutoUpdate({ home: f.home, enabled: false }, { spawn, platform: 'linux' });
    assert(calls.some(call => call.join(' ') === 'systemctl --user disable --now dalan-123-update.timer'));
    await setAutoUpdate({ home: f.home, enabled: true }, { spawn, platform: 'linux' });
    for (const name of fs.readdirSync(f.unitDir)) fs.unlinkSync(path.join(f.unitDir, name));
    calls.length = 0;
    await setAutoUpdate({ home: f.home, enabled: false }, { spawn, platform: 'linux' });
    assert(calls.some(call => call.join(' ') === 'systemctl --user disable --now dalan-123-update.timer'), 'a loaded timer is stopped although its files are gone');
    await setAutoUpdate({ home: f.home, enabled: true }, { spawn, platform: 'linux' });
    assert.equal(JSON.parse(fs.readFileSync(path.join(f.config, 'service-install.json'))).auto_update, true);
    assert(calls.some(call => call.join(' ') === 'systemctl --user enable --now dalan-123-update.timer'));
    assert(!calls.some(call => call.includes('dalan-123.service')), 'preference changes do not restart bridge');
    assert(fs.existsSync(path.join(f.unitDir, 'dalan-123-update.timer')));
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
    await setAutoUpdate({ home: f.home, enabled: false }, { spawn: () => ({ status: 0 }), platform: 'linux' });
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
    assert.equal(receipt.approved_release, undefined, 'approved_release is not recorded');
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
    // M-503: an existing install still carries the previous release's update unit (TimeoutStartSec=20min, manifest
    // recorded against that text, here dropped to a legacy receipt). Reinstall upgrades exactly that text in place
    // instead of refusing it; any other differing text is still refused and left untouched.
    const updateFile = path.join(receipt.unit_dir, `${receipt.unit}-update.service`);
    const legacyReceipt = JSON.parse(fs.readFileSync(receiptFile));
    for (const key of ['managed_entries', 'manifest_schema', 'operation_id']) delete legacyReceipt[key];
    fs.writeFileSync(receiptFile, JSON.stringify(legacyReceipt));
    fs.writeFileSync(updateFile, fs.readFileSync(updateFile, 'utf8').replace(/^ExecStopPost=.*\n/m, '').replace(/^TimeoutStartSec=\d+min$/m, 'TimeoutStartSec=20min'));
    await installService(options, seams);
    assert.match(fs.readFileSync(updateFile, 'utf8'), /^TimeoutStartSec=33min$/m, 'install upgrades the known older update unit in place');
    const editedReceipt = JSON.parse(fs.readFileSync(receiptFile));
    for (const key of ['managed_entries', 'manifest_schema', 'operation_id']) delete editedReceipt[key];
    fs.writeFileSync(receiptFile, JSON.stringify(editedReceipt));
    const handEdited = fs.readFileSync(updateFile, 'utf8').replace(/^ExecStopPost=.*\n/m, '').replace('TimeoutStartSec=33min', 'TimeoutStartSec=18min').replace('Nice=19', 'Nice=10');
    fs.writeFileSync(updateFile, handEdited);
    await assert.rejects(installService(options, seams), /different contents; refusing to overwrite/);
    assert.equal(fs.readFileSync(updateFile, 'utf8'), handEdited, 'a hand-edited older unit is refused and left untouched');
    fs.writeFileSync(updateFile, handEdited.replace('Nice=10', 'Nice=19'));
    await installService(options, seams);
    assert.match(fs.readFileSync(updateFile, 'utf8'), /^TimeoutStartSec=33min$/m);
    const oldReceipt = { ...receipt };
    for (const key of ['repo', 'node', 'unit_dir', 'auto_update', 'managed_entries', 'manifest_schema', 'operation_id']) delete oldReceipt[key]; // a legacy receipt has no manifest
    fs.writeFileSync(path.join(f.config, 'service-install.json'), JSON.stringify(oldReceipt));
    const serviceFile = path.join(receipt.unit_dir, `${receipt.unit}.service`);
    fs.writeFileSync(serviceFile, fs.readFileSync(serviceFile, 'utf8')
      .replace(/^ExecCondition=.*\n/m, '') // 0.6.0 and 0.6.1 units have no recovery step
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

// fw90m M-503: toggling auto-update on an existing Linux install recognises the exact update unit the previous
// release generated (TimeoutStartSec=20min) and upgrades it; any other differing text is still refused.
test('auto-update upgrades the known older update unit and refuses other differing text', async () => {
  const f = fixture(), calls = [];
  try {
    const spawn = (cmd, args) => { calls.push([cmd, ...args]); return { status: 0 }; };
    const { files } = autoUpdateUnits(f.receipt);
    const updateFile = path.join(f.unitDir, 'dalan-123-update.service');
    const older = files['dalan-123-update.service'].replace(/^ExecStopPost=.*\n/m, '').replace(/^TimeoutStartSec=\d+min$/m, 'TimeoutStartSec=20min');
    fs.writeFileSync(updateFile, older);
    fs.writeFileSync(path.join(f.unitDir, 'dalan-123-update.timer'), files['dalan-123-update.timer']);
    await setAutoUpdate({ home: f.home, enabled: true }, { spawn, platform: 'linux' });
    assert.equal(fs.readFileSync(updateFile, 'utf8'), files['dalan-123-update.service'], 'the known older unit is upgraded in place');
    assert.match(fs.readFileSync(updateFile, 'utf8'), /^TimeoutStartSec=33min$/m);
    const handEdited = older.replace('Nice=19', 'Nice=10');
    fs.writeFileSync(updateFile, handEdited);
    await assert.rejects(setAutoUpdate({ home: f.home, enabled: true }, { spawn, platform: 'linux' }), /different contents; refusing to replace/);
    assert.equal(fs.readFileSync(updateFile, 'utf8'), handEdited, 'a hand-edited older unit is refused and left untouched');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

// fw-deploy-2 M-023: systemd kills the updater at the unit's TimeoutStartSec. The updater's own deadline, plus the time to go back from a stopped but
// unswitched service, must fit below it, so the limit can never fall after the switch.
test('the updater deadline and a return to the old release fit inside the timer limit', async () => {
  const update = await import('../src/service-update.mjs');
  const service = autoUpdateUnits({ home: '/home/test/bridge', unit: 'dalan-123', node: '/usr/bin/node' }).files['dalan-123-update.service'];
  const limitMs = Number(service.match(/^TimeoutStartSec=(\d+)min$/m)?.[1]) * 60_000;
  assert.ok(Number.isSafeInteger(update.UPDATE_DEADLINE_MS) && Number.isSafeInteger(update.GO_BACK_RESERVE_MS), 'the updater exports its deadline and go-back reserve');
  assert.equal(2 * update.UPDATE_DEADLINE_MS + update.GO_BACK_RESERVE_MS, limitMs);
});
