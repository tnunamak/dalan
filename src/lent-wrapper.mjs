// Runs inside the transient systemd unit of a lent run. It spawns the command with output going straight to out.log (stdout and
// stderr interleaved, raw), and writes exit.json atomically when the command ends. If the manager stops the unit (timeout or
// cancel), SIGTERM reaches this process: it forwards the signal, waits for the command, and records wrapper_terminated so the
// bridge can tell a stop from a failure by the manager's own result.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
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
if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) main();
function main() {
  const launch = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const dir = path.dirname(process.argv[2]);
  const log = fs.openSync(path.join(dir, 'out.log'), 'a', 0o600);
  let terminated = false;
  const writeExit = record => {
    const file = path.join(dir, 'exit.json');
    fs.writeFileSync(`${file}.tmp`, JSON.stringify({ ...record, ended_at: new Date().toISOString() }), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file);
  };
  const failure = isolationFailure(launch.expect);
  if (failure) {
    fs.writeSync(log, `dalan: isolation was requested but this computer did not apply it (${failure}); the command was not run. `
      + (failure.startsWith('a publisher credential') ? 'The user service manager did not apply UnsetEnvironment.\n'
        : 'On Linux this usually means unprivileged user namespaces are restricted for the user service manager.\n'));
    writeExit({ code: 126, signal: null, isolation_unavailable: true }); process.exit(0);
  }
  let child;
  try {
    child = spawn(launch.argv[0], launch.argv.slice(1), { cwd: launch.cwd, stdio: ['ignore', log, log], env: process.env });
  } catch (error) {
    fs.writeSync(log, `dalan: cannot start the command: ${error.message}\n`);
    writeExit({ code: 127, signal: null }); process.exit(0);
  }
  child.on('error', error => {
    fs.writeSync(log, `dalan: cannot start the command: ${error.code ?? error.message}\n`);
    writeExit({ code: 127, signal: null }); process.exit(0);
  });
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => { terminated = true; try { child.kill(signal); } catch { /* already gone */ } });
  child.on('exit', (code, signal) => {
    writeExit({ code, signal, ...(terminated ? { wrapper_terminated: true } : {}) });
    process.exit(terminated ? 143 : 0);
  });
}
