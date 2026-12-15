import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultPath } from './paths.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { writeAtomic } from './as-files.mjs';

const safePath = /^[A-Za-z0-9_@+=:,./-]+$/;

export function stewardUnits({ home, unit, node, toolDirs = [] }) {
  const name = unit.replace(/\.service$/, '');
  if (!/^dalan-[a-z0-9-]+$/.test(name)) throw new Error('invalid Dalan service unit');
  if (![home, node, ...toolDirs].every(value => path.isAbsolute(value) && safePath.test(value))) throw new Error('steward units require absolute systemd-safe paths');
  const timer = `${name}-steward.timer`;
  return { timer, files: {
    [`${name}-steward.service`]: [
      '[Unit]', 'Description=Run one Dalan steward pass', 'After=network-online.target', 'Wants=network-online.target', '',
      '[Service]', 'Type=oneshot',
      `ExecStart=${node} ${home}/current/bin/dalan.mjs steward tick --json`,
      `Environment=DALAN_HOME=${home}`,
      `Environment=PATH=${[...new Set([path.dirname(node), ...toolDirs, '/usr/local/bin', '/usr/bin', '/bin'])].join(':')}`,
      'UMask=0077', 'TimeoutStartSec=15min', 'Nice=10', '',
    ].join('\n'),
    [timer]: [
      '[Unit]', 'Description=Run the Dalan steward every five minutes', '', '[Timer]', 'OnCalendar=*:0/5',
      'RandomizedDelaySec=30', 'Persistent=true', '', '[Install]', 'WantedBy=timers.target', '',
    ].join('\n'),
  } };
}

// The directory that holds an executable, searched along a PATH string.
function findOnPath(name, searchPath) {
  for (const dir of String(searchPath ?? '').split(':')) {
    if (!dir || !path.isAbsolute(dir)) continue;
    try { fs.accessSync(path.join(dir, name), fs.constants.X_OK); return path.resolve(dir); } catch { /* keep looking */ }
  }
  return null;
}

// The steward unit's own PATH line, so a refresh can keep the tool directories found when it was turned on.
function savedToolDirs(file, node) {
  try {
    const line = /^Environment=PATH=(.*)$/m.exec(fs.readFileSync(file, 'utf8'))?.[1] ?? '';
    return line.split(':').filter(dir => dir && dir !== path.dirname(node) && !['/usr/local/bin', '/usr/bin', '/bin'].includes(dir));
  } catch { return []; }
}

const GENERATED = /^Description=Run (one Dalan steward pass|the Dalan steward every five minutes)$/m;

export async function setSteward({ home, enabled, refresh = false }, seams = {}) {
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
    const oldText = fs.readFileSync(receiptFile, 'utf8');
    const receipt = JSON.parse(oldText);
    if (receipt.home !== home || !receipt.unit_dir || !receipt.node) throw new Error('reinstall this service with the current Dalan release before enabling the steward schedule');
    if (!safePath.test(receipt.unit_dir) || !path.isAbsolute(receipt.unit_dir) || fs.realpathSync(receipt.unit_dir) !== receipt.unit_dir) throw new Error('service unit directory must be a real absolute directory');
    const spawn = seams.spawn ?? spawnSync;
    const run = args => {
      const result = spawn('systemctl', ['--user', ...args], { encoding: 'utf8', env: seams.env ?? process.env, timeout: 30000, maxBuffer: 1024 * 1024 });
      if (result.error || result.status !== 0) throw new Error(`systemctl ${args.join(' ')} failed: ${result.error?.message ?? result.stderr ?? result.status}`);
    };
    // The receipt and the timer must agree: write the receipt, change the timer, and put the old receipt back if that fails.
    const switchTimer = timerArgs => {
      writeAtomic(receiptFile, `${JSON.stringify({ ...receipt, steward: enabled }, null, 2)}\n`);
      try { run(timerArgs); } catch (error) { writeAtomic(receiptFile, oldText); throw error; }
    };
    if (!enabled) {
      // Turning off never rewrites or inspects the units; it only stops the timer.
      const { timer } = stewardUnits(receipt);
      if (fs.existsSync(path.join(receipt.unit_dir, timer))) switchTimer(['disable', '--now', timer]);
      else writeAtomic(receiptFile, `${JSON.stringify({ ...receipt, steward: false }, null, 2)}\n`);
      return { home, steward: false, timer };
    }
    const env = seams.env ?? process.env;
    const serviceFile = path.join(receipt.unit_dir, `${receipt.unit}-steward.service`);
    const toolDirs = [];
    for (const tool of ['gh', 'git']) {
      const dir = findOnPath(tool, env.PATH);
      if (dir) toolDirs.push(dir);
      else if (tool === 'gh' && !refresh) throw new Error('gh was not found on PATH; install the GitHub CLI and sign in with gh auth login before turning the steward schedule on');
    }
    if (!toolDirs.length || refresh) for (const dir of savedToolDirs(serviceFile, receipt.node)) if (!toolDirs.includes(dir)) toolDirs.push(dir);
    const { files, timer } = stewardUnits({ ...receipt, toolDirs });
    // Refuse to replace a unit someone edited; units this command wrote earlier are replaced.
    for (const name of Object.keys(files)) {
      const file = path.join(receipt.unit_dir, name);
      if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || (fs.readFileSync(file, 'utf8') !== files[name] && !GENERATED.test(fs.readFileSync(file, 'utf8'))))) throw new Error(`${file} has different contents; refusing to replace it`);
    }
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(receipt.unit_dir, name), text, { mode: 0o644 });
    run(['daemon-reload']);
    switchTimer(['enable', '--now', timer]);
    return { home, steward: true, timer };
  } finally { releaseLock(); }
}
