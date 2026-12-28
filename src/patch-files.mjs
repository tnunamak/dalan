// What a patch does to files, as git itself reads it. The bridge (a change that a worker uploads) and the owner's apply share it.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const git = (dir, args, input, env, encoding = 'utf8', limits = {}) => spawnSync((env ?? process.env).DALAN_GIT || 'git', ['-C', dir, ...args], { input, encoding, maxBuffer: 64 * 1024 * 1024, env, ...limits });

// A few packed bytes can stand for a very large file. Git unpacks it in one piece, so it is refused by the size that the patch itself names.
export const UNPACKED_MOST = 64 * 2 ** 20;
export function unpackedSize(patch) {
  const text = patch.toString('latin1');
  if (!text.includes('GIT binary patch')) return 0;
  let sum = 0;
  // Git reads the number as C does: more blanks, a sign or more words after it do not change it.
  for (const [, sign, size] of text.matchAll(/^(?:literal|delta)[ \t\v\f\r]*([+-]?)(\d+)/gm)) sum += sign === '-' ? Infinity : Number(size);
  return sum;
}

// Refuse ambiguous byte sequences while inspection is still read-only.
export function decodePatchPathOutput(bytes) {
  const decoded = bytes.toString('utf8');
  if (!Buffer.from(decoded, 'utf8').equals(bytes)) throw new Error('not applied: patch path inspection is not valid UTF-8');
  return decoded;
}

// The files a patch names, renames as old and new, read from the patch alone (no check against the tree).
function patchPaths(dir, body, env, direction, runGit) {
  const numstat = runGit(dir, ['apply', '--numstat', '-z', ...direction, '-'], body, env, 'buffer');
  if (numstat.error || numstat.status !== 0) throw new Error(`git apply --numstat failed: ${(numstat.stderr?.toString('utf8') || numstat.error?.message || '').trim().slice(0, 300)}`);
  const records = decodePatchPathOutput(numstat.stdout).split('\0');
  const files = [];
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (!record) continue;
    const firstTab = record.indexOf('\t'), secondTab = record.indexOf('\t', firstTab + 1);
    if (firstTab < 0 || secondTab < 0) throw new Error('git apply --numstat returned an invalid path record');
    const file = record.slice(secondTab + 1);
    if (file) files.push(file);
    else {
      const oldPath = records[index + 1], newPath = records[index + 2];
      if (!oldPath || !newPath) throw new Error('git apply --numstat returned an incomplete rename record');
      files.push(oldPath, newPath);
      index += 2;
    }
  }
  return files;
}

export function listPatchFiles(dir, body, env, runGit = git) {
  // Some git apply versions report only the destination in forward numstat.
  // Ask the same parser in reverse too, so rollback captures both endpoints
  // without interpreting a human-readable rename summary or its quoting.
  return [...new Set([...patchPaths(dir, body, env, [], runGit), ...patchPaths(dir, body, env, ['--reverse'], runGit)])];
}

// Applies patches one after the other to an index of its own that starts at `base`, as `git am` does, and touches no file of the
// checkout. One `git apply` for all of them will not do: git then reads the source of a rename or a copy as it was before the first
// patch, so an edit of an earlier commit is lost without a word. `scratch` is an empty folder of the caller, which takes the new
// objects. Returns the environment that sees the result and what changed: [{path, from, to}], modes as in a tree, null for no file.
export function stackPatches({ dir, base, patches, scratch, env = process.env, runGit = git, timeoutMs = 60000 }) {
  const deadline = performance.now() + timeoutMs;
  const run = (args, input, encoding) => {
    const left = Math.floor(deadline - performance.now());
    const result = left > 0 ? runGit(dir, args, input, own, encoding, { timeout: left, killSignal: 'SIGKILL' }) : null;
    if (!result || result.error?.code === 'ETIMEDOUT') throw new Error('it takes too long to apply');
    if (result.error || result.status !== 0) throw new Error((result.stderr?.toString() || result.error?.message || 'git failed').trim().slice(0, 300));
    return result.stdout;
  };
  let own = env;
  const objects = path.resolve(dir, run(['rev-parse', '--git-path', 'objects']).trim());
  fs.mkdirSync(path.join(scratch, 'objects'));
  // The size of a file that is rebuilt from an old one is not in the patch in plain words; Git itself stops above this one.
  own = { ...env, GIT_ALLOC_LIMIT: '512m', GIT_INDEX_FILE: path.join(scratch, 'index'), GIT_OBJECT_DIRECTORY: path.join(scratch, 'objects'),
    GIT_ALTERNATE_OBJECT_DIRECTORIES: [objects, env.GIT_ALTERNATE_OBJECT_DIRECTORIES].filter(Boolean).join(path.delimiter) };
  run(['read-tree', base]);
  for (const [at, patch] of patches.entries()) {
    try { run(['apply', '--cached', '-p1', '--whitespace=nowarn', '-'], patch); }
    catch (error) { throw new Error(`${patches.length > 1 ? `change ${at + 1} of ${patches.length}: ` : ''}${error.message}`, { cause: error }); }
  }
  const tree = run(['write-tree']).trim();
  const fields = decodePatchPathOutput(run(['diff-tree', '-r', '--raw', '--no-renames', '-z', base, tree], undefined, 'buffer')).split('\0');
  const mode = text => text === '000000' ? null : text;
  const entries = [];
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [from, to, , oid] = fields[at].slice(1).split(' ');
    entries.push({ path: fields[at + 1], from: mode(from), to: mode(to), oid });
  }
  return { entries, tree, env: own };
}

