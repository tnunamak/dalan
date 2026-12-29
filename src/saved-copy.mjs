// The copy of the settings and data folders that an update saves before it switches. A home can hold hundreds of thousands of small files, and
// each is copied, read again and flushed to disk. So the update does this twice: once while the service still runs (`copyAhead`), and once
// after it has stopped (`finishCopy`), which then writes only what is new or changed. What `finishCopy` returns is on disk.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { flushDisk, MANY_FILES } from './disk-flush.mjs';

/** A file changed so shortly before it was read may change again without a visible difference in its times. */
const SETTLED_NS = 2_000_000_000n;
const same = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mode === b.mode && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const look = file => fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
const permissions = stat => Number(stat.mode) & 0o777;
function flush(file) { const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } }
// After everything is written, not after each file. `under` is on the same disk as all of them.
function flushAll(under, written, whole) { if (written.length < MANY_FILES || !whole(under)) for (const file of written) flush(file); }

const buffer = Buffer.alloc(128 * 1024);
/** Copies one file and reads the copy again. */
function copyFile(from, to, mode) {
  fs.copyFileSync(from, to); fs.chmodSync(to, mode);
  const fd = fs.openSync(to, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW), hash = createHash('sha256');
  try {
    const destination = fs.fstatSync(fd, { bigint: true });
    let bytes = 0;
    for (let n; (n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0; bytes += n) hash.update(buffer.subarray(0, n));
    return { destination, bytes, sha256: hash.digest('hex') };
  } finally { fs.closeSync(fd); }
}

/**
 * While the service runs: copy what is there now. Returns what is known of each copied file, for finishCopy. A file that disappears or changes
 * meanwhile is left for later, and so is each one that `skip` names.
 */
export function copyAhead(home, target, roots, { leaveOut = () => false, skip = () => false, whole = flushDisk } = {}) {
  const files = new Map(), written = []; let bytes = 0;
  const visit = rel => {
    const from = path.join(home, rel), to = path.join(target, rel);
    if (leaveOut(from) || skip(from)) return;
    try {
      const before = look(from);
      if (before?.isDirectory()) {
        fs.mkdirSync(to, { mode: 0o700 });
        for (const name of fs.readdirSync(from)) visit(path.join(rel, name));
        written.push(to);
      } else if (before?.isFile()) {
        const started = BigInt(Date.now()) * 1_000_000n, copied = copyFile(from, to, permissions(before)), after = look(from);
        written.push(to);
        bytes += copied.bytes;
        if (after && same(before, after) && Number(before.size) === copied.bytes && before.ctimeNs < started - SETTLED_NS) files.set(rel, { stat: before, ...copied });
      }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  };
  for (const root of roots) visit(root);
  flushAll(target, written, whole);
  return { files, bytes };
}

/**
 * After the service has stopped: make `target` an exact copy of the roots. Returns its entries, in the order and form of the updater's own
 * inventory. A file that is the same one as in the earlier copy (its identity, size, mode and times) is not read or written again.
 * `seen` gets what `copyBack` needs to know again each file that nobody changed since.
 */
export function finishCopy(home, target, roots, { leaveOut = () => false, ahead = null, whole = flushDisk, seen = null } = {}) {
  const entries = [], written = [];
  const clear = to => fs.rmSync(to, { recursive: true, force: true });
  const visit = rel => {
    const from = path.join(home, rel), to = path.join(target, rel);
    if (leaveOut(from)) return false;
    const stat = look(from), there = look(to);
    if (!stat) throw new Error(`service state changed while it was copied: ${from}`);
    if (stat.isSymbolicLink()) {
      const link = fs.readlinkSync(from);
      if (there) clear(to);
      fs.symlinkSync(link, to); entries.push({ path: rel, type: 'link', target: link }); return true;
    }
    if (stat.isDirectory()) {
      if (there && !there.isDirectory()) clear(to);
      if (!there?.isDirectory()) fs.mkdirSync(to, { mode: 0o700 });
      const mode = permissions(stat);
      entries.push({ path: rel, type: 'directory', mode });
      const names = fs.readdirSync(from).sort(), kept = new Set(names.filter(name => visit(path.join(rel, name))));
      for (const name of fs.readdirSync(to)) if (!kept.has(name)) clear(path.join(to, name));
      fs.chmodSync(to, mode); written.push(to); return true;
    }
    if (!stat.isFile()) return false; // a socket
    const known = ahead?.files.get(rel), mode = permissions(stat);
    const made = known && same(known.stat, stat) && there?.isFile() && same(known.destination, there) ? known : null;
    if (!made && there) clear(to);
    const started = BigInt(Date.now()) * 1_000_000n, { bytes, sha256 } = made ?? copyFile(from, to, mode);
    if (!made) written.push(to);
    // SQLite writes its -shm through memory: the times of that file prove nothing.
    if (stat.ctimeNs < started - SETTLED_NS && Number(stat.size) === bytes && !rel.endsWith('-shm')) seen?.set(rel, stat);
    entries.push({ path: rel, type: 'file', mode, bytes, sha256 }); return true;
  };
  for (const root of roots) visit(root);
  flushAll(target, written, whole);
  return entries;
}

/**
 * Going back: build `staging` as a copy of the saved folder `root`. An update changes few files, so a file of the live folder that is still the
 * one that was saved (its identity, size, mode and times, as `finishCopy` saw them) becomes part of it by a second name for the same file, and
 * only the rest is copied. The caller has checked the saved copy, swaps the two folders and removes the old one, which takes the first name away.
 */
export function copyBack(saved, home, root, staging, seen) {
  const count = { kept: 0, copied: 0 };
  const visit = (rel, to) => {
    const from = path.join(saved, rel), stat = look(from);
    if (stat.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(from), to); return; }
    if (stat.isDirectory()) {
      fs.mkdirSync(to, { recursive: true, mode: 0o700 });
      for (const name of fs.readdirSync(from)) visit(path.join(rel, name), path.join(to, name));
      fs.chmodSync(to, permissions(stat)); return;
    }
    const known = seen.get(rel), live = path.join(home, rel);
    if (known && known.size === stat.size && permissions(known) === permissions(stat) && unchanged(live, known)) {
      try { fs.linkSync(live, to); count.kept++; return; }
      catch (error) { if (!['EXDEV', 'EPERM', 'EMLINK', 'ENOENT', 'ENOTSUP', 'EOPNOTSUPP'].includes(error.code)) throw error; }
    }
    fs.copyFileSync(from, to); fs.chmodSync(to, permissions(stat)); count.copied++;
  };
  visit(root, staging);
  return count;
}
function unchanged(file, known) {
  // A folder on the way that is now a file or gone: then this file is not there either.
  try { const now = look(file); return !!now && same(now, known); } catch (error) { if (error.code === 'ENOTDIR') return false; throw error; }
}
