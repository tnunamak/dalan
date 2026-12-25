import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import util from 'node:util';
import { cliCommand, NPX_DALAN, onlyThroughNpx } from './cli-name.mjs';
import { readDefaultHome } from './default-home.mjs';
import { TOOLS_ENV } from './mcp-short-list.mjs';
import {
  configFilePath, literalAbsolutePath, renderFragment, requesterClientProfile, serverEntry,
} from './requester-client-profile.mjs';

export const CLIENT_SETUP_USAGE = 'usage: dalan setup --client NAME [--write [--replace-existing]] [--path FILE] [--command ABSOLUTE_DALAN] [--home ABSOLUTE_BRIDGE_HOME]';
const FLAGS = new Set(['--client', '--write', '--replace-existing', '--path', '--command', '--home']);

// Option parsing for the client mode only. Route options are rejected: this mode never reads a route or contacts Gozar.
export function parseClientSetupArgs(argv) {
  const out = { client: undefined, write: false, replaceExisting: false, path: undefined, command: undefined, home: undefined };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const [name, inline] = arg.startsWith('--') && arg.includes('=') ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)] : [arg, undefined];
    if (!FLAGS.has(name)) throw new Error(`unknown option ${arg}; ${CLIENT_SETUP_USAGE}`);
    if (name === '--write' || name === '--replace-existing') {
      if (inline !== undefined) throw new Error(`${name} takes no value; ${CLIENT_SETUP_USAGE}`);
      out[name === '--write' ? 'write' : 'replaceExisting'] = true;
      continue;
    }
    const key = name.slice(2);
    if (out[key] !== undefined) throw new Error(`Choose only one ${name}.`);
    const value = inline ?? argv[++i];
    if (!value || value.startsWith('--')) throw new Error(`${name} needs a value; ${CLIENT_SETUP_USAGE}`);
    out[key] = value;
  }
  if (out.replaceExisting && !out.write) throw new Error(`--replace-existing requires --write; ${CLIENT_SETUP_USAGE}`);
  return out;
}

const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// JSON.parse keeps only the last of duplicate keys, so a hand-edited first `dalan` entry would be
// silently dropped by a rewrite that looks unchanged. Scan the raw text (already known to parse)
// for a duplicate of any key setup edits: the next key along the holder/stale path, and `dalan`
// in the holder or stale object itself. Duplicates elsewhere are not setup's to refuse.
// The scan only descends along the edited path (where `dalan` keys can sit); every other subtree
// is skipped iteratively, so unrelated nesting depth cannot overflow the stack here.
function hasDuplicateEditedKey(text, profile) {
  const paths = [profile.config.key, profile.config.staleKey].filter(Boolean);
  let i = 0;
  const skipSpace = () => { while (i < text.length && ' \t\n\r'.includes(text[i])) i++; };
  const readString = () => {
    const start = i;
    for (i++; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '"') { i++; break; }
    }
    return JSON.parse(text.slice(start, i));
  };
  // Consume one value without recursing: bracket counting that ignores brackets inside strings.
  const skipValue = () => {
    skipSpace();
    if (text[i] === '"') { readString(); return; }
    if (text[i] !== '{' && text[i] !== '[') {
      while (i < text.length && !',}] \t\n\r'.includes(text[i])) i++;
      return;
    }
    let depth = 0;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '"') { readString(); continue; }
      i++;
      if (ch === '{' || ch === '[') depth++;
      else if ((ch === '}' || ch === ']') && --depth === 0) return;
    }
  };
  const scanObject = path => {
    const relevant = new Set();
    const descend = new Set();
    for (const edited of paths) {
      if (edited.slice(0, path.length).join('\0') !== path.join('\0')) continue;
      if (edited.length === path.length) relevant.add('dalan');
      else { relevant.add(edited[path.length]); descend.add(edited[path.length]); }
    }
    const seen = new Set();
    let duplicate = false;
    i++; // '{'
    skipSpace();
    if (text[i] === '}') { i++; return false; }
    for (;;) {
      skipSpace();
      const key = readString();
      if (relevant.has(key)) {
        if (seen.has(key)) duplicate = true;
        seen.add(key);
      }
      skipSpace(); i++; // ':'
      skipSpace();
      if (descend.has(key) && text[i] === '{') {
        if (scanObject([...path, key])) duplicate = true;
      } else skipValue();
      skipSpace();
      if (text[i++] === '}') return duplicate;
    }
  };
  skipSpace();
  return text[i] === '{' ? scanObject([]) : false;
}

