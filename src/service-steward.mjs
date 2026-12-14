import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultPath } from './paths.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { writeAtomic } from './as-files.mjs';

const safePath = /^[A-Za-z0-9_@+=:,./-]+$/;

export function stewardUnits({ home, unit, node }) {
  const name = unit.replace(/\.service$/, '');
  if (!/^dalan-[a-z0-9-]+$/.test(name)) throw new Error('invalid Dalan service unit');
  if (![home, node].every(value => path.isAbsolute(value) && safePath.test(value))) throw new Error('steward units require absolute systemd-safe paths');
  const timer = `${name}-steward.timer`;
  return { timer, files: {
    [`${name}-steward.service`]: [
      '[Unit]', 'Description=Run one Dalan steward pass', '',
      '[Service]', 'Type=oneshot',
      `ExecStart=${node} ${home}/current/bin/dalan.mjs steward tick --json`,
      `Environment=DALAN_HOME=${home}`,
      `Environment=PATH=${[path.dirname(node), '/usr/local/bin', '/usr/bin', '/bin'].join(':')}`,
      'UMask=0077', 'TimeoutStartSec=15min', 'Nice=10', '',
    ].join('\n'),
    [timer]: [
      '[Unit]', 'Description=Run the Dalan steward every five minutes', '', '[Timer]', 'OnCalendar=*:0/5',
      'RandomizedDelaySec=30', 'Persistent=true', '', '[Install]', 'WantedBy=timers.target', '',
    ].join('\n'),
  } };
}

export async function setSteward({ home, enabled }, seams = {}) {
  const platform = seams.platform ?? process.platform;
  if (platform !== 'linux') throw new Error('the steward schedule needs Linux with a systemd user manager for now; macOS is not supported yet');
  if (typeof enabled !== 'boolean') throw new Error('steward requires on or off');
  home = path.resolve(home);
  if (fs.realpathSync(home) !== home) throw new Error('service home must not use a symlink');
  const releaseLock = acquireUpdateLock(home);
  try {
    const receiptFile = path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json');
    const info = fs.lstatSync(receiptFile);
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600) throw new Error('service receipt must be a private regular file');
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'));
    if (receipt.home !== home || !receipt.unit_dir || !receipt.node) throw new Error('reinstall this service with the current Dalan release before enabling the steward schedule');
    if (!safePath.test(receipt.unit_dir) || !path.isAbsolute(receipt.unit_dir) || fs.realpathSync(receipt.unit_dir) !== receipt.unit_dir) throw new Error('service unit directory must be a real absolute directory');
    const spawn = seams.spawn ?? spawnSync;
    const run = args => {
      const result = spawn('systemctl', ['--user', ...args], { encoding: 'utf8', env: seams.env ?? process.env, timeout: 30000, maxBuffer: 1024 * 1024 });
      if (result.error || result.status !== 0) throw new Error(`systemctl ${args.join(' ')} failed: ${result.error?.message ?? result.stderr ?? result.status}`);
    };
    const { files, timer } = stewardUnits(receipt);
    // Refuse collisions before replacing either generated unit.
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(receipt.unit_dir, name);
      if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== text)) throw new Error(`${file} has different contents; refusing to replace it`);
    }
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(receipt.unit_dir, name), text, { mode: 0o644 });
    run(['daemon-reload']);
    run([enabled ? 'enable' : 'disable', '--now', timer]);
    writeAtomic(receiptFile, `${JSON.stringify({ ...receipt, steward: enabled }, null, 2)}\n`);
    return { home, steward: enabled, timer };
  } finally { releaseLock(); }
}
