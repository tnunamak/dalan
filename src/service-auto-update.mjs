import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { defaultPath } from './paths.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { writeAtomic } from './as-files.mjs';
import { setUpdateAgent } from './service-launchd.mjs';

const safePath = /^[A-Za-z0-9_@+=:,./-]+$/;
// systemd kills the timer's updater at this limit. The updater keeps its own deadline below it (src/service-update.mjs UPDATE_DEADLINE_MS:
// this limit minus the 3-minute go-back reserve). 18 min leaves a 15-minute deadline, which still covers the worst switch reserve the
// deadline gate can demand (drain cap 320 s + a control step + the switch reserve at the longest health window, 800 s in all) with
// margin for the work before the switch, so a shorter limit only bounds a hung updater sooner.
// fw90m M-503: releases before this generated 20 min. Install and auto-update recognise exactly that older generated text (computed by
// this same generator at the old timeout) and upgrade it in place; any other differing text is still refused as hand-edited.
export const UPDATE_TIMEOUT_MINUTES = 18;
export const PREVIOUS_UPDATE_TIMEOUT_MINUTES = 20;

export function autoUpdateUnits({ home, unit, node }, timeoutMinutes = UPDATE_TIMEOUT_MINUTES) {
  const name = unit.replace(/\.service$/, '');
  if (!/^dalan-[a-z0-9-]+$/.test(name)) throw new Error('invalid Dalan service unit');
  if (![home, node].every(value => path.isAbsolute(value) && safePath.test(value))) throw new Error('update units require absolute systemd-safe paths');
  const timer = `${name}-update.timer`;
  return { timer, files: {
    [`${name}-update.service`]: [
      '[Unit]', 'Description=Check and update the Dalan bridge', 'After=network-online.target', '',
      '[Service]', 'Type=oneshot',
      `ExecStart=${node} ${home}/current/bin/dalan.mjs service update --home ${home} --json`,
      `Environment=PATH=${[path.dirname(node), '/usr/local/bin', '/usr/bin', '/bin'].join(':')}`,
      'UMask=0077', `TimeoutStartSec=${timeoutMinutes}min`, 'Nice=19', 'IOSchedulingClass=idle', '',
    ].join('\n'),
    [timer]: [
      '[Unit]', 'Description=Daily Dalan update check', '', '[Timer]', 'OnCalendar=daily',
      'RandomizedDelaySec=1h', 'Persistent=true', '', '[Install]', 'WantedBy=timers.target', '',
    ].join('\n'),
  } };
}

