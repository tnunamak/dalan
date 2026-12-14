import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stewardUnits, setSteward } from '../src/service-steward.mjs';
import { stewardStatus } from '../src/steward-health.mjs';
import { serviceMain } from '../src/service.mjs';
import { checkAlerts } from '../src/alerts.mjs';
import { Store } from '../src/store.mjs';
import { defaultPath } from '../src/paths.mjs';

const scratch = path.join(os.homedir(), '.tmp');
fs.mkdirSync(scratch, { recursive: true });
function fixture(extra = {}) {
  const root = fs.mkdtempSync(path.join(scratch, 'ds-'));
  const home = path.join(root, 'h'), unitDir = path.join(root, 'systemd/user');
  const config = defaultPath(home, '.config/dot-bridge');
  fs.mkdirSync(config, { recursive: true, mode: 0o700 });
  fs.mkdirSync(unitDir, { recursive: true });
  const receipt = { schema_version: 1, home, unit: 'dalan-123', unit_dir: unitDir, node: process.execPath, repo: '/opt/dalan', auto_update: true, ...extra };
  fs.writeFileSync(path.join(config, 'service-install.json'), JSON.stringify(receipt), { mode: 0o600 });
  return { root, home, unitDir, receipt, config, receiptFile: path.join(config, 'service-install.json') };
}

test('steward units run one tick every five minutes and survive restarts', () => {
  const { files, timer } = stewardUnits({ home: '/home/test/bridge', unit: 'dalan-123', node: '/usr/bin/node' });
  assert.equal(timer, 'dalan-123-steward.timer');
  assert.equal(files[timer], [
    '[Unit]', 'Description=Run the Dalan steward every five minutes', '', '[Timer]', 'OnCalendar=*:0/5',
    'RandomizedDelaySec=30', 'Persistent=true', '', '[Install]', 'WantedBy=timers.target', '',
  ].join('\n'));
  assert.equal(files['dalan-123-steward.service'], [
    '[Unit]', 'Description=Run one Dalan steward pass', '', '[Service]', 'Type=oneshot',
    'ExecStart=/usr/bin/node /home/test/bridge/current/bin/dalan.mjs steward tick --json',
    'Environment=DALAN_HOME=/home/test/bridge',
    'Environment=PATH=/usr/bin:/usr/local/bin:/usr/bin:/bin',
    'UMask=0077', 'TimeoutStartSec=15min', 'Nice=10', '',
  ].join('\n'));
  assert.throws(() => stewardUnits({ home: 'relative', unit: 'dalan-123', node: '/usr/bin/node' }), /absolute/);
  assert.throws(() => stewardUnits({ home: '/h', unit: 'evil', node: '/usr/bin/node' }), /invalid/);
});