// The same patches as one, against `base`.
export function onePatch(options) {
  const { tree, env } = stackPatches(options), runGit = options.runGit ?? git;
  const diff = runGit(options.dir, ['diff-tree', '-p', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', options.base, tree], undefined, env, 'buffer');
  if (diff.error || diff.status !== 0) throw new Error((diff.stderr?.toString() || diff.error?.message || 'git failed').trim().slice(0, 300));
  return diff.stdout;
}

export function statIfPresent(file, options) {
  try { return fs.lstatSync(file, options); }
  catch(error) { if(error.code==='ENOENT'||error.code==='ENOTDIR') return null; throw error; }
}

// What the patch can touch, read before it runs: each named file's bytes, mode or link target, or its absence, and the
// directories that do not exist yet (a new file may create them).
export function snapshot(root, files) {
  const entries = [], newDirs = new Set();
  for (const file of new Set(files)) {
    const target = path.join(root, file);
    const stat = statIfPresent(target);
    if (!stat) {
      entries.push({ target, absent: true });
      for (let parent = path.dirname(target); parent.startsWith(root + path.sep) && !statIfPresent(parent); parent = path.dirname(parent)) newDirs.add(parent);
    } else if (stat.isSymbolicLink()) entries.push({ target, link: fs.readlinkSync(target) });
    else if (stat.isFile()) entries.push({ target, data: fs.readFileSync(target), mode: stat.mode & 0o7777 });
    else if (stat.isDirectory()) entries.push({ target, dir: true, mode: stat.mode & 0o7777 });
    else entries.push({ target, opaque: true });
  }
  return { entries, newDirs: [...newDirs].sort((a, b) => b.length - a.length) };
}

// Puts every snapshotted file back. A file that already equals its snapshot is not rewritten, so a read-only directory
// that stopped the patch does not stop the restore. Returns the names it could not restore. The order matters when the
// patch turned a file into a folder or a folder into a file: first the new files go, then the new folders, then each old
// folder comes back, and last the old files and links.
export function restore(snap) {
  const failed = [];
  const attempt = (entries, put) => { for (const entry of entries) { try { put(entry, statIfPresent(entry.target)); } catch { failed.push(path.basename(entry.target)); } } };
  const clear = (target, now) => { if (now?.isDirectory()) fs.rmdirSync(target); else if (now) fs.unlinkSync(target); };
  attempt(snap.entries.filter(entry => entry.absent), (entry, now) => clear(entry.target, now));
  for (const dir of snap.newDirs) { try { fs.rmdirSync(dir); } catch {} }
  attempt(snap.entries.filter(entry => entry.dir), (entry, now) => {
    if (now?.isDirectory()) return;
    clear(entry.target, now);
    fs.mkdirSync(entry.target, { recursive: true }); fs.chmodSync(entry.target, entry.mode);
  });
  attempt(snap.entries.filter(entry => entry.link !== undefined || entry.data), (entry, now) => {
    if (entry.link !== undefined) {
      if (now?.isSymbolicLink() && fs.readlinkSync(entry.target) === entry.link) return;
      clear(entry.target, now);
      fs.mkdirSync(path.dirname(entry.target), { recursive: true });
      fs.symlinkSync(entry.link, entry.target);
    } else {
      if (now?.isFile() && (now.mode & 0o7777) === entry.mode && fs.readFileSync(entry.target).equals(entry.data)) return;
      clear(entry.target, now);
      fs.mkdirSync(path.dirname(entry.target), { recursive: true });
      fs.writeFileSync(entry.target, entry.data, { mode: entry.mode }); fs.chmodSync(entry.target, entry.mode);
    }
  });
  return failed;
}

// Puts the files of a checkout that equals `base` in the state that stackPatches made. Nothing is written over: a file in the way that
// git does not track stops it. After any error every file is as before, or the error names what could not be put back.
// Returns `undo`, which puts all of it back; it says false, and changes nothing, when one of the files was changed since.
export function switchFiles(dir, { entries, env }, runGit = git) {
  const before = snapshot(dir, entries.map(entry => entry.path)), at = entry => path.join(dir, entry.path);
  const look = () => entries.map(entry => { const now = statIfPresent(at(entry), { bigint: true }); return now ? `${now.ino} ${now.size} ${now.mtimeNs} ${now.mode}` : ''; }).join('\n');
  try {
    for (const entry of entries.filter(item => item.from)) {
      if (!statIfPresent(at(entry))?.isFile()) throw new Error(`${entry.path} is no ordinary file in the job's folder`);
      fs.unlinkSync(at(entry));
      for (let parent = path.dirname(at(entry)); parent.startsWith(dir + path.sep); parent = path.dirname(parent)) { try { fs.rmdirSync(parent); } catch { break; } }
    }
    const written = entries.filter(entry => entry.to);
    for (const entry of written) if (statIfPresent(at(entry))) throw new Error(`${entry.path} is already in the job's folder, and git does not track it`);
    const out = runGit(dir, ['checkout-index', '-z', '--stdin'], written.map(entry => entry.path + '\0').join(''), env);
    if (out.error || out.status !== 0) throw new Error((out.stderr || out.error?.message || '').trim().slice(0, 300));
    for (const entry of written) if (!statIfPresent(at(entry))?.isFile()) throw new Error(`git did not write ${entry.path}`);
  } catch (error) {
    const failed = restore(before);
    if (failed.length) throw new Error(`${error.message}. Part of it is still in the workspace, because these files could not be put back: ${failed.join(', ')}`, { cause: error });
    throw error;
  }
  const after = look();
  return () => look() === after && !restore(before).length;
}
