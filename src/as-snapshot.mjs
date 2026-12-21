// A private, consistent copy of the login-token database (as.sqlite) while the service keeps writing to it.
// Two equal raw reads of a changing file are not a snapshot. SQLite's own reader is: a read-only connection with
// VACUUM INTO, the way the main database is copied (db-backup.mjs). The live settings folder is only ever read, through SQLite,
// and never written by Dalan. SQLite itself may create its -wal and -shm sidecars beside a store it reads.
import fs from 'node:fs';
import path from 'node:path';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openAsValue } from './as-store.mjs';
import { scratchRemovable } from './scratch-rules.mjs';

export const TOKEN_STORE_FILE = 'as.sqlite';
export const SNAPSHOT_BUSY_MS = 10_000;
const refuse = (code, message) => Object.assign(new Error(message), { code });

// A private snapshot folder is named for the process and the start time that made it, so a stopped process's leftover can be recognised and
// removed by the same rule as every other scratch copy (scratch-rules.mjs). The random tail is mkdtemp's.
const SNAPSHOT_PREFIX = 'dalan-as-snapshot-';
const SNAPSHOT_NAME = /^dalan-as-snapshot-(\d+)-(\d+)-[A-Za-z0-9]{6}$/;

// Removes the snapshot folders a stopped process left in `directory`. A folder whose process still runs and whose stamp is recent is kept.
export function sweepStaleSnapshots(directory, { now = Date.now() } = {}) {
  let names;
  try { names = fs.readdirSync(directory); } catch { return; }
  for (const name of names) {
    const found = SNAPSHOT_NAME.exec(name);
    if (!found || !scratchRemovable(Number(found[1]), Number(found[2]), now)) continue;
    try { fs.rmSync(path.join(directory, name), { recursive: true, force: true }); } catch { /* retried at the next start */ }
  }
}

// Reads `file` through SQLite into a new private file under `scratchDirectory`, which the caller owns and which is never the system temp folder.
// Refuses with `token_store_busy` when the lock is not granted in time, and with `token_store_unreadable` for any other failure
// (for example a missing shared-memory file that a read-only open cannot create, or a settings folder that is read-only: Dalan leaves such a
// folder as it is). `cleanup()` removes the private folder. A folder left by a stopped earlier run is removed first.
export function snapshotSqlite(file, { scratchDirectory, busyMs = SNAPSHOT_BUSY_MS } = {}) {
  if (typeof scratchDirectory !== 'string' || !scratchDirectory) throw refuse('token_store_unreadable', 'A private folder for the login-token snapshot was not given. Nothing was changed.');
  sweepStaleSnapshots(scratchDirectory);
  const dir = fs.mkdtempSync(path.join(scratchDirectory, `${SNAPSHOT_PREFIX}${process.pid}-${Date.now()}-`));
  const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
  let db;
  try {
    fs.chmodSync(dir, 0o700);
    const copy = path.join(dir, path.basename(file));
    fs.closeSync(fs.openSync(copy, 'wx', 0o600));
    db = new DatabaseSync(file, { readOnly: true });
    db.exec(`PRAGMA busy_timeout=${busyMs}`);
    db.prepare('VACUUM INTO ?').run(copy);
    return { path: copy, cleanup };
  } catch (error) {
    cleanup();
    if (error.errcode === 5 || error.errcode === 6 || /locked|busy/i.test(error.message ?? ''))
      throw refuse('token_store_busy', `The login-token database ${file} stayed locked for ${busyMs} ms, so it could not be read. Nothing was changed.`);
    throw refuse('token_store_unreadable', `The login-token database ${file} could not be read through SQLite (${error.message}). A settings folder that is read-only is not supported for this check; Dalan does not change it. Nothing was changed.`);
  } finally { db?.close(); }
}

// The authorization storage key: an owner-owned 32 byte regular file, mode 0600.
export function readTokenStoreKey(file) {
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o600 || stat.size !== 32) throw new Error('bad key file');
    const key = Buffer.alloc(33), n = fs.readSync(fd, key);
    if (n !== 32) throw new Error('bad key file');
    return key.subarray(0, 32);
  } catch { throw refuse('token_store_key_invalid', 'The authorization storage key is missing or is not an owner-owned 32 byte file with mode 0600. Nothing was changed.'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

// What identifies this token store: the sealed verifier written once when the store was created. Token writes never touch it.
// Returns null when no token store exists. A main file missing while sidecars remain, a key that cannot open the verifier,
// or a store that is not in its ready state each refuse with their own code.
export function tokenStoreBinding(configRoot, ownerKey, { scratchDirectory = null } = {}) {
  const file = path.join(configRoot, TOKEN_STORE_FILE);
  const main = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!main) {
    if (['-wal', '-shm', '-journal'].some(suffix => fs.lstatSync(file + suffix, { throwIfNoEntry: false })))
      throw refuse('token_store_missing', 'The login-token database is missing while its sidecar files remain. Nothing was changed.');
    return null;
  }
  if (!main.isFile()) throw refuse('token_store_unreadable', 'The login-token database is not a regular file. Nothing was changed.');
  // A second name for the same file would let another path change what this check read.
  if (main.nlink !== 1) throw refuse('token_store_unreadable', 'The login-token database has more than one hard link. Nothing was changed.');
  const storageKey = readTokenStoreKey(path.join(configRoot, 'as-storage.key'));
  const snapshot = snapshotSqlite(file, { scratchDirectory });
  let db;
  try {
    db = new DatabaseSync(snapshot.path, { readOnly: true });
    const meta = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='as_storage_meta'").get()
      ? db.prepare('SELECT state,verifier FROM as_storage_meta WHERE id=1').get() : undefined;
    if (!meta || meta.state !== 'ready') throw refuse('token_store_unverified', 'The login-token database has no ready storage marker. Nothing was changed.');
    let opened;
    try { opened = openAsValue(storageKey, meta.verifier, 'verifier'); } catch { opened = null; }
    if (opened !== 'dot-bridge storage v1') throw refuse('token_store_key_invalid', 'The authorization storage key does not open the login-token database. Nothing was changed.');
    return createHmac('sha256', ownerKey).update('dalan-token-store-v4\0').update(meta.verifier).digest('hex');
  } catch (error) {
    if (error.code?.startsWith('token_store_')) throw error;
    throw refuse('token_store_unreadable', `The login-token database snapshot could not be read (${error.message}). Nothing was changed.`);
  } finally { db?.close(); snapshot.cleanup(); }
}