// A manual run has no manager deadline. An unclear answer (null) must never grant a fresh budget.
// Ask about our PID, not the unit file on disk, which may differ from the loaded unit.
export function updateUnitLimit(unit, started, { platform = process.platform, invocation = process.env.INVOCATION_ID, cgroup, run = execFileSync } = {}) {
  const manual = { end: Infinity, shared: false };
  if (platform !== 'linux') return manual;
  try {
    if (!invocation) {
      const group = cgroup ?? fs.readFileSync('/proc/self/cgroup', 'utf8');
      return /\.service(?:$|\/)/m.test(group.replace(/user@\d+\.service\//g, '')) || !group.trim() ? null : manual;
    }
    if (!/^[a-f0-9]{32}$/.test(invocation)) return null;
    const bus = 'org.freedesktop.systemd1';
    const ask = (...args) => run('busctl', ['--user', ...args], { encoding: 'utf8', timeout: 3000, maxBuffer: 4096 }).trim();
    const object = ask('call', bus, '/org/freedesktop/systemd1', bus + '.Manager', 'GetUnitByPID', 'u', String(process.pid))
      .match(/^o "(\/org\/freedesktop\/systemd1\/unit\/\w+)"$/)?.[1];
    if (!object) return null;
    const read = (type, ...fields) => ask('get-property', bus, object, bus + '.' + type, ...fields).split('\n');
    const [id, state, token, start] = read('Unit', 'Id', 'ActiveState', 'InvocationID', 'InactiveExitTimestampMonotonic');
    const [pid, type, timeout] = read('Service', 'MainPID', 'Type', 'TimeoutStartUSec');
    const name = unit.replace(/\.service$/, '') + '-update.service';
    if (id !== `s "${name}"` || state !== 's "activating"' || pid !== 'u ' + process.pid || type !== 's "oneshot"' ||
        token !== 'ay 16 ' + [...Buffer.from(invocation, 'hex')].join(' ')) return null;
    const usec = value => Number(value.match(/^t (\d+)$/)?.[1]);
    const since = usec(start), duration = usec(timeout);
    if (!Number.isSafeInteger(since + duration) || since <= 0 || since > started * 1000 || duration <= 0) return null;
    return { end: Math.floor((since + duration) / 1000), shared: duration <= 20 * 60e6 };
  } catch { return null; }
}

// The exact update-unit texts the previous release generated, for the known-older upgrade in install and setAutoUpdate.
export function previousAutoUpdateFiles(options) {
  return autoUpdateUnits(options, PREVIOUS_UPDATE_TIMEOUT_MINUTES).files;
}

export async function setAutoUpdate({ home, enabled }, seams = {}) {
  const platform = seams.platform ?? process.platform;
  if (!['linux', 'darwin'].includes(platform)) throw new Error('automatic service updates need Linux with a systemd user manager or macOS with launchd');
  if (typeof enabled !== 'boolean') throw new Error('auto-update requires on or off');
  home = path.resolve(home);
  if (fs.realpathSync(home) !== home) throw new Error('service home must not use a symlink');
  // `updateLockHeld`: the caller (uninstall) already holds this home's update lock for its whole run; taking it again would find it busy.
  const releaseLock = seams.updateLockHeld ? () => {} : acquireUpdateLock(home);
  try {
    const config = defaultPath(home, '.config/dot-bridge');
    const receiptFile = path.join(config, 'service-install.json');
    const info = fs.lstatSync(receiptFile);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600) throw new Error('service receipt must be a private regular file');
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    if (receipt.home !== home || !receipt.unit_dir || !receipt.node) throw new Error('reinstall this service with the current Dalan release before enabling automatic updates');
    if (!safePath.test(receipt.unit_dir) || !path.isAbsolute(receipt.unit_dir) || fs.realpathSync(receipt.unit_dir) !== receipt.unit_dir) throw new Error('service unit directory must be a real absolute directory');
    if (platform === 'darwin') {
      const agent = setUpdateAgent({ receipt, home, node: receipt.node, enabled }, seams.launchd ?? {});
      writeAtomic(receiptFile, `${JSON.stringify({ ...receipt, auto_update: enabled }, null, 2)}\n`);
      return { home, auto_update: enabled, timer: agent.timer };
    }
    const spawn = seams.spawn ?? spawnSync;
    const run = args => {
      const result = spawn('systemctl', ['--user', ...args], { encoding: 'utf8', env: seams.env ?? process.env, timeout: 30000, maxBuffer: 1024 * 1024 });
      if (result.error || result.status !== 0) throw new Error(`systemctl ${args.join(' ')} failed: ${result.error?.message ?? result.stderr ?? result.status}`);
    };
    const { files, timer } = autoUpdateUnits(receipt);
    const previousFiles = previousAutoUpdateFiles(receipt);
    // Refuse collisions before replacing either generated unit. The one exception is the exact unit text the previous
    // release generated (M-503): it is upgraded in place below, never treated as a hand edit.
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(receipt.unit_dir, name);
      if (!fs.existsSync(file)) continue;
      const actual = fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null;
      if (actual !== text && actual !== previousFiles[name]) throw new Error(`${file} has different contents; refusing to replace it`);
    }
    // Off where no timer was ever installed: there is nothing to stop, so no unit files are made for it. A timer that was on can
    // still be loaded after its files were deleted by hand, so it is stopped as well.
    if (enabled || receipt.auto_update === true || Object.keys(files).some(name => fs.existsSync(path.join(receipt.unit_dir, name)))) {
      for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(receipt.unit_dir, name), text, { mode: 0o644 });
      run(['daemon-reload']);
      run([enabled ? 'enable' : 'disable', '--now', timer]);
    }
    writeAtomic(receiptFile, `${JSON.stringify({ ...receipt, auto_update: enabled }, null, 2)}\n`);
    return { home, auto_update: enabled, timer };
  } finally { releaseLock(); }
}
