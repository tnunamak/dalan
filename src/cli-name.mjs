// How to tell the user to run this CLI again: `dalan` when that name on PATH is this same file (a normal npm install),
// `npx @tnunamak/dalan` when this launcher is actually in npx's temporary cache. npm_command=exec may belong to a parent
// program, and a project's node_modules/.bin is not the user's own PATH. An installed service hands `dalan` over to its own newer
// package (follow-current.mjs); the name on PATH still does the same then. Otherwise use node and the absolute path.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Not import.meta.dirname: Node 18 lacks it, and this file loads before the Node check.
const defaultBin = fileURLToPath(new URL('../bin/dalan.mjs', import.meta.url));
export const shellQuote = value => `'${String(value).replaceAll("'", "'\\''")}'`;

// A command with its arguments, as the user can paste it.
export const typedCommand = (command, args) => [command, ...args.map(arg => /^[A-Za-z0-9_./:=@-]+$/.test(arg) ? arg : shellQuote(arg))].join(' ');

export const NPX_DALAN = 'npx @tnunamak/dalan';
const real = p => { try { return fs.realpathSync(p); } catch { return null; } };
export const NPM_INSTALL_DALAN = 'npm install -g @tnunamak/dalan';
const inNpxCache = file => /[\\/]_npx[\\/][^\\/]+[\\/]node_modules[\\/]/.test(file ?? '');
// pnpm dlx's package cache has a key and a prepared generation (or its pkg link).
// It is not the global package store; the cache root itself is configurable.
const inDlxCache = file => /[\\/]dlx[\\/][^\\/]+[\\/](?:pkg|[0-9a-f]+-[0-9a-f]+)[\\/]node_modules[\\/]/i.test(file);
export const packageInNpxCache = dir => {
  const file = `${real(dir) ?? dir}${path.sep}`;
  return inNpxCache(file) || inDlxCache(file);
};
// The command that installs the service, for somebody who is told to run `cli`. A service cannot run out of npx's temporary
// folder, so a person who has Dalan through npx only installs Dalan itself first.
export const serviceInstallCommand = cli => cli.endsWith(NPX_DALAN)
  ? `${NPM_INSTALL_DALAN} && ${cli.slice(0, -NPX_DALAN.length)}dalan service install` : `${cli} service install`;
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

// Any Dalan package on PATH hands over the same way as the one that started this run.
const isDalan = file => { try { return JSON.parse(fs.readFileSync(path.join(path.dirname(file), '..', 'package.json'), 'utf8')).name === '@tnunamak/dalan'; } catch { return false; } };

// Whether the person's own shell finds a `dalan`.
export const dalanOnPath = (env = process.env) => firstDalan(ownPathFolders(env)) !== null;

// Whether this person has Dalan through npx only: npx started it (or started the program that started it, such as the MCP server
// of a coding agent), and no `dalan` is installed. A bare `dalan` is then a command that their shell does not find.
export function onlyThroughNpx(argv1, env = process.env) {
  const self = real(path.resolve(argv1 ?? defaultBin));
  const first = firstDalan((env.PATH ?? '').split(path.delimiter));
  const throughNpm = inNpxCache(self) || (first !== null && (first === self || env.DALAN_FOLLOWED === '1'));
  return throughNpm && firstDalan(ownPathFolders(env)) === null;
}

export function cliCommand(argv1, env = process.env) {
  const self = real(path.resolve(argv1 ?? defaultBin));
  const typed = firstDalan(ownPathFolders(env));
  if (self && !inNpxCache(self) && typed !== null && firstDalan((env.PATH ?? '').split(path.delimiter)) === typed
      && (typed === self || (env.DALAN_FOLLOWED === '1' && !packageInNpxCache(path.dirname(typed)) && isDalan(typed)))) return 'dalan';
  // A path inside npx's cache ends when that cache is cleaned. And where an installed service handed this run to its own
  // package (follow-current.mjs), that package is not what the person typed.
  if (inNpxCache(self) || (env.DALAN_FOLLOWED === '1' && onlyThroughNpx(argv1, env))) return NPX_DALAN;
  return `node ${shellQuote(self ?? path.resolve(argv1 ?? defaultBin))}`;
}
