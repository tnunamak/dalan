import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultPath } from './paths.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { writeAtomic } from './as-files.mjs';
import { setUpdateAgent } from './service-launchd.mjs';

const safePath = /^[A-Za-z0-9_@+=:,./-]+$/;
// systemd kills the timer's updater at this limit. The updater keeps its own deadline below it (src/service-update.mjs UPDATE_DEADLINE_MS).
// The value stays 20 min: install and auto-update refuse to replace an update unit whose text differs, so changing it would refuse every
// existing Linux install, and the update never rewrites this unit, so existing installs keep 20 min whatever a new release generates.
export const UPDATE_TIMEOUT_MINUTES = 20;

export function autoUpdateUnits({ home, unit, node }) {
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
      'UMask=0077', `TimeoutStartSec=${UPDATE_TIMEOUT_MINUTES}min`, 'Nice=19', 'IOSchedulingClass=idle', '',
    ].join('\n'),
    [timer]: [
      '[Unit]', 'Description=Daily Dalan update check', '', '[Timer]', 'OnCalendar=daily',
      'RandomizedDelaySec=1h', 'Persistent=true', '', '[Install]', 'WantedBy=timers.target', '',
    ].join('\n'),
  } };
}

export async function setAutoUpdate({ home, enabled }, seams = {}) {
  const platform = seams.platform ?? process.platform;
  if (!['linux', 'darwin'].includes(platform)) throw new Error('automatic service updates need Linux with a systemd user manager or macOS with launchd');
  if (typeof enabled !== 'boolean') throw new Error('auto-update requires on or off');
  home = path.resolve(home);
  if (fs.realpathSync(home) !== home) throw new Error('service home must not use a symlink');
  const releaseLock = acquireUpdateLock(home);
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
    // Refuse collisions before replacing either generated unit.
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(receipt.unit_dir, name);
      if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== text)) throw new Error(`${file} has different contents; refusing to replace it`);
    }
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(receipt.unit_dir, name), text, { mode: 0o644 });
    run(['daemon-reload']);
    run([enabled ? 'enable' : 'disable', '--now', timer]);
    writeAtomic(receiptFile, `${JSON.stringify({ ...receipt, auto_update: enabled }, null, 2)}\n`);
    return { home, auto_update: enabled, timer };
  } finally { releaseLock(); }
}
