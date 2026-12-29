// Runs inside the transient systemd unit of a lent run. It spawns the command with output going straight to out.log (stdout and
// stderr interleaved, raw), writes exit.json when the command ends, and exits with the command's own status (128 plus the signal
// number for a signal), so the manager independently records what exit.json claims: the command can write exit.json too, and the
// bridge believes it only where the manager agrees. If the manager stops the unit (timeout or cancel), SIGTERM reaches this process:
// it forwards the signal, waits for the command, and records wrapper_terminated so the bridge can tell a stop from a failure by the
// manager's own result.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { socketFilter, withClosedFds } from './linux-confinement.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Fail closed: when the launch asked for isolation, prove it inside the unit before the command starts. A hidden home is a
// different filesystem from the owner's real home; network off leaves only the loopback interface.
export function isolationFailure(expect, { statDev = file => fs.statSync(file).dev, interfaces = () => os.networkInterfaces(), env = process.env } = {}) {
  if (!expect) return null;
  // The owner's publisher credentials never reach a lent command (v3:467). One that got through stops the run before it starts.
  const leaked = (expect.unset ?? []).filter(key => Object.hasOwn(env, key));
  if (leaked.length) return 'a publisher credential is still in the environment (' + leaked.join(', ') + ')';
  if (expect.isolation?.home === 'hidden') {
    let dev; try { dev = statDev(expect.home); } catch { return 'the home directory could not be checked'; }
    if (!Number.isSafeInteger(expect.home_dev)) return 'the home directory could not be checked';
    if (dev === expect.home_dev) return 'the home directory is still visible';
  }
  if (expect.isolation?.network === 'off' && Object.keys(interfaces()).some(name => name !== 'lo')) return 'the network is still reachable';
  return null;
}
// The publisher credential folders (v3:571) a lent command must not read. The user service manager on some hosts does not apply
// InaccessiblePaths, so the command runs under bwrap with each folder covered by an empty tmpfs, and the run is refused when that
// cannot be shown to work. Returns the argv to spawn.
export const BWRAP = '/usr/bin/bwrap';
export const hiddenArgv = (hide, argv, bwrap = BWRAP) => hide?.length
  ? [bwrap, '--dev-bind', '/', '/', ...hide.flatMap(dir => ['--tmpfs', dir]), '--die-with-parent', '--', ...argv] : argv;
// Proves the cover before the command starts: the same bwrap must show every folder empty.
export function hiddenFailure(hide, { bwrap = BWRAP, node = process.execPath, spawn = spawnSync } = {}) {
  if (!hide?.length) return null;
  const probe = 'const fs=require("fs");process.exit(process.argv.slice(1).every(dir=>fs.readdirSync(dir).length===0)?0:1)';
  const [program, ...args] = hiddenArgv(hide, [node, '-e', probe, ...hide], bwrap);
  const result = spawn(program, args, { stdio: 'ignore', timeout: 10_000 });
  return result.status === 0 ? null : 'the publisher credential is still readable';
}
// How often the kernel stopped a process of this unit because of its memory limit. The manager does not report it: with
// OOMPolicy=continue it sees only the exit status of this process. Not readable (cgroup v1) counts as none.
export function memoryStops({ read = file => fs.readFileSync(file, 'utf8') } = {}) {
  try {
    const group = /^0::(\/.*)$/m.exec(read('/proc/self/cgroup'))[1];
    return Number(/^oom_kill (\d+)$/m.exec(read(path.join('/sys/fs/cgroup', group, 'memory.events')))?.[1] ?? 0);
  } catch { return 0; }
}
const namespace = name => fs.readlinkSync('/proc/self/ns/' + name);
const inside = (file, dir) => file === dir || file.startsWith(dir + '/');
const system = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/lib32', '/etc'];
const writable = ['out', 'src', 'out.log', 'exit.json'];

