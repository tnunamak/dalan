import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { defaultPath } from './paths.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { writeAtomic } from './as-files.mjs';
import { managedEntries, mergeManagedEntries } from './service-manifest.mjs';
import { setUpdateAgent } from './service-launchd.mjs';

const safePath = /^[A-Za-z0-9_@+=:,./-]+$/;
// Two 15-minute parts plus three minutes to restart the previous release.
export const UPDATE_TIMEOUT_MINUTES = 33;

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
      ...(timeoutMinutes === UPDATE_TIMEOUT_MINUTES ? [
        `ExecStopPost=/bin/sh -c 'if test -f ${home}/update-transaction.json; then systemctl --user --no-block start ${name}.service; fi'`,
      ] : []),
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

// The exact update-unit texts earlier releases generated, for the known-older upgrade in install and setAutoUpdate.
export function previousAutoUpdateFiles(options) {
  return [18, 20].map(minutes => autoUpdateUnits(options, minutes).files);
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
    // Accept only exact generated text, including both earlier time limits.
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(receipt.unit_dir, name);
      if (!fs.existsSync(file)) continue;
      const actual = fs.lstatSync(file).isFile() ? fs.readFileSync(file, 'utf8') : null;
      if (actual !== text && !previousFiles.some(older => actual === older[name])) throw new Error(`${file} has different contents; refusing to replace it`);
    }
    // Off where no timer was ever installed: there is nothing to stop, so no unit files are made for it. A timer that was on can
    // still be loaded after its files were deleted by hand, so it is stopped as well.
    if (enabled || receipt.auto_update === true || Object.keys(files).some(name => fs.existsSync(path.join(receipt.unit_dir, name)))) {
      for (const [name, text] of Object.entries(files)) {
        const file = path.join(receipt.unit_dir, name);
        if (enabled || !fs.existsSync(file)) writeAtomic(file, text, { mode: 0o644 });
      }
      if (enabled && Array.isArray(receipt.managed_entries)) {
        const fresh = managedEntries(receipt.unit_dir, Object.keys(files));
        receipt.managed_entries = mergeManagedEntries(receipt.managed_entries, fresh);
        // Even a failed reload leaves the new files on disk. Keep the old preference until enable succeeds.
        writeAtomic(receiptFile, JSON.stringify(receipt, null, 2) + '\n');
      }
      run(['daemon-reload']);
      run([enabled ? 'enable' : 'disable', '--now', timer]);
    }
    writeAtomic(receiptFile, `${JSON.stringify({ ...receipt, auto_update: enabled }, null, 2)}\n`);
    return { home, auto_update: enabled, timer };
  } finally { releaseLock(); }
}
