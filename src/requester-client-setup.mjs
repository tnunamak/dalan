import fs from 'node:fs';
import path from 'node:path';
import util from 'node:util';
import {
  configFilePath, literalAbsolutePath, renderFragment, requesterClientProfile, serverEntry,
} from './requester-client-profile.mjs';

export const CLIENT_SETUP_USAGE = 'usage: dalan setup --client NAME [--write] [--path FILE] [--command ABSOLUTE_DALAN] [--home ABSOLUTE_BRIDGE_HOME]';
const FLAGS = new Set(['--client', '--write', '--path', '--command', '--home']);

// Option parsing for the client mode only. Route options are rejected: this mode never reads a route or contacts Gozar.
export function parseClientSetupArgs(argv) {
  const out = { client: undefined, write: false, path: undefined, command: undefined, home: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [name, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (!FLAGS.has(name)) throw new Error(`unknown option ${arg}; ${CLIENT_SETUP_USAGE}`);
    if (name === '--write') { if (inline !== undefined) throw new Error(`--write takes no value; ${CLIENT_SETUP_USAGE}`); out.write = true; continue; }
    const key = name.slice(2);
    if (out[key] !== undefined) throw new Error(`Choose only one ${name}.`);
    const value = inline ?? argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${name} needs a value; ${CLIENT_SETUP_USAGE}`);
    out[key] = value;
  }
  return out;
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Merge the Dalan entry into a parsed or empty settings document. Only the `dalan` key under the client's server
// key changes; every other server and setting keeps its place. Returns { text, action } or throws with the reason.
export function mergeClientConfig(text, profile, entry, file = 'the settings file') {
  let document = {};
  if (String(text ?? '').trim()) {
    try { document = JSON.parse(text); }
    catch (error) { throw new Error(`${file} is not plain JSON (${error.message}); add the entry by hand`); }
    if (!isRecord(document)) throw new Error(`${file} is not a JSON object; add the entry by hand`);
  }
  let holder = document;
  const trail = [];
  for (const key of profile.config.key) {
    trail.push(key);
    if (holder[key] === undefined) holder[key] = {};
    else if (!isRecord(holder[key])) throw new Error(`${file}: "${trail.join('.')}" is not an object; add the entry by hand`);
    holder = holder[key];
  }
  const previous = Object.hasOwn(holder, 'dalan') ? holder.dalan : undefined;
  const action = previous === undefined ? 'added' : util.isDeepStrictEqual(previous, entry) ? 'unchanged' : 'replaced';
  holder.dalan = entry;
  return { text: `${JSON.stringify(document, null, 2)}\n`, action };
}

// Atomic replace that keeps the permissions of a file that already exists, and is private for a new one.
function writeAtomically(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const mode = fs.existsSync(file) ? fs.statSync(file).mode & 0o777 : 0o600;
  const temporary = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', mode);
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(temporary, mode);
    fs.renameSync(temporary, file);
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already failed */ } }
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

// Print the fragment for one client, or with --write merge it into the client's own file. Neither path reads a route,
// contacts Gozar or needs a running bridge. `say` receives status lines; the fragment goes to `out`.
export function runClientSetup({ argv, env = process.env, platform = process.platform, out, say }) {
  const options = parseClientSetupArgs(argv);
  if (options.client === undefined) throw new Error(`--client needs a name; ${CLIENT_SETUP_USAGE}`);
  const profile = requesterClientProfile(options.client);
  for (const [name, value] of [['--command', options.command], ['--home', options.home]]) {
    if (value !== undefined && !literalAbsolutePath(value)) throw new Error(`${name} needs a literal absolute path; ${CLIENT_SETUP_USAGE}`);
  }
  const entry = serverEntry(profile, { env, command: options.command, home: options.home });
  if (!options.write) {
    if (options.path !== undefined) throw new Error(`--path only applies with --write; ${CLIENT_SETUP_USAGE}`);
    out.write(renderFragment(profile, entry));
    return { client: profile.id, changed: false };
  }
  if (profile.config.format !== 'json') {
    throw new Error(`${profile.name} stores servers in ${profile.config.format.toUpperCase()}, which Dalan does not edit. Run \`dalan setup --client ${profile.id}\`, then merge the printed entry by hand.`);
  }
  const file = path.resolve(options.path ?? configFilePath(profile, { env, platform }));
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const merged = mergeClientConfig(existing, profile, entry, file);
  if (merged.action !== 'unchanged' || !fs.existsSync(file)) writeAtomically(file, merged.text);
  say(`${merged.action === 'unchanged' ? 'Already up to date' : merged.action === 'added' ? 'Added the dalan entry to' : 'Replaced the dalan entry in'} ${file}. Your other servers and settings are unchanged. Restart ${profile.name} to load it.`);
  return { client: profile.id, changed: merged.action !== 'unchanged', action: merged.action, written: file };
}