// Start with an empty filesystem for a hidden home. A writable host root with
// /home covered would still expose other mounts, local services and shared temp files.
export function isolatedArgv({ isolation, home, programs, hide = [] }, dir, argv) {
  const args = [BWRAP, '--unshare-user', '--disable-userns', '--unshare-pid', '--unshare-ipc', '--new-session',
    '--die-with-parent', '--seccomp', '3'];
  if (isolation.network === 'off') args.push('--unshare-net');
  if (isolation.home === 'hidden') {
    for (const folder of system) {
      const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) args.push('--symlink', fs.readlinkSync(folder), folder);
      else if (stat?.isDirectory()) args.push('--ro-bind', folder, folder);
    }
    args.push('--tmpfs', '/tmp', '--dir', '/run', '--dir', home);
    // On systems with a resolver stub, /etc/resolv.conf points into the otherwise private /run.
    if (isolation.network === 'on' && fs.existsSync('/etc/resolv.conf')) {
      const names = fs.realpathSync('/etc/resolv.conf');
      if (inside(names, '/run') && fs.statSync(names).isFile()) args.push('--ro-bind', names, names);
    }
    for (const folder of new Set(programs)) {
      if (!path.isAbsolute(folder) || system.some(root => inside(folder, root)) || !fs.existsSync(folder)) continue;
      const real = fs.realpathSync(folder);
      if (real !== folder || real === '/' || inside(home, real) || inside(dir, real) ||
          ['/proc', '/sys', '/dev', '/run', ...hide].some(root => inside(real, root)))
        throw new Error('a program directory would expose a protected path');
      args.push('--ro-bind', folder, folder);
    }
    args.push('--ro-bind', dir, dir);
    for (const name of writable) args.push('--bind', path.join(dir, name), path.join(dir, name));
  } else args.push('--dev-bind', '/', '/', '--tmpfs', '/run');
  args.push('--proc', '/proc', '--dev', '/dev');
  for (const folder of hide) args.push('--tmpfs', folder);
  if (isolation.home === 'hidden') args.push('--remount-ro', '/');
  return [...args, '--chdir', path.join(dir, 'src'), '--', ...argv];
}

// The proof and the command run in one box. Only this process can send the
// start receipt on fd 4, and it closes that descriptor before replacing itself.
async function enter(launch, pid, network) {
  const { expect, argv } = launch;
  // The descriptor-closing shell adds its own PWD, SHLVL and _.
  const env = commandEnv(expect);
  if (isolationFailure(expect, { env }) || namespace('pid') === pid || fs.readlinkSync('/proc/1/ns/pid') !== namespace('pid') ||
      (expect.isolation.network === 'off' && namespace('net') === network) ||
      (expect.hide ?? []).some(folder => fs.readdirSync(folder).length)) process.exit(126);
  const blocked = await new Promise(resolve => {
    const server = net.createServer();
    server.once('error', error => resolve(error.code === 'EPERM'));
    server.listen('\0dalan-probe-' + process.pid, () => { server.close(); resolve(false); });
  });
  if (!blocked) process.exit(126);
  fs.writeSync(4, '1');
  fs.closeSync(4);
  process.execve('/usr/bin/env', ['env', '--', ...argv], env);
}

function commandEnv(expect) {
  return Object.fromEntries([...expect.variables, 'DALAN_RUN_OUT', 'DALAN_RUN_ID']
    .filter(key => Object.hasOwn(process.env, key)).map(key => [key, process.env[key]]));
}

function startIsolated(launch, dir, log) {
  const { expect } = launch;
  const argv = isolatedArgv(expect, dir, [process.execPath, fileURLToPath(import.meta.url), process.argv[2], '--inside', namespace('pid'), namespace('net')]);
  const [program, args] = withClosedFds(argv[0], argv.slice(1), { filterAndProof: true });
  const env = commandEnv(expect);
  const file = path.join(dir, '.socket-filter');
  const filter = fs.openSync(file, 'wx+', 0o600);
  try {
    fs.unlinkSync(file);
    const bytes = socketFilter();
    if (fs.writeSync(filter, bytes, 0, bytes.length, 0) !== bytes.length) throw new Error('incomplete socket filter');
    return spawn(program, args, { cwd: launch.cwd, stdio: ['ignore', log, log, filter, 'pipe'], env });
  } finally { fs.closeSync(filter); }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) main();
