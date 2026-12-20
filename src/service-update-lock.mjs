import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { assertManagedSchemaUnfenced } from './managed-schema-fence.mjs';

const heldUpdateLocks=new WeakMap();

// The returned release function is also a process-local capability. A generic SQLite
// lock, a forged callback, a released handle or a handle for a different home is not proof.
export function assertHeldUpdateLock(home,token) {
  const proof=typeof token==='function'&&heldUpdateLocks.get(token);
  let current;
  if(proof){
    try {
      if(fs.realpathSync(home)===proof.home)current=fs.lstatSync(path.join(home,'update-lock.sqlite'));
    } catch { /* an unverifiable lock is not authority */ }
  }
  if(!current?.isFile()||current.dev!==proof.dev||current.ino!==proof.ino)
    throw Object.assign(new Error('A live update lock for this service home is required.'),{code:'update_lock_required'});
}

// Keep the inode: deleting a lock file would let a new caller lock a different file.
// SQLite's exclusive lock is released by the kernel even if the updater is killed.
export function acquireUpdateLock(home) {
  assertManagedSchemaUnfenced(home);
  const real=fs.realpathSync(home);
  const release = acquirePrivateLock(path.join(home, 'update-lock.sqlite'), 'another service update is already running');
  let info;
  try { assertManagedSchemaUnfenced(home); info=fs.lstatSync(path.join(home,'update-lock.sqlite')); }
  catch (error) { release(); throw error; }
  const unlock=()=>{
    if(!heldUpdateLocks.delete(unlock))return;
    release();
  };
  heldUpdateLocks.set(unlock,{home:real,dev:info.dev,ino:info.ino});
  return unlock;
}

export function acquirePrivateLock(file, busyMessage) {
  // Closing a raw descriptor to an existing inode can drop a lock held
  // by this process. Only open a raw descriptor when creating the inode.
  try { fs.closeSync(fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const info = fs.lstatSync(file);
  if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o777) !== 0o600) throw new Error('service lock must be a private regular file');
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE'); }
  catch (error) { db.close(); if (error.errcode === 5 || error.errcode === 6) throw new Error(busyMessage); throw error; }
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    try { db.exec('ROLLBACK'); } finally { db.close(); }
  };
}