// Rewriting a config re-serializes the whole document, and JSON.stringify overflows the stack on
// very deep nesting (a 10,000-deep unrelated array crashes it). Refuse past a generous limit with
// the limit named, before parsing or writing anything, so no hand-edited entry is ever dropped.
const MAX_CONFIG_DEPTH = 512;
function assertConfigDepth(text, file) {
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      for (i++; i < text.length; i++) {
        if (text[i] === '\\') i++;
        else if (text[i] === '"') break;
      }
    } else if (ch === '{' || ch === '[') {
      if (++depth > MAX_CONFIG_DEPTH) {
        throw new Error(`${file} is nested deeper than the ${MAX_CONFIG_DEPTH}-level limit setup can rewrite safely; add the entry by hand`);
      }
    } else if (ch === '}' || ch === ']') depth--;
  }
}

// An entry written before the tool list could be chosen differs from today's only by that variable (or the person set
// their own value). It counts as the same entry, so a second setup changes nothing. --replace-existing writes today's.
function withoutToolsChoice(entry) {
  if (!isRecord(entry)) return entry;
  const plain = { ...entry };
  for (const key of ['env', 'environment']) {
    if (!isRecord(plain[key])) continue;
    const { [TOOLS_ENV]: _choice, ...rest } = plain[key];
    if (Object.keys(rest).length) plain[key] = rest; else delete plain[key];
  }
  return plain;
}

// The entry for a client whose agent file calls tools that the short list hides.
function withFullTools(entry) {
  const key = entry.environment ? 'environment' : 'env';
  return { ...entry, [key]: { ...entry[key], [TOOLS_ENV]: 'full' } };
}

// Merge only the `dalan` key under the client's server key. A conflicting entry carries no file contents.
export function mergeClientConfig(text, profile, entry, file = 'the settings file', { replaceExisting = false } = {}) {
  const matches = current => util.isDeepStrictEqual(current, entry)
    || (!replaceExisting && util.isDeepStrictEqual(withoutToolsChoice(current), withoutToolsChoice(entry)));
  let document = {};
  if (String(text ?? '').trim()) {
    assertConfigDepth(text, file);
    try { document = JSON.parse(text); }
    catch { throw new Error(`${file} is not plain JSON; add the entry by hand`); }
    if (!isRecord(document)) throw new Error(`${file} is not a JSON object; add the entry by hand`);
    if (!replaceExisting && hasDuplicateEditedKey(text, profile)) return { action: 'conflict' };
  }
  let holder = document;
  const trail = [];
  for (const key of profile.config.key) {
    trail.push(key);
    if (holder[key] === undefined) holder[key] = {};
    else if (!isRecord(holder[key])) throw new Error(`${file}: "${trail.join('.')}" is not an object; add the entry by hand`);
    holder = holder[key];
  }
  // A client that moved its server list leaves `dalan` at the old key; drop only that entry, never other servers.
  let stale = document;
  for (const key of profile.config.staleKey ?? []) stale = isRecord(stale) ? stale[key] : undefined;
  const dropStale = profile.config.staleKey && isRecord(stale) && stale !== holder && Object.hasOwn(stale, 'dalan');
  // A stale entry that differs from ours may hold the user's own edits: same rule as a differing current entry.
  if (dropStale && !matches(stale.dalan) && !replaceExisting) return { action: 'conflict' };
  // An entry that moves from the old place is the person's own entry: it moves as it is, unless they asked to replace it.
  const moved = dropStale && !replaceExisting && !Object.hasOwn(holder, 'dalan') ? stale.dalan : undefined;
  if (dropStale) delete stale.dalan;
  if (Object.hasOwn(holder, 'dalan')) {
    const same = matches(holder.dalan);
    if (same && !dropStale) return { action: 'unchanged', text };
    if (!same && !replaceExisting) return { action: 'conflict' };
  }
  const same = Object.hasOwn(holder, 'dalan') && matches(holder.dalan);
  const action = same && dropStale ? 'removed-stale' : Object.hasOwn(holder, 'dalan') ? 'replaced' : 'added';
  // 'added' from the old place is the entry that was there: moved as it was, or replaced by today's.
  const from = dropStale && action === 'added' ? { from: moved ? 'moved' : 'replaced' } : {};
  if (!(same && dropStale)) holder.dalan = moved ?? entry;
  return { text: `${JSON.stringify(document, null, 2)}\n`, action, ...from };
}

