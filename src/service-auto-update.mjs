import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { defaultPath } from './paths.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { writeAtomic } from './as-files.mjs';
import { setUpdateAgent } from './service-launchd.mjs';

const safePath = /^[A-Za-z0-9_@+=:,./-]+$/;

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
      'UMask=0077', 'TimeoutStartSec=20min', 'Nice=19', 'IOSchedulingClass=idle', '',
    ].join('\n'),
    [timer]: [
      '[Unit]', 'Description=Daily Dalan update check', '', '[Timer]', 'OnCalendar=daily',
      'RandomizedDelaySec=1h', 'Persistent=true', '', '[Install]', 'WantedBy=timers.target', '',
    ].join('\n'),
  } };
}

const timerProperties = ['Id', 'LoadState', 'ActiveState', 'FragmentPath', 'DropInPaths', 'UnitFileState', 'NeedDaemonReload'];
const unverifiedTimer = () => new Error('Cannot verify update timer ownership or absence; automatic update preference was not changed');

function ownedUpdateUnit(file, text) {
  let entry;
  try { entry = fs.lstatSync(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw unverifiedTimer(); }
  if (!entry.isFile() || entry.isSymbolicLink() || (entry.mode & 0o022) !== 0 ||
      typeof process.getuid === 'function' && entry.uid !== process.getuid()) throw unverifiedTimer();
  const expected = Buffer.from(text);
  let fd;
  try {
    // Check the same regular file opened without following links, and bound the read to the expected template.
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const seen = fs.fstatSync(fd);
    if (!seen.isFile() || seen.dev !== entry.dev || seen.ino !== entry.ino || seen.uid !== entry.uid ||
        (seen.mode & 0o022) !== 0 || seen.size !== expected.length) throw unverifiedTimer();
    const bytes = Buffer.alloc(expected.length + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    if (count !== expected.length || !bytes.subarray(0, count).equals(expected)) throw unverifiedTimer();
    return `${seen.dev}:${seen.ino}`;
  } catch {
    throw unverifiedTimer();
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function readTimerState(run, timer) {
  let text;
  try { text = run(['show', '--no-pager', `--property=${timerProperties.join(',')}`, timer]); }
  catch { throw unverifiedTimer(); }
  if (typeof text !== 'string') throw unverifiedTimer();
  const state = Object.create(null);
  for (const line of text.replace(/\n$/, '').split('\n')) {
    const equal = line.indexOf('='), key = line.slice(0, equal);
    if (equal < 1 || !timerProperties.includes(key) || Object.hasOwn(state, key)) throw unverifiedTimer();
    state[key] = line.slice(equal + 1);
  }
  if (!timerProperties.every(key => Object.hasOwn(state, key))) throw unverifiedTimer();
  return state;
}

function disableSystemdTimer(run, unitDir, timer, files) {
  const timerFile = path.join(unitDir, timer), service = timer.replace(/\.timer$/, '.service');
  const serviceFile = path.join(unitDir, service);
  const timerIdentity = ownedUpdateUnit(timerFile, files[timer]);
  const serviceIdentity = timerIdentity === null ? null : ownedUpdateUnit(serviceFile, files[service]);
  const state = readTimerState(run, timer);
  if (state.DropInPaths !== '' || state.NeedDaemonReload !== 'no') throw unverifiedTimer();
  if (timerIdentity === null) {
    // Disk absence alone does not prove there is no loaded or foreign unit with this name.
    if (![timer, ''].includes(state.Id) || state.LoadState !== 'not-found' || state.ActiveState !== 'inactive' ||
        state.FragmentPath !== '' || !['', 'not-found'].includes(state.UnitFileState) ||
        ownedUpdateUnit(timerFile, files[timer]) !== null) throw unverifiedTimer();
    return 'not_installed';
  }
  if (state.Id !== timer || state.LoadState !== 'loaded' || state.FragmentPath !== timerFile ||
      !['enabled', 'enabled-runtime', 'disabled'].includes(state.UnitFileState) ||
      !['active', 'inactive', 'failed', 'activating', 'deactivating', 'reloading'].includes(state.ActiveState) ||
      ownedUpdateUnit(timerFile, files[timer]) !== timerIdentity ||
      ownedUpdateUnit(serviceFile, files[service]) !== serviceIdentity) throw unverifiedTimer();
  run(['disable', '--now', timer]);
  return 'disable_acknowledged';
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
      return result.stdout;
    };
    const { files, timer } = autoUpdateUnits(receipt);
    if (!enabled) {
      const timer_state = disableSystemdTimer(run, receipt.unit_dir, timer, files);
      if (receipt.auto_update !== false) writeAtomic(receiptFile, `${JSON.stringify({ ...receipt, auto_update: false }, null, 2)}\n`);
      return { home, auto_update: false, timer, timer_state };
    }
    // Refuse collisions before replacing either generated unit.
    for (const [name, text] of Object.entries(files)) {
      const file = path.join(receipt.unit_dir, name);
      if (fs.existsSync(file) && (!fs.lstatSync(file).isFile() || fs.readFileSync(file, 'utf8') !== text)) throw new Error(`${file} has different contents; refusing to replace it`);
    }
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(receipt.unit_dir, name), text, { mode: 0o644 });
    run(['daemon-reload']);
    run(['enable', '--now', timer]);
    writeAtomic(receiptFile, `${JSON.stringify({ ...receipt, auto_update: enabled }, null, 2)}\n`);
    return { home, auto_update: enabled, timer };
  } finally { releaseLock(); }
}