function main() {
  const launch = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  if (process.argv[3] === '--inside') return enter(launch, process.argv[4], process.argv[5]);
  const dir = path.dirname(process.argv[2]);
  const log = fs.openSync(path.join(dir, 'out.log'), 'a', 0o600);
  let terminated = false;
  // Written in place: under a hidden home exit.json is its own mount in a read-only run directory, so it cannot be renamed over.
  // The bridge reads it only once the unit is inactive, after this write.
  // A record that cannot be written (the command replaced exit.json with a link) is skipped. A failure still reaches the manager as the unit's
  // result; a success does not, so the bridge marks that run lost with cause exit_record_unusable instead of calling it succeeded.
  const writeExit = record => {
    const { O_WRONLY, O_CREAT, O_TRUNC, O_NOFOLLOW } = fs.constants;
    try {
      const fd = fs.openSync(path.join(dir, 'exit.json'), O_WRONLY | O_CREAT | O_TRUNC | O_NOFOLLOW, 0o600);
      try { fs.writeSync(fd, JSON.stringify({ ...record, ended_at: new Date().toISOString() })); } finally { fs.closeSync(fd); }
    } catch (error) { try { fs.writeSync(log, `dalan: cannot write exit.json: ${error.code ?? error.message}\n`); } catch { /* output gone too */ } }
  };
  const statusOf = (code, signal) => code ?? 128 + (os.constants.signals[signal] ?? 0);
  const isolated = launch.expect?.isolation?.home === 'hidden' || launch.expect?.isolation?.network === 'off';
  const failure = isolationFailure({ unset: launch.expect?.unset }) ?? (isolated ? null : hiddenFailure(launch.expect?.hide));
  if (failure) {
    fs.writeSync(log, failure.startsWith('the publisher credential')
      ? 'dalan: the publisher login is installed on this computer, and bwrap (' + BWRAP + ') could not hide it from lent commands; the command was not run. '
        + 'Install bubblewrap, or move the publisher login off this computer.\n'
      : `dalan: isolation was requested but this computer did not apply it (${failure}); the command was not run. The user service manager did not apply UnsetEnvironment.\n`);
    writeExit({ code: 126, signal: null, isolation_unavailable: true }); process.exit(126);
  }
  const unavailable = () => {
    fs.writeSync(log, 'dalan: the command was not run because isolation could not be verified. Use Linux with bubblewrap 0.8 or later and allow user namespaces for bwrap. Check the program folders on PATH.\n');
    writeExit({ code: 126, signal: null, isolation_unavailable: true }); process.exit(126);
  };
  let child, started = !isolated;
  try {
    if (isolated) {
      child = startIsolated(launch, dir, log);
      child.stdio[4].once('data', data => { started = data.toString() === '1'; });
    } else {
      const argv = hiddenArgv(launch.expect?.hide, launch.argv);
      child = spawn(argv[0], argv.slice(1), { cwd: launch.cwd, stdio: ['ignore', log, log], env: process.env });
    }
  } catch (error) {
    if (isolated) unavailable();
    fs.writeSync(log, `dalan: cannot start the command: ${error.message}\n`);
    writeExit({ code: 127, signal: null }); process.exit(127);
  }
  child.on('error', error => {
    if (isolated) unavailable();
    fs.writeSync(log, `dalan: cannot start the command: ${error.code ?? error.message}\n`);
    writeExit({ code: 127, signal: null }); process.exit(127);
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { terminated = true; try { child.kill(signal); } catch { /* already gone */ } });
  child.on(isolated ? 'close' : 'exit', (code, signal) => {
    if (!started && !terminated) unavailable();
    const status = statusOf(code, signal), outOfMemory = !terminated && status !== 0 && memoryStops() > 0;
    if (outOfMemory) try { fs.writeSync(log, 'dalan: a process of this command was stopped because the command reached its memory limit.\n'); } catch { /* the output is full or gone */ }
    writeExit({ code, signal, ...(terminated ? { wrapper_terminated: true } : {}), ...(outOfMemory && status === 137 ? { out_of_memory: true } : {}) });
    process.exit(terminated ? 143 : status);
  });
}
