import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stewardUnits, setSteward } from '../src/service-steward.mjs';
import { stewardHealth, stewardStatus } from '../src/steward-health.mjs';
import { createFakeGozar } from '../src/test-support/gozar-fake.mjs';
import { installService, serviceMain } from '../src/service.mjs';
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
  const bin = path.join(root, 'tools');
  fs.mkdirSync(bin);
  for (const tool of ['gh', 'git']) fs.writeFileSync(path.join(bin, tool), '#!/bin/sh\n', { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  return { root, home, unitDir, receipt, config, bin, env, receiptFile: path.join(config, 'service-install.json') };
}

test('steward units run one tick every five minutes and survive restarts', () => {
  const { files, timer } = stewardUnits({ home: '/home/test/bridge', unit: 'dalan-123', node: '/usr/bin/node', toolDirs: ['/opt/gh/bin'] });
  assert.equal(timer, 'dalan-123-steward.timer');
  assert.equal(files[timer], [
    '[Unit]', 'Description=Run the Dalan steward every five minutes', '', '[Timer]', 'OnCalendar=*:0/5',
    'RandomizedDelaySec=30', 'Persistent=true', '', '[Install]', 'WantedBy=timers.target', '',
  ].join('\n'));
  assert.equal(files['dalan-123-steward.service'], [
    '[Unit]', 'Description=Run one Dalan steward pass', 'After=network-online.target', 'Wants=network-online.target', '', '[Service]', 'Type=oneshot',
    'ExecStart=/usr/bin/node /home/test/bridge/current/bin/dalan.mjs steward tick --json',
    'Environment=DALAN_HOME=/home/test/bridge',
    'Environment=PATH=/usr/bin:/opt/gh/bin:/usr/local/bin:/bin',
    'UMask=0077', 'TimeoutStartSec=15min', 'Nice=10', '',
  ].join('\n'));
  assert.throws(() => stewardUnits({ home: 'relative', unit: 'dalan-123', node: '/usr/bin/node' }), /absolute/);
  assert.throws(() => stewardUnits({ home: '/h', unit: 'evil', node: '/usr/bin/node' }), /invalid/);
});

test('on/off persist the receipt and control only the steward timer', async () => {
  const f = fixture(), calls = [];
  try {
    const spawn = (cmd, args) => { calls.push([cmd, ...args]); return { status: 0 }; };
    const on = await setSteward({ home: f.home, enabled: true }, { spawn, platform: 'linux', env: f.env });
    assert.deepEqual(on, { home: f.home, steward: true, timer: 'dalan-123-steward.timer' });
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).steward, true);
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).auto_update, true, 'other receipt fields are kept');
    assert.deepEqual(calls.map(call => call.join(' ')), ['systemctl --user daemon-reload', 'systemctl --user enable --now dalan-123-steward.timer']);
    assert(fs.existsSync(path.join(f.unitDir, 'dalan-123-steward.service')));
    assert(fs.existsSync(path.join(f.unitDir, 'dalan-123-steward.timer')));
    calls.length = 0;
    await setSteward({ home: f.home, enabled: false }, { spawn, platform: 'linux', env: f.env });
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).steward, false);
    assert(calls.some(call => call.join(' ') === 'systemctl --user disable --now dalan-123-steward.timer'));
    assert(!calls.some(call => call.includes('dalan-123.service') || call.includes('dalan-123-update.timer')), 'the bridge and the update timer are untouched');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a unit file with other contents is refused and a failed systemctl keeps the receipt', async () => {
  const f = fixture();
  try {
    fs.writeFileSync(path.join(f.unitDir, 'dalan-123-steward.timer'), 'hand edited\n');
    await assert.rejects(setSteward({ home: f.home, enabled: true }, { spawn: () => ({ status: 0 }), platform: 'linux', env: f.env }), /different contents/);
    assert.equal(fs.existsSync(path.join(f.unitDir, 'dalan-123-steward.service')), false, 'nothing is written after a refusal');
    fs.rmSync(path.join(f.unitDir, 'dalan-123-steward.timer'));
    await assert.rejects(setSteward({ home: f.home, enabled: true }, { spawn: () => ({ status: 1, stderr: 'no bus' }), platform: 'linux', env: f.env }), /no bus/);
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).steward, undefined, 'the old receipt is restored');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('CLI validates its argument and macOS is refused plainly', async () => {
  await assert.rejects(serviceMain(['steward', 'maybe']), /on\|off/);
  const f = fixture();
  try {
    await assert.rejects(setSteward({ home: f.home, enabled: true }, { platform: 'darwin', env: f.env }), /Linux with a systemd user manager/);
    const out = [];
    const result = await serviceMain(['steward', 'on', '--home', f.home, '--json'], { spawn: () => ({ status: 0 }), platform: 'linux', env: f.env, out: line => out.push(line) });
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
  let now = origin, skipped = 0;
  process.env.HOME = f.home;
  process.env.DALAN_ALERTS_FILE = path.join(f.root, 'alerts.env');
  const store = new Store(path.join(f.root, 'bridge.db'), { now: () => now });
  store.status = () => ({ counts: [], queue_classes: { pause_suspected: 0, transport_failing: 0 }, skipped_by_worker: { count: skipped, request_ids: skipped ? ['job-1'] : [] },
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
  try { await run({ pass, tick, skip: value => { skipped = value; }, stewardAlerts, sent, advance: ms => { now += ms; }, now: () => now }); }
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
      const failing = () => writePass(f, { finished_at: new Date(h.now() - MIN).toISOString(), ok: false, errors: [{ object: 'PR 7', message: 'cannot push' }, { object: 'PR 8', message: 'later' }] });
      failing(); await h.tick();
      h.advance(31 * MIN); failing(); await h.tick();
      const alerts = h.stewardAlerts();
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].message, /^steward_failing: .*PR 7: cannot push\./);
      assert(!alerts[0].message.includes('PR 8'));
    });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('steward_publication_refused names the job the steward will not publish, at once and once', async () => {
  const f = fixture({ steward: true });
  try {
    await withAlerts(f, async h => {
      writePass(f, { finished_at: new Date(h.now() - MIN).toISOString(), ok: true, refused: [{ object: 'job-nocheck-1', reason: 'check_receipt_absent' }, { object: 'bad id', reason: 'check_failed' }] });
      await h.tick();
      await h.tick();
      const alerts = h.stewardAlerts();
      assert.equal(alerts.length, 1, 'it pages at once, and once');
      assert.match(alerts[0].message, /^steward_publication_refused: the steward will not publish job job-nocheck-1: no passed owner host check is recorded for it\. Run dalan get job-nocheck-1/);
      assert(!alerts[0].message.includes('and 1 more'), 'a malformed entry is dropped, not counted');
    });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('the summary file is not trusted: a far-future time is stale, a missing ok is failing, errors are bounded', () => {
  const f = fixture({ steward: true });
  try {
    writePass(f, { finished_at: new Date(origin + 10 * MIN).toISOString() });
    const future = stewardHealth({ home: f.home, nowMs: origin });
    assert.equal(future.stale, true);
    assert.equal(future.last_pass_at, null);
    writePass(f, { finished_at: new Date(origin - 20 * MIN).toISOString(), period_seconds: 86400 });
    assert.equal(stewardHealth({ home: f.home, nowMs: origin }).stale, true, 'the period in the file is ignored');
    writePass(f, { finished_at: new Date(origin - MIN).toISOString(), ok: 'yes' });
    assert.equal(stewardHealth({ home: f.home, nowMs: origin }).failing, true);
    const many = Array.from({ length: 9 }, (_, i) => ({ object: `o${i}`, message: 'm'.repeat(1000), extra: 'x' }));
    writePass(f, { finished_at: new Date(origin - MIN).toISOString(), ok: false, errors: [...many, 'junk', null] });
    const errors = stewardHealth({ home: f.home, nowMs: origin }).errors;
    assert.equal(errors.length, 5);
    assert.deepEqual(Object.keys(errors[0]), ['object', 'message']);
    assert.equal(errors[0].message.length, 300);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('an unreadable config root cannot break the other alerts or the status document', async () => {
  const f = fixture({ steward: true });
  const config = path.join(f.home, '.local');
  fs.mkdirSync(path.join(config, 'share/dot-bridge'), { recursive: true });
  try {
    await withAlerts(f, async h => {
      h.skip(1);
      fs.chmodSync(config, 0o000);
      try {
        assert.doesNotThrow(() => stewardStatus({ home: f.home }));
        const status = stewardStatus({ home: f.home });
        assert.equal(status.enabled, false);
        assert.equal(typeof status.error, 'string');
        await h.pass();
        assert(h.sent.some(n => /^skipped_by_worker:/.test(n.message)), 'the other conditions still run');
        assert.deepEqual(h.stewardAlerts(), []);
      } finally { fs.chmodSync(config, 0o700); }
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

test('the unit PATH finds gh and git, and turning on without gh is refused', async () => {
  const f = fixture();
  try {
    await setSteward({ home: f.home, enabled: true }, { spawn: () => ({ status: 0 }), platform: 'linux', env: f.env });
    const service = fs.readFileSync(path.join(f.unitDir, 'dalan-123-steward.service'), 'utf8');
    assert.match(service, new RegExp(`^Environment=PATH=${path.dirname(process.execPath)}:${f.bin}:`, 'm'));
    const bare = fs.mkdtempSync(path.join(scratch, 'ds-bare-'));
    await assert.rejects(setSteward({ home: f.home, enabled: true }, { spawn: () => ({ status: 0 }), platform: 'linux', env: { PATH: bare } }), /gh was not found/);
    fs.rmSync(bare, { recursive: true });
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('the receipt and the timer never disagree', async () => {
  const f = fixture();
  try {
    await assert.rejects(setSteward({ home: f.home, enabled: true }, { spawn: (cmd, args) => ({ status: args.includes('enable') ? 1 : 0, stderr: 'enable failed' }), platform: 'linux', env: f.env }), /enable failed/);
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).steward, undefined);
    await setSteward({ home: f.home, enabled: true }, { spawn: () => ({ status: 0 }), platform: 'linux', env: f.env });
    await assert.rejects(setSteward({ home: f.home, enabled: false }, { spawn: () => ({ status: 1, stderr: 'disable failed' }), platform: 'linux', env: f.env }), /disable failed/);
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).steward, true, 'a failed disable leaves the receipt on');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('off works with edited units, never rewrites them, and works without gh', async () => {
  const f = fixture();
  try {
    await setSteward({ home: f.home, enabled: true }, { spawn: () => ({ status: 0 }), platform: 'linux', env: f.env });
    const timerFile = path.join(f.unitDir, 'dalan-123-steward.timer');
    fs.writeFileSync(timerFile, 'hand edited\n');
    const calls = [];
    await setSteward({ home: f.home, enabled: false }, { spawn: (cmd, args) => { calls.push(args.join(' ')); return { status: 0 }; }, platform: 'linux', env: { PATH: '/nonexistent' } });
    assert.equal(fs.readFileSync(timerFile, 'utf8'), 'hand edited\n');
    assert.deepEqual(calls, ['--user disable --now dalan-123-steward.timer']);
    assert.equal(JSON.parse(fs.readFileSync(f.receiptFile)).steward, false);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('turning on again refreshes units that this command wrote earlier, and keeps the tool directories on refresh', async () => {
  const f = fixture();
  try {
    const seams = { spawn: () => ({ status: 0 }), platform: 'linux', env: f.env };
    await setSteward({ home: f.home, enabled: true }, seams);
    const file = path.join(f.unitDir, 'dalan-123-steward.service');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(path.dirname(process.execPath), '/old/node/bin'));
    await setSteward({ home: f.home, enabled: true, refresh: true }, { ...seams, env: { PATH: '/usr/bin' } });
    const text = fs.readFileSync(file, 'utf8');
    assert(text.includes(`ExecStart=${process.execPath} `));
    assert(text.includes(f.bin), 'the earlier gh and git directory is kept when the installer PATH lacks them');
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('a reinstall that finds the steward on writes its units again and enables the timer', async () => {
  const f = fixture();
  fs.rmSync(f.home, { recursive: true });
  const calls = [];
  const env = { ...f.env, XDG_CONFIG_HOME: path.join(f.root, 'xdg') };
  const options = { home: f.home, origin: 'https://bridge.example.test', port: 18789, target: '127.0.0.1:18789', workers: ['fern'] };
  const fakeGozar = createFakeGozar();
  const reviewed = [];
  const gozar = new Proxy({}, { get(_target, key) {
    const member = fakeGozar[key];
    if (key !== 'ensureRoute') return typeof member === 'function' ? member.bind(fakeGozar) : member;
    return async request => fakeGozar.ensureRoute(request);
  } });
  const consent = async candidate => { reviewed.push(candidate.consentFactsDigest); return true; };
  const seams = { env, platform: 'linux', gozar, consent, spawn: (cmd, args) => {
    calls.push([cmd, ...args]);
    return { status: 0, stdout: cmd === 'gozar' ? JSON.stringify({ schemaVersion: 1, route: { origin: options.origin, target: options.target, verification: { status: 'verified' } } }) : '' };
  }, waitForSocket: async () => true };
  try {
    await installService(options, seams);
    const receiptFile = path.join(f.config, 'service-install.json');
    assert.equal(JSON.parse(fs.readFileSync(receiptFile)).steward, undefined);
    await installService(options, seams);
    assert(!calls.some(call => call.some(arg => String(arg).endsWith('-steward.timer'))), 'a bridge without the schedule gets no steward units');
    await setSteward({ home: f.home, enabled: true }, seams);
    const receipt = JSON.parse(fs.readFileSync(receiptFile));
    const serviceFile = path.join(receipt.unit_dir, `${receipt.unit}-steward.service`);
    fs.writeFileSync(serviceFile, fs.readFileSync(serviceFile, 'utf8').replace(/^ExecStart=\S+/m, 'ExecStart=/old/node'));
    calls.length = 0;
    await installService(options, seams);
    assert(fs.readFileSync(serviceFile, 'utf8').includes(`ExecStart=${receipt.node} `), 'the units name the current node again');
    assert(calls.some(call => call.join(' ') === `systemctl --user enable --now ${receipt.unit}-steward.timer`));
    assert.equal(JSON.parse(fs.readFileSync(receiptFile)).steward, true);
  } finally { fs.rmSync(f.root, { recursive: true, force: true }); }
});

test('steward reports an unreadable receipt as unknown without claiming disabled', () => {
  const readFile = () => { throw Object.assign(new Error('fixture I/O failure'), {code:'EIO'}); };
  assert.deepEqual(stewardStatus({ readFile }), {
    enabled:null,last_pass_at:null,age_seconds:null,ok:null,errors:[],
    state:'unknown',code:'steward_receipt_unreadable',
  });
  assert.equal(stewardStatus({ readFile:()=>'{'}).enabled,null);
  assert.equal(stewardStatus({ readFile:()=>JSON.stringify({steward:false}) }).enabled,false);
});

test('a future steward pass is not healthy evidence', () => {
  const nowMs=Date.parse('2026-12-18T10:00:00.000Z');
  const readFile=file=>file.endsWith('service-install.json')?'{"steward":true}':
    JSON.stringify({finished_at:new Date(nowMs+1000).toISOString(),ok:true});
  assert.equal(stewardHealth({nowMs,readFile}).stale,true);
  assert.equal(stewardStatus({nowMs,readFile}).last_pass_at,null);
});

test('status distinguishes configured pickup from proof and never recommends submitting during a recovery hold', async () => {
  const { statusVerdict, formatStatusSummary } = await import('../src/status-summary.mjs');
  const now=Date.parse('2026-12-18T10:00:00.000Z');
  const w={subscriptions_active:1,event_subscription:{state:'live_verified',pickup_qualification:'not_observed'}};
  const configured=statusVerdict({by_worker:{dot:w}},{now});
  assert.equal(configured.healthy,false);
  assert.deepEqual(configured.pickup_configured,['dot']);
  assert.deepEqual(configured.pickup_verified,[]);
  const future=statusVerdict({by_worker:{dot:{last_call_at:new Date(now+1000).toISOString()}}},{now});
  assert.deepEqual(future.workers_connected,[]);
  const status={by_worker:{dot:w},recovery_point:{state:'held'}};
  assert.equal(statusVerdict(status,{now}).admission,'held_recovery');
  assert.doesNotMatch(statusVerdict(status,{now}).next,/submit/);
  assert.doesNotMatch(formatStatusSummary(status,{home:'/fixture/bridge',now}).split('\n').find(line=>line.startsWith('Next:')),/submit/);
});

test('pickup status distinguishes production push projection from verified receipt evidence', async () => {
  const { workerPushStatus } = await import('../src/worker-push-status.mjs');
  const { statusVerdict } = await import('../src/status-summary.mjs');
  const now = Date.parse('2026-12-18T10:00:00.000Z');
  const at = new Date(now - 1_000).toISOString();
  const common = { eligible:1, oldestEligibleAt:at, lastPoll:at, now, routeManaged:true };
  const webhook = workerPushStatus({ ...common, liveCount:1,
    last:{ verified_at:at, last_event_2xx_at:at, state:'active' } });
  const signal = workerPushStatus({ ...common, liveCount:0, signalPoll:true });
  assert.equal(webhook.state, 'live_verified');
  assert.equal(webhook.last_callback_2xx_at, at);
  assert.equal(signal.pickup_poll.state, 'observed');
  for (const push of [webhook, signal]) {
    assert.equal(push.pickup_qualification, 'not_observed');
    assert.equal(push.pickup_qualification_reason, 'event_to_claim_receipt_unavailable');
  }
  const by_worker = {
    webhook:{ subscriptions_active:1, last_call_at:at, event_subscription:webhook },
    signal:{ subscriptions_active:0, last_call_at:at, event_subscription:signal },
  };
  const current = statusVerdict({ by_worker }, { now });
  assert.equal(current.healthy, false);
  assert.deepEqual(current.pickup_configured, ['signal','webhook']);
  assert.deepEqual(current.pickup_verified, []);
  assert.doesNotMatch(current.next, /submit/);

  // Hypothetical only: the current producer has no authenticated event-to-claim receipt.
  const hypothetical = { ...by_worker, webhook:{ ...by_worker.webhook,
    event_subscription:{ ...webhook, pickup_qualification:'verified' } } };
  const verified = statusVerdict({ by_worker:hypothetical }, { now });
  assert.equal(verified.healthy, true);
  assert.deepEqual(verified.pickup_verified, ['webhook']);
  assert.match(verified.next, /submit/);
  for (const gate of [{ paused:true }, { recovery_point:{ state:'checking' } }]) {
    const held = statusVerdict({ by_worker:hypothetical, ...gate }, { now });
    assert.equal(held.healthy, false);
    assert.doesNotMatch(held.next, /submit/);
  }
});