// Snapshot the file setup is about to merge, resolving a symlink to its target so the link itself
// (often into a dotfiles repository) survives the write. A dangling symlink is refused by name:
// following it would create a file wherever it points, replacing it would break the link.
export function snapshotConfigFile(file) {
  let link;
  try { link = fs.lstatSync(file); } catch (error) {
    if (error.code === 'ENOENT') return { target: file, text: '', ino: null, hash: null };
    throw error;
  }
  let target = file;
  if (link.isSymbolicLink()) {
    try { target = fs.realpathSync(file); } catch (error) {
      if (error.code === 'ENOENT') throw new Error(`${file} is a dangling symlink; fix or remove the link, then rerun setup. Nothing was written.`);
      throw error;
    }
  }
  const stat = fs.statSync(target);
  const text = fs.readFileSync(target, 'utf8');
  return { target, text, ino: stat.ino, hash: crypto.createHash('sha256').update(text).digest('hex') };
}

// Atomic replace that keeps the permissions of a file that already exists, and is private for a new one.
// Compare-and-replace: just before the rename, re-resolve and re-read the file and refuse if its
// inode or content hash moved since the snapshot the merge was based on, so a client's own save
// in between is never silently overwritten.
export function writeAtomically(file, body, expected = null) {
  const target = expected?.target ?? file;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const mode = fs.existsSync(target) ? fs.statSync(target).mode & 0o777 : 0o600;
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`);
  let fd;
  try {
    fd = fs.openSync(temporary, 'wx', mode);
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(temporary, mode);
    if (expected) {
      const now = snapshotConfigFile(file);
      const unchanged = expected.ino === null
        ? now.ino === null && now.target === target
        : now.target === target && now.ino === expected.ino && now.hash === expected.hash;
      if (!unchanged) throw new Error(`${file} changed while setup was running; nothing was written. Rerun setup to merge into the current file.`);
    }
    fs.renameSync(temporary, target);
  } catch (error) {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already failed */ } }
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

// The bridge home this machine already has, when the caller named none: the home `dalan service install` recorded, else the
// `dalan try` home. Without DALAN_HOME in the client's entry, a client launched by a trial user cannot find the bridge.
export function detectBridgeHome(env = process.env) {
  const recorded = readDefaultHome(env);
  if (recorded) return { home: recorded, kind: 'service' };
  const trial = path.join(env.HOME || os.homedir(), '.local/share/dalan-trial');
  return fs.existsSync(path.join(trial, '.dalan-trial')) ? { home: trial, kind: 'trial' } : null;
}

// Print the fragment for one client, or with --write merge it into the client's own file. Neither path reads a route,
// contacts Gozar or needs a running bridge. `say` receives status lines; the fragment goes to `out`.
export function runClientSetup({ argv, env = process.env, platform = process.platform, out, say, warn = line => process.stderr.write(line + '\n') }) {
  const options = parseClientSetupArgs(argv);
  if (options.client === undefined) throw new Error(`--client needs a name; ${CLIENT_SETUP_USAGE}`);
  const profile = requesterClientProfile(options.client);
  for (const [name, value] of [['--command', options.command], ['--home', options.home]]) {
    if (value !== undefined && !literalAbsolutePath(value)) throw new Error(`${name} needs a literal absolute path; ${CLIENT_SETUP_USAGE}`);
  }
  const cli = cliCommand(process.argv[1], env), npx = cli === NPX_DALAN || onlyThroughNpx(process.argv[1], env);
  const detected = options.home === undefined && !env.DALAN_HOME ? detectBridgeHome(env) : null;
  let entry = serverEntry(profile, { env, command: options.command, home: options.home ?? detected?.home, npx, platform });
  const agent = profile.agentFile?.({ env });
  const needsFull = Boolean(agent) && fs.existsSync(agent);
  if (needsFull) {
    entry = withFullTools(entry);
    // Printing, standard output is the fragment and nothing else.
    (options.write ? say : warn)(`${agent} uses tools that the short list hides, so this entry asks for the full list: ${TOOLS_ENV} set to full.`);
  }
  if (detected && options.write) say(`This entry uses your ${detected.kind} bridge home ${detected.home}. Pass --home ABSOLUTE_BRIDGE_HOME to use another.`);
  if (!options.write) {
    if (options.path !== undefined) throw new Error(`--path only applies with --write; ${CLIENT_SETUP_USAGE}`);
    out.write(renderFragment(profile, entry));
    return { client: profile.id, changed: false };
  }
  if (profile.config.format !== 'json') {
    throw new Error(`${profile.name} stores servers in ${profile.config.format.toUpperCase()}, which Dalan does not edit. Run \`${npx ? NPX_DALAN : cli} setup --client ${profile.id}\`, then merge the printed entry by hand.`);
  }
  const file = path.resolve(options.path ?? configFilePath(profile, { env, platform }));
  const snapshot = snapshotConfigFile(file);
  const merged = mergeClientConfig(snapshot.text, profile, entry, file, options);
  if (merged.action === 'conflict') {
    throw new Error(`The existing dalan entry in ${file} differs. Nothing was written. To preview the proposed entry, rerun with the same client, home and command but without --write or --path. To replace it, add --replace-existing to your original command${needsFull ? '' : '; the new entry also asks for the short tool list'}.`);
  }
  // An entry that is kept as it is may not ask for the full list, and then the agent file's tools are hidden.
  const kept = profile.config.key.reduce((at, key) => at?.[key], JSON.parse(merged.text))?.dalan;
  const hidden = needsFull && (kept?.env ?? kept?.environment)?.[TOOLS_ENV] !== 'full'
    ? `The dalan entry in ${file} does not set ${TOOLS_ENV} to full, and ${agent} uses tools that the short list hides. Set it in the entry, or run this command again with --replace-existing.`
    : null;
  if (merged.action === 'unchanged') {
    say(hidden ? `Nothing was written. ${hidden}` : `Already up to date: ${file}. Nothing was written.`);
    return { client: profile.id, changed: false, action: merged.action, written: file };
  }
  writeAtomically(file, merged.text, snapshot);
  const verb = merged.from === 'moved' ? 'Moved your dalan entry, as it was, to its new place in'
    : merged.from === 'replaced' ? 'Replaced your old dalan entry, now in its new place, in'
    : merged.action === 'added' ? 'Added the dalan entry to'
    : merged.action === 'removed-stale' ? 'Removed the old entry from' : 'Replaced the dalan entry in';
  const shortened = (merged.action === 'replaced' || merged.from === 'replaced') && (entry.env ?? entry.environment)?.[TOOLS_ENV] === 'short' ? ' It asks for the short tool list.' : '';
  say(`${verb} ${file}.${shortened} Your other servers and settings are unchanged. Restart ${profile.name} to load it${profile.reload ?? ''}.`);
  if (hidden) say(hidden);
  return { client: profile.id, changed: true, action: merged.action, written: file };
}
