// The `dalan` on PATH is whichever package npm installed first. After the updater installs newer versions side by side under the service home,
// the CLI must run the version the service runs, or the two drift. This runs the service's `current` package instead of this one.
import fs from 'node:fs';
import path from 'node:path';
import { isatty } from 'node:tty';
import { spawn } from 'node:child_process';
import { readDefaultHome } from './default-home.mjs';
import { resolveHelp } from './cli-help.mjs';

const real = file => { try { return fs.realpathSync(file); } catch { return null; } };
const recovery = 'Run "dalan doctor --readiness" in the same environment to read the selected bridge home’s install record. For repair options, run "dalan service --help".';

// The entry script to hand over to, or null to stay in this package. `ownBin` is this package's bin/dalan.mjs; `argv` is the
// command line after the script. An explicit --home names a home other than the default one, so this package runs it.
export function followTarget({ ownBin, env = process.env, argv = [], readHome = readDefaultHome }) {
  if (env.DALAN_NO_FOLLOW === '1' || env.DALAN_FOLLOWED === '1') return null;
  // An independent trial selects its own home; don't consult a remembered service.
  if(argv[0]==='try'&&!env.DALAN_HOME)return null;
  const separator = argv.indexOf('--');
  const options = separator === -1 ? argv : argv.slice(0, separator);
  const home = env.DALAN_HOME ? path.resolve(env.DALAN_HOME) : readHome(env);
  if (!home) return null;
  // An explicit --home naming the selected (default) home still follows current; only a different home stays in this package.
  let explicitHome;
  for (let i = 0; i < options.length; i++) {
    if (options[i] === '--home') explicitHome = options[i + 1] ?? '';
    else if (options[i].startsWith('--home=')) explicitHome = options[i].slice('--home='.length);
  }
  if (explicitHome !== undefined) {
    const named = explicitHome ? (real(path.resolve(explicitHome)) ?? path.resolve(explicitHome)) : null;
    if (named !== (real(home) ?? path.resolve(home))) return null;
  }
  const current = path.join(home, 'current');
  const currentBin = path.join(current, 'bin', 'dalan.mjs');
  // Repair and identification commands run this copy when the pointer is broken, so they stay usable to fix it.
  // Scan past global options (e.g. `dalan --json doctor`) for the command word.
  let command = null;
  for (let i = 0; i < options.length; i++) {
    if (options[i] === '--home') { i++; continue; }
    if (!options[i].startsWith('-')) { command = options[i]; break; }
  }
  const lead = options.find((arg, i) => !(arg === '--home' || arg.startsWith('--home=') || options[i - 1] === '--home'));
  const repair = ['help', 'doctor', 'service', 'setup'].includes(command)
    || ['--version', '-v'].includes(lead)
    || (options.some(arg => arg === '--help' || arg === '-h') && resolveHelp(argv, { freeTextCommandHelp: true })?.code === 0);
  const fail = () => {
    if (repair) return null;
    throw Object.assign(new Error(`The service’s current CLI cannot be read at ${JSON.stringify(currentBin)}. ${recovery}`), { code: 'DALAN_CURRENT_UNAVAILABLE' });
  };
  try { fs.lstatSync(current); }
  catch (error) { if (error?.code === 'ENOENT') return null; return fail(); }
  const target = real(currentBin), own = real(ownBin);
  if (!target || !own) return fail();
  let stat;
  try {
    stat = fs.statSync(target);
    if (stat.isFile()) fs.accessSync(target, fs.constants.R_OK);
  } catch { return fail(); }
  if (!stat.isFile()) return fail();
  return target !== own ? target : null;
}

// The CLI script that a long-lived program runs: its own package's, or the service's `current` one when an update has removed that package.
// An agent session can stay open over several updates, and the updater keeps only the last versions.
export function programFile(ownBin, { env = process.env, readHome = readDefaultHome } = {}) {
  if (fs.existsSync(ownBin)) return ownBin;
  const home = env.DALAN_HOME ? path.resolve(env.DALAN_HOME) : readHome(env);
  return (home && real(path.join(home, 'current', 'bin', 'dalan.mjs'))) || ownBin;
}

// Runs the other package with the same arguments and exits with its status. Never returns.
export function handOver(target, { argv = process.argv.slice(2), env = process.env } = {}) {
  const child = spawn(process.execPath, [target, ...argv], { stdio: 'inherit', env: { ...env, DALAN_FOLLOWED: '1' } });
  // SIGTERM and SIGHUP are forwarded: a signal sent to this pid alone (kill, a supervisor, a wrapper) would otherwise never reach the CLI
  // and this process would wait on it forever. A terminal Ctrl-C already reaches the child through the shared process group, so SIGINT is
  // forwarded only when no standard stream is a terminal (a supervisor or CI run), where no terminal delivers it directly.
  const interactive = [0, 1, 2].some(fd => isatty(fd));
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => { if (signal !== 'SIGINT' || !interactive) child.kill(signal); });
  }
  child.on('error', error => { process.stderr.write(`dalan: could not run the selected service CLI at ${JSON.stringify(target)} (${error.message}). ${recovery}\n`); process.exit(1); });
  child.on('exit', (code, signal) => { if (signal) { process.removeAllListeners(signal); process.kill(process.pid, signal); } else process.exit(code ?? 1); });
}
