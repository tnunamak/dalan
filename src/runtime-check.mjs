// Plain syntax on purpose: this file must load on an old Node so that `dalan` can say why it will not run,
// instead of crashing inside a module that needs a newer Node (node:sqlite) or a different platform.
// A namespace import, so that a Node without module.isBuiltin still loads this file.
import * as nodeModule from 'node:module';

export const MIN_NODE_MAJOR = 24;

const SQLITE_OFF = '--no-experimental-sqlite';

// Whether this Node provides the node:sqlite builtin, asked without loading it.
export function hasSqliteBuiltin() {
  return typeof nodeModule.isBuiltin === 'function' && nodeModule.isBuiltin('node:sqlite');
}

// Whether the option that turns node:sqlite off is in this process's options or in NODE_OPTIONS.
function sqliteTurnedOff(execArgv, nodeOptions) {
  // Node takes the option with any value (=true, =false) as the option itself.
  return (execArgv || []).concat(String(nodeOptions || '').split(/\s+/)).some(option => option.split('=')[0] === SQLITE_OFF);
}

// A one-line reason the `dalan` command cannot run here, or null when it can.
export function unsupportedRuntime({
  nodeVersion = process.versions.node,
  platform = process.platform,
  sqliteAvailable,
  execArgv = process.execArgv,
  nodeOptions = process.env.NODE_OPTIONS,
} = {}) {
  if (platform === 'win32') return 'dalan runs on Linux and macOS only. On Windows, use WSL (Windows Subsystem for Linux).';
  if (platform !== 'linux' && platform !== 'darwin') return 'dalan runs on Linux and macOS only.';
  const major = Number(String(nodeVersion).split('.')[0]);
  if (!(major >= MIN_NODE_MAJOR)) {
    return `dalan needs Node.js ${MIN_NODE_MAJOR} or newer; this is Node.js ${nodeVersion}. Install a newer one from https://nodejs.org/en/download and run the command again.`;
  }
  // A supported version can still lack the SQLite builtin that Dalan stores its work in.
  if (!(sqliteAvailable === undefined ? hasSqliteBuiltin() : sqliteAvailable)) {
    return sqliteTurnedOff(execArgv, nodeOptions)
      ? `dalan needs the SQLite support built into Node.js (node:sqlite), and the ${SQLITE_OFF} option turns it off here; remove that option and run the command again.`
      : `dalan needs the SQLite support built into Node.js (node:sqlite), and this Node.js ${nodeVersion} does not have it; use a normal build of Node.js ${MIN_NODE_MAJOR} or newer from https://nodejs.org/en/download and run the command again.`;
  }
  return null;
}

// The local error object a status or doctor call that asks for JSON gets in place of the one-line refusal.
// Only these two top-level commands, and only a --json among their own options: no other argument is read as a flag.
export function runtimeRefusalAsJson(argv) {
  const valued = { status: ['--request'], doctor: ['--worker'] }[argv[0]];
  if (!valued) return false;
  for (let i = 1; i < argv.length && argv[i] !== '--'; i++) {
    if (valued.includes(argv[i])) i++;
    else if (argv[i] === '--json') return true;
  }
  return false;
}