test('on/off persist the receipt and control only the steward timer', async () => {
  const f = fixture(), calls = [];
  try {
    const spawn = (cmd, args) => { calls.push([cmd, ...args]); return { status: 0 }; };
    const on = await setSteward({ home: f.home, enabled: true }, { spawn, platform: 'linux' });
    assert.deepEqual(on, { home: f.home, steward: true, timer: 'dalan-123-steward.timer' });
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).steward, true);
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).auto_update, true, 'other receipt fields are kept');
    assert.deepEqual(calls.map(call => call.join(' ')), ['systemctl --user daemon-reload', 'systemctl --user enable --now dalan-123-steward.timer']);
    assert(fs.existsSync(path.join(f.unitDir, 'dalan-123-steward.service')));
    assert(fs.existsSync(path.join(f.unitDir, 'dalan-123-steward.timer')));
    calls.length = 0;
    await setSteward({ home: f.home, enabled: false }, { spawn, platform: 'linux' });
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).steward, false);
    assert(calls.some(call => call.join(' ') === 'systemctl --user disable --now dalan-123-steward.timer'));
    assert(!calls.some(call => call.includes('dalan-123.service') || call.includes('dalan-123-update.timer')), 'the bridge and the update timer are untouched');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a unit file with other contents is refused and a failed systemctl keeps the receipt', async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.unitDir, 'dalan-123-steward.timer'), 'hand edited\n');
    await assert.rejects(setSteward({ home: f.home, enabled: true }, { spawn: () => ({ status: 0 }), platform: 'linux' }), /different contents/);
    assert.equal(fs.existsSync(path.join(f.unitDir, 'dalan-123-steward.service')), false, 'nothing is written after a refusal');
    fs.rmSync(path.join(f.unitDir, 'dalan-123-steward.timer'));
    await assert.rejects(setSteward({ home: f.home, enabled: true }, { spawn: () => ({ status: 1, stderr: 'no bus' }), platform: 'linux' }), /no bus/);
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).steward, undefined);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('CLI validates its argument and macOS is refused plainly', async () => {
  await assert.rejects(serviceMain(['steward', 'maybe']), /on\|off/);
  const f = fixture();
  try {
    await assert.rejects(setSteward({ home: f.home, enabled: true }, { platform: 'darwin' }), /Linux with a systemd user manager/);
    const out = [];
    const result = await serviceMain(['steward', 'on', '--home', f.home, '--json'], { spawn: () => ({ status: 0 }), platform: 'linux', out: line => out.push(line) });
    assert.equal(result.steward, true);
    assert.equal(JSON.parse(out[0]).timer, 'dalan-123-steward.timer');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

// Health: the bridge reads the install receipt and the last-pass summary with HOME set to the bridge home.
const MIN = 60_000, origin = Date.parse('2026-12-14T12:00:00Z');
function writePass(f, pass) {
  const dir = path.join(defaultPath(f.home, '.local/share/dot-bridge'), 'steward');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'last-pass.json'), JSON.stringify({ schema_version: 1, started_at: new Date(origin).toISOString(), version: 'x', policy_sha256: 'x', ok: true, period_seconds: 300, counts: {}, errors: [], ...pass }));
}
async function withAlerts(f, run) {
  const originalHome = process.env.HOME, originalAlerts = process.env.DALAN_ALERTS_FILE;
  let now = origin;
  process.env.HOME = f.home;
  process.env.DALAN_ALERTS_FILE = path.join(f.root, 'alerts.env');
  const store = new Store(path.join(f.root, 'bridge.db'), { now: () => now });
  store.status = () => ({ counts: [], queue_classes: { pause_suspected: 0, transport_failing: 0 }, skipped_by_worker: { count: 0, request_ids: [] },
    claimed_outer_count: 0, max_claimed_outer_assignments: 2, subscription: { expires_at: null, auth_failures: 0 }, subscriptions_active: 1,
    stale_claims: { count: 0, max_idle_ms: 0 }, unclaimed_after_reannounce: { count: 0, oldest_age_ms: 0 }, worker_silence_ms: 0 });
  store.overEstimate = () => [];
  store.denialNotes = () => ({ matches: [] });
  store.ackDenialNotes = () => {};
  const sent = [];
  // An episode pages once it has lasted 30 minutes; check at the start, then again after it.
  const tick = () => checkAlerts(store, () => {}, { alert: async (title, message, key) => { sent.push({ title, message, key }); return true; } });
  const pass = async () => { await tick(); now += 31 * MIN; await tick(); };
  const stewardAlerts = () => sent.filter(n => /^steward_/.test(n.message));
  try { await run({ pass, tick, stewardAlerts, sent, advance: ms => { now += ms; }, now: () => now }); }
  finally {
    store.db.close();
    if (originalHome === undefined) delete process.env.HOME; else process.env.HOME = originalHome;
    if (originalAlerts === undefined) delete process.env.DALAN_ALERTS_FILE; else process.env.DALAN_ALERTS_FILE = originalAlerts;
  }
}

test('steward status reports disabled, fresh, stale and failing passes', () => {
  const f = fixture();
  try {
    assert.deepEqual(stewardStatus({ home: f.home, nowMs: origin }), { enabled: false, last_pass_at: null, age_seconds: null, ok: null, errors: [] });
    fs.writeFileSync(f.receiptFile, JSON.stringify({ ...f.receipt, steward: true }), { mode: 0o600 });
    assert.deepEqual(stewardStatus({ home: f.home, nowMs: origin }), { enabled: true, last_pass_at: null, age_seconds: null, ok: null, errors: [] });
    writePass(f, { finished_at: new Date(origin - 2 * MIN).toISOString() });
    assert.deepEqual(stewardStatus({ home: f.home, nowMs: origin }), { enabled: true, last_pass_at: new Date(origin - 2 * MIN).toISOString(), age_seconds: 120, ok: true, errors: [] });
    writePass(f, { finished_at: new Date(origin - 2 * MIN).toISOString(), ok: false, errors: [{ object: 'PR 7', message: 'cannot push' }] });
    assert.equal(stewardStatus({ home: f.home, nowMs: origin }).ok, false);
    fs.writeFileSync(path.join(defaultPath(f.home, '.local/share/dot-bridge'), 'steward', 'last-pass.json'), '{not json');
    assert.equal(stewardStatus({ home: f.home, nowMs: origin }).last_pass_at, null, 'an unreadable summary counts as no pass');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('steward_stale pages when the last pass is old', async () => {
  const f = fixture({ steward: true });
  try {
    await withAlerts(f, async h => {
      writePass(f, { finished_at: new Date(origin - 20 * MIN).toISOString() });
      await h.pass();
      const [alert] = h.stewardAlerts();
      assert.match(alert.message, /^steward_stale: .*systemctl --user status dalan-123-steward\.timer.*dalan steward status/);
      assert.equal(h.stewardAlerts().length, 1);
      await h.pass();
      assert.equal(h.stewardAlerts().length, 1, 'one page per episode');
    });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('steward_stale pages when no pass was ever written', async () => {
  const f = fixture({ steward: true });
  try {
    await withAlerts(f, async h => {
      await h.pass();
      assert.match(h.stewardAlerts()[0].message, /^steward_stale: .*no pass has finished yet/);
    });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('steward_failing names the first error', async () => {
  const f = fixture({ steward: true });
  try {
    await withAlerts(f, async h => {
      const finished = () => new Date(h.now() + 25 * MIN).toISOString();
      writePass(f, { finished_at: finished(), ok: false, errors: [{ object: 'PR 7', message: 'cannot push' }, { object: 'PR 8', message: 'later' }] });
      await h.tick();
      h.advance(31 * MIN);
      writePass(f, { finished_at: new Date(h.now() - MIN).toISOString(), ok: false, errors: [{ object: 'PR 7', message: 'cannot push' }, { object: 'PR 8', message: 'later' }] });
      await h.tick();
      const alerts = h.stewardAlerts();
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].message, /^steward_failing: .*PR 7: cannot push\./);
      assert(!alerts[0].message.includes('PR 8'));
    });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('the steward alerts stay quiet when it is off or its last pass is fresh and clean', async () => {
  const off = fixture();
  const on = fixture({ steward: true });
  try {
    await withAlerts(off, async h => { await h.pass(); assert.deepEqual(h.stewardAlerts(), []); });
    await withAlerts(on, async h => {
      const fresh = () => writePass(on, { finished_at: new Date(h.now() - MIN).toISOString() });
      fresh(); await h.tick();
      h.advance(31 * MIN); fresh(); await h.tick();
      assert.deepEqual(h.stewardAlerts(), []);
    });
  } finally { fs.rmSync(off.root, { recursive: true, force: true }); fs.rmSync(on.root, { recursive: true, force: true }); }
});
