import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

// Keep the inode: deleting a lock file would let a new caller lock a different file.
// SQLite's exclusive lock is released by the kernel even if the updater is killed.
export function acquireUpdateLock(home) {
  // The running service asks now and then who holds this lock, and that look must not make an update fail.
  return acquirePrivateLock(path.join(home, 'update-lock.sqlite'), 'another service update is already running', { waitMs: 250 });
}

// The exception is a lock whose holder may delete it (`removable`): every caller then checks, once it has the lock, that the
// path still names the file it locked. If not, the holder has just deleted it, and this caller is told that the lock is busy.
// `waitMs`: how long a reader that only asks who holds the lock (below) may stand in the way.
export function acquirePrivateLock(file, busyMessage, { removable = false, waitMs = 0 } = {}) {
  // Closing a raw descriptor to an existing inode can drop a lock held
  // by this process. Only open a raw descriptor when creating the inode.
  try { fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = fs.lstatSync(file, { throwIfNoEntry: !removable });
  if (!info) throw new Error(busyMessage);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600) throw new Error('service lock must be a private regular file');
  let db;
  if (removable) {
    // SQLite must not create the file again, with other permissions, when it was deleted since the check above.
    const existing = pathToFileURL(file);
    existing.search = '?mode=rw';
    try { db = new DatabaseSync(existing); }
    catch (error) { if (error.errcode === 14 && !fs.existsSync(file)) throw new Error(busyMessage); throw error; }
  } else db = new DatabaseSync(file);
  try { db.exec(`PRAGMA busy_timeout=${waitMs}; BEGIN EXCLUSIVE`); }
  catch (error) { db.close(); if (error.errcode === 5 || error.errcode === 6) throw new Error(busyMessage); throw error; }
  if (removable) {
    const now = fs.lstatSync(file, { throwIfNoEntry: false });
    if (now?.ino !== info.ino || now.dev !== info.dev) { db.close(); throw new Error(busyMessage); }
  }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    try { db.exec('ROLLBACK'); } finally { db.close(); }
  };
}

// Whether some process holds this lock now. It takes nothing and changes nothing; a file that is not there throws.
export function privateLockHeld(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { db.prepare('SELECT count(*) FROM sqlite_schema').get(); return false; }
  catch (error) { if (error.errcode === 5 || error.errcode === 6) return true; throw error; }
  finally { db.close(); }
}
