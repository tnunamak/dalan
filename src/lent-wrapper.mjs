// Runs inside the transient systemd unit of a lent run. It spawns the command with output going straight to out.log (stdout and
// stderr interleaved, raw), writes exit.json when the command ends, and exits with the command's own status (128 plus the signal
// number for a signal), so the manager independently records what exit.json claims: the command can write exit.json too, and the
// bridge believes it only where the manager agrees. If the manager stops the unit (timeout or cancel), SIGTERM reaches this process:
// it forwards the signal, waits for the command, and records wrapper_terminated so the bridge can tell a stop from a failure by the
// manager's own result.
import fs from 'node:fs';
import { lentCommandEnvironment } from './child-env.mjs';
import path from 'node:path';
import os from 'node:os';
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
    let dev; try { dev = statDev(expect.home); } catch { dev = null; }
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
if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) main();
function main() {
  const launch = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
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
  const failure = isolationFailure(launch.expect) ?? hiddenFailure(launch.expect?.hide);
  if (failure) {
    fs.writeSync(log, failure.startsWith('the publisher credential')
      ? 'dalan: the publisher login is installed on this computer, and bwrap (' + BWRAP + ') could not hide it from lent commands; the command was not run. '
        + 'Install bubblewrap, or move the publisher login off this computer.\n'
      : `dalan: isolation was requested but this computer did not apply it (${failure}); the command was not run. `
        + (failure.startsWith('a publisher credential') ? 'The user service manager did not apply UnsetEnvironment.\n'
          : 'On Linux this usually means unprivileged user namespaces are restricted for the user service manager.\n'));
    writeExit({ code: 126, signal: null, isolation_unavailable: true }); process.exit(126);
  }
  let child;
  try {
    const argv = hiddenArgv(launch.expect?.hide, launch.argv);
    child = spawn(argv[0], argv.slice(1), { cwd: launch.cwd, stdio: ['ignore', log, log], env: lentCommandEnvironment(process.env,launch.command_env) });
  } catch (error) {
    fs.writeSync(log, `dalan: cannot start the command: ${error.message}\n`);
    writeExit({ code: 127, signal: null }); process.exit(127);
  }
  child.on('error', error => {
    fs.writeSync(log, `dalan: cannot start the command: ${error.code ?? error.message}\n`);
    writeExit({ code: 127, signal: null }); process.exit(127);
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { terminated = true; try { child.kill(signal); } catch { /* already gone */ } });
  child.on('exit', (code, signal) => {
    writeExit({ code, signal, ...(terminated ? { wrapper_terminated: true } : {}) });
    process.exit(terminated ? 143 : statusOf(code, signal));
  });
}
