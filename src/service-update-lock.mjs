import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

// Keep the inode: deleting a lock file would let a new caller lock a different file.
// SQLite's exclusive lock is released by the kernel even if the updater is killed.
export function acquireUpdateLock(home) {
  return acquirePrivateLock(path.join(home, 'update-lock.sqlite'), 'another service update is already running');
}

// `waitMs`: how long a reader that only asks who holds the lock (below) may stand in the way.
export function acquirePrivateLock(file, busyMessage, { waitMs = 0 } = {}) {
  // Closing a raw descriptor to an existing inode can drop a lock held
  // by this process. Only open a raw descriptor when creating the inode.
  try { fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600) throw new Error('service lock must be a private regular file');
  const db = new DatabaseSync(file);
  try { db.exec(`PRAGMA busy_timeout=${waitMs}; BEGIN EXCLUSIVE`); }
  catch (error) { db.close(); if (error.errcode === 5 || error.errcode === 6) throw new Error(busyMessage); throw error; }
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
