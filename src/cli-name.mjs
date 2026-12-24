// How to tell the user to run this CLI again: `dalan` when that name on PATH is this same file (a normal npm install),
// `npx @tnunamak/dalan` under npx or `npm exec` (npm sets npm_command=exec): that PATH entry is npx's temporary bin, which the
// user's shell does not have. Otherwise node and the absolute path, so a checkout works without being on PATH.
import fs from 'node:fs';
import path from 'node:path';

const defaultBin = path.resolve(import.meta.dirname, '..', 'bin/dalan.mjs');
const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

// A command with its arguments, as the user can paste it.
export const typedCommand = (command, args) => [command, ...args.map(arg => /^[A-Za-z0-9_./:=@-]+$/.test(arg) ? arg : shellQuote(arg))].join(' ');

export const NPX_DALAN = 'npx @tnunamak/dalan';
const real = p => { try { return fs.realpathSync(p); } catch { return null; } };
const inNpxCache = file => /[\\/]_npx[\\/]/.test(file ?? '');
// npx and `npm run` put these folders on PATH for the program they start; the person's own shell does not have them.
export const ownPathFolders = env => (env.PATH ?? '').split(path.delimiter).filter(dir => dir && !/[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir));

function firstDalan(folders) {
  for (const dir of folders) {
    const candidate = path.join(dir || '.', 'dalan');
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      fs.accessSync(candidate, fs.constants.X_OK);
    } catch {
      continue;
    }
    const found = real(candidate);
    if (found !== null) return found;
  }
  return null;
}

const everyFolder = env => env.PATH == null ? [] : env.PATH.split(path.delimiter);
// Whether npx started this very Dalan, or handed over to the service's package. A checkout, or an installed Dalan, in a program that
// npx started also sees npm_command=exec: the first is no package, and the second is on the person's own PATH.
function startedByNpx(self, env) {
  if (inNpxCache(self)) return true;
  return env.npm_command === 'exec' && firstDalan(ownPathFolders(env)) !== self
    && (env.DALAN_FOLLOWED === '1' || /[\\/]node_modules[\\/]/.test(self ?? '') || firstDalan(everyFolder(env)) === self);
}

// Whether this person has Dalan through npx only: npx started it, and no `dalan` is installed. A bare `dalan` is then a command that
// their shell does not find.
export function onlyThroughNpx(argv1, env = process.env) {
  return startedByNpx(real(path.resolve(argv1 ?? defaultBin)), env) && firstDalan(ownPathFolders(env)) === null;
}

export function cliCommand(argv1, env = process.env) {
  const self = real(path.resolve(argv1 ?? defaultBin));
  if (self && firstDalan(everyFolder(env)) === self) return startedByNpx(self, env) ? NPX_DALAN : 'dalan';
  // A path inside npx's cache ends when that cache is cleaned. And where an installed service handed this run to its own
  // package (follow-current.mjs), that package is not what the person typed.
  if (inNpxCache(self) || (env.DALAN_FOLLOWED === '1' && onlyThroughNpx(argv1, env))) return NPX_DALAN;
  return `node ${shellQuote(self ?? path.resolve(argv1 ?? defaultBin))}`;
}
