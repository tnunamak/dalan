#!/usr/bin/env node
// Read-only check of a restored home: `node restore-check.mjs DATA_ROOT CONFIG_ROOT [REQUEST_ID]`. It opens the databases
// read-only and decrypts what the bridge's own start would decrypt. It starts no server and no delivery loop and opens no network socket,
// so a restored webhook subscription or pending notice cannot be sent from here. It also never creates a key.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { SubscriptionCodec } from './subscription-storage.mjs';
import { openAsValue } from './as-store.mjs';
import { snapshotSqlite } from './as-snapshot.mjs';
import { SUPPORTED_SCHEMA_VERSION } from './store.mjs';
import { LOST_KEYS_SENTENCE, RECOVERY_NEW_HOME } from './lost-keys.mjs';
import { watchRestoreParent } from './restore-check-watch.mjs';

// Scratch folders hold a copy of an owner store; every exit path removes them (process.exit skips `finally`).
const scratchDirs = new Set();
const removeScratch = () => { for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true }); scratchDirs.clear(); };
const fail = message => { removeScratch(); process.stderr.write(`restore-check: ${message}\n`); process.exit(1); };
// `--live-config` says CONFIG_ROOT is the owner's own config folder of a service that has been stopped, not a detached copy. A service stopped with a
// signal leaves `-wal` and `-shm` beside its own stores; those are that store's normal state, so the login-token database is read only through SQLite into a private copy (as-snapshot.mjs) and never written, and the other stores are validated against their own file and checked from a private copy. A `-journal`
// is an unfinished write and still is.
// The flag is only a flag before the positionals, and only once: a path or request id literally named `--live-config` later is data, not eaten.
const args = process.argv.slice(2);
let liveConfig = false, rawTokenStore = false, ownedWatchdog = false, storageKeyFd;
// `--raw-token-store` (with `--live-config`) keeps the historical read of the login-token database for backups of manifest version 2 and 3, which are bound to its file bytes.
const USAGE = 'usage: restore-check.mjs [--live-config [--raw-token-store]] DATA_ROOT CONFIG_ROOT [REQUEST_ID]';
if (args[0] === '--live-config') {
  liveConfig = true; args.shift();
  if (args[0] === '--raw-token-store') { rawTokenStore = true; args.shift(); }
  // Internal, from db-backup.mjs: descriptor 4 ends this check with its parent, and descriptor 3 is the open storage key.
  if (args[0] === '--owned-watchdog') { ownedWatchdog = true; args.shift(); }
  if (args[0] === '--storage-key-fd') { storageKeyFd = 3; args.shift(); }
  if (args[0] === '--live-config' || args[0] === '--raw-token-store') fail(USAGE);
}
const [dataRoot, configRoot, requestId, extra] = args;
if (!dataRoot || !configRoot || extra !== undefined || (requestId?.startsWith('-') && requestId !== '--live-config')) fail(USAGE);
if (ownedWatchdog) watchRestoreParent(4);
// The sidecar relaxation keys on the config root; if both roots are one folder it would relax the staged candidate too.
if (liveConfig) {
  const canon = r => { try { return fs.realpathSync(r); } catch { return path.resolve(r); } };
  if (canon(dataRoot) === canon(configRoot)) fail('--live-config refuses DATA_ROOT == CONFIG_ROOT: the staged copy and the live config folder must be different folders');
}

// Lost keys cannot be repaired by the operator: say what that means, and give scripts a field to branch on.
const failLostKeys = detail => {
  process.stdout.write(`${JSON.stringify({ error: detail, recovery: RECOVERY_NEW_HOME })}\n`);
  fail(`${detail}. ${LOST_KEYS_SENTENCE}`);
};

function readKey(file, what, openFd) {
  let fd,key,issue;
  try {
    fd=openFd??fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.uid!==process.getuid()||(stat.mode&0o777)!==0o600||stat.size!==32)issue=`${what} must be an owner-owned 32 byte regular file with mode 0600: ${file}`;
    else {
      const bytes=Buffer.alloc(33), n=fs.readSync(fd,bytes);
      if(n===32)key=bytes.subarray(0,32); else issue=`${what} changed during read: ${file}`;
    }
  } catch(error) { issue=error.code==='ENOENT'?`${what} is missing: ${file}`:`${what} could not be opened as a private regular file: ${file}`; }
  finally { if(fd!==undefined)fs.closeSync(fd); }
  if(issue)failLostKeys(issue);
  return key;
}

const hasTable = (db, name) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name) !== undefined;

const file = path.join(dataRoot, 'bridge.db');
if (!fs.existsSync(file)) fail(`no bridge.db in ${dataRoot}`);
// This diagnostic accepts the detached copies emitted by the backup recipe.
// A journal, WAL or shared-memory file may belong to state not represented
// by those exact copies. Never let SQLite interpret or clean it up here.
for (const [root, basename] of [[dataRoot, 'bridge.db'], [configRoot, 'as.sqlite'], [configRoot, 'workers-audit-checkpoint.sqlite']]) {
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const name = basename + suffix;
    // Live-config -wal/-shm are validated against their store in openConfigStore below; -journal and every data-root sidecar stay refused.
    if (liveConfig && root === configRoot && suffix !== '-journal') continue;
    if (fs.lstatSync(path.join(root, name), { throwIfNoEntry: false })) {
      fail(`archive-sqlite-sidecar: ${name}; use a fresh detached SQLite backup, not a live directory copy`);
    }
  }
}
// A live-config sidecar is trusted only when shown to belong to its store: WAL header, salts and the frame checksum chain must
// validate against the main file's page size, a committed page-1 frame must agree with the main header, and replaying the WAL
// must not change the schema (a stale/foreign WAL from another store does). The store is copied to a private scratch folder and
// only the copy is opened, so SQLite never writes or creates sidecar state in the config root; -shm is never copied (rebuilt).
function walChecksum(buf, s0, s1, bigEndian) {
  for (let i = 0; i + 8 <= buf.length; i += 8) {
    const x = bigEndian ? buf.readUInt32BE(i) : buf.readUInt32LE(i);
    const y = bigEndian ? buf.readUInt32BE(i + 4) : buf.readUInt32LE(i + 4);
    s0 = (s0 + x + s1) >>> 0; s1 = (s1 + y + s0) >>> 0;
  }
  return [s0, s1];
}
function validateWal(main, wal, name) {
  const bad = why => fail(`archive-sqlite-sidecar: ${name} does not belong to its store (${why}); refusing to bless or replay it`);
  if (wal.length < 32) bad('truncated WAL header');
  const magic = wal.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) bad('bad WAL magic');
  if (wal.readUInt32BE(4) !== 3007000) bad('unsupported WAL format');
  const pageSize = wal.readUInt32BE(8);
  const mainPageSize = main.length >= 18 ? (main.readUInt16BE(16) === 1 ? 65536 : main.readUInt16BE(16)) : 0;
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0 || pageSize !== mainPageSize) bad('WAL page size does not match the store');
  const bigEndian = magic === 0x377f0683;
  let [s0, s1] = walChecksum(wal.subarray(0, 24), 0, 0, bigEndian);
  if (s0 !== wal.readUInt32BE(24) || s1 !== wal.readUInt32BE(28)) bad('WAL header checksum mismatch');
  const salt1 = wal.readUInt32BE(16), salt2 = wal.readUInt32BE(20);
  // A transaction may write page 1 in any frame and commit in another, so page 1 is remembered per transaction and counts once its commit frame validates.
  let commits = 0, page1 = null, pending = null;
  for (let off = 32; off + 24 + pageSize <= wal.length; off += 24 + pageSize) {
    const frame = wal.subarray(off, off + 24 + pageSize);
    if (frame.readUInt32BE(8) !== salt1 || frame.readUInt32BE(12) !== salt2) break;
    [s0, s1] = walChecksum(frame.subarray(0, 8), s0, s1, bigEndian);
    [s0, s1] = walChecksum(frame.subarray(24), s0, s1, bigEndian);
    if (s0 !== frame.readUInt32BE(16) || s1 !== frame.readUInt32BE(20)) break;
    if (frame.readUInt32BE(0) === 1) pending = frame.subarray(24);
    if (frame.readUInt32BE(4) !== 0) { commits++; if (pending) page1 = pending; pending = null; }
  }
  // A WAL with a valid header and no committed frame holds nothing SQLite would use (a service stopped inside its first write): the main file is the state.
  if (commits === 0) return false;
  if (page1 && main.length >= 100) {
    // Identity fields of page 1 must agree, and a committed page 1 must not be older than the store's (change counter or schema cookie).
    for (const [a, b] of [[16, 18], [18, 20], [20, 21], [21, 24], [56, 60], [68, 72]])
      if (!page1.subarray(a, b).equals(main.subarray(a, b))) bad('WAL page 1 identity does not match the store header');
    const walCounter = page1.readUInt32BE(24), mainCounter = main.readUInt32BE(24);
    // In WAL mode a commit leaves the change counter alone while it can still change page 1 (database size), so equal counters with a different header are legitimate.
    if (walCounter < mainCounter && !page1.subarray(0, 100).equals(main.subarray(0, 100))) bad('stale WAL: older than the store');
    if (page1.readUInt32BE(40) < main.readUInt32BE(40)) bad('stale WAL: older schema cookie than the store');
  }
  return true;
}
function openConfigStore(file, basename) {
  const walFile = `${file}-wal`, shmFile = `${file}-shm`;
  const walStat = fs.lstatSync(walFile, { throwIfNoEntry: false });
  const shmStat = fs.lstatSync(shmFile, { throwIfNoEntry: false });
  for (const [stat, name] of [[walStat, `${basename}-wal`], [shmStat, `${basename}-shm`]]) if (stat && !stat.isFile()) fail(`archive-sqlite-sidecar: ${name} is not a regular file; refusing`);
  if (!fs.existsSync(file)) {
    if (walStat || shmStat) fail(`archive-sqlite-sidecar: orphan ${basename}${walStat ? '-wal' : '-shm'} with no ${basename} store; refusing`);
    return null;
  }
  // The login-token database of a live settings folder is rewritten by the running service, so a raw read can mix two states. SQLite's
  // own reader gives a private consistent copy, and only that copy is opened here. Archives and copied folders keep the raw path below.
  if (liveConfig && !rawTokenStore && basename === 'as.sqlite') {
    try {
      const snapshot = snapshotSqlite(file, { scratchDirectory: os.tmpdir() });
      scratchDirs.add(path.dirname(snapshot.path));
      const cleanup = () => { snapshot.cleanup(); scratchDirs.delete(path.dirname(snapshot.path)); };
      try { return { db: new DatabaseSync(snapshot.path, { readOnly: true }), cleanup }; } catch (error) { cleanup(); throw error; }
    } catch (error) { fail(`${error.code ?? 'token_store_unreadable'}: ${error.message}`); }
  }
  const walSize = walStat?.size ?? 0;
  // A -shm beside an empty or missing -wal is what a cleanly closed WAL store leaves behind (the index is rebuilt on open and holds no committed data), so it is accepted; only a non-empty -wal carries data to validate.
  const main = fs.readFileSync(file);
  let wal = walSize > 0 ? fs.readFileSync(walFile) : null;
  if (wal && !validateWal(main, wal, `${basename}-wal`)) wal = null;
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dalan-restore-check-'));
  fs.chmodSync(scratch, 0o700);
  scratchDirs.add(scratch);
  const cleanup = () => { fs.rmSync(scratch, { recursive: true, force: true }); scratchDirs.delete(scratch); };
  try {
    const copy = path.join(scratch, basename);
    fs.writeFileSync(copy, main, { mode: 0o600 });
    if (wal) {
      // Schema binding: replay must not change sqlite_master, or the WAL came from another (or an older-schema) store.
      const schemaOf = dbFile => { const d = new DatabaseSync(dbFile); try { return JSON.stringify(d.prepare('SELECT type,name,rootpage,sql FROM sqlite_master ORDER BY type,name').all()); } finally { d.close(); } };
      const mainSchema = schemaOf(copy);
      fs.writeFileSync(`${copy}-wal`, wal, { mode: 0o600 });
      if (schemaOf(copy) !== mainSchema) fail(`archive-sqlite-sidecar: ${basename}-wal changes the store schema; it is stale or foreign and is refused`);
    }
    return { db: new DatabaseSync(copy, { readOnly: true }), cleanup };
  } catch (error) { cleanup(); throw error; }
}
const db = new DatabaseSync(file, { readOnly: true });
try {
  const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
  if (integrity !== 'ok') fail(`bridge.db integrity_check: ${integrity}`);
  const version = db.prepare('PRAGMA user_version').get().user_version;
  const report = {
    bridge_db: 'ok',
    schema: version,
    // This command checks only what is present in the copy. Its own report
    // cannot attest the latest external history or fence a previous writer.
    restore_qualification: {
      status: 'archive-only',
      independent_latest_history: 'not-verified',
      previous_writer_stop: 'not-verified',
      target_requalification: 'not-verified',
    },
  };
  // An archive from a newer Dalan cannot be opened by this one; an older one is upgraded (with a kept copy) on first start.
  if (version > SUPPORTED_SCHEMA_VERSION) {
    report.warning = `this archive is from a newer Dalan (schema ${version}, this install supports ${SUPPORTED_SCHEMA_VERSION}); install that version to restore it`;
  } else if (version > 0 && version < SUPPORTED_SCHEMA_VERSION) {
    report.warning = `this archive is from an older Dalan (schema ${version}); it will be upgraded to ${SUPPORTED_SCHEMA_VERSION} on first start, and a pre-upgrade copy (bridge.db.pre-v${version}-<UTC time>.bak) is kept`;
  }
  if (report.warning) process.stderr.write(`restore-check: warning: ${report.warning}\n`);
  // The same test the bridge applies when it opens the store: schema 52 or newer, or the storage marker table, means encrypted.
  if (version >= 52 || hasTable(db, 'subscription_storage_meta')) {
    const codec = new SubscriptionCodec(readKey(path.join(`${fs.realpathSync(file)}.secrets`, 'storage.key'), 'subscription storage key', storageKeyFd));
    try {
      const marker = db.prepare('SELECT verifier FROM subscription_storage_meta WHERE id=1').get();
      if (!marker || codec.open(marker.verifier, 'verifier') !== 'dot-bridge subscriptions v1') throw new Error();
      const subscriptions = db.prepare('SELECT id,secret,connection FROM subscriptions').all();
      for (const sub of subscriptions) {
        codec.open(sub.secret, `subscriptions:${sub.id}:secret`);
        if (sub.connection !== null) codec.open(sub.connection, `subscriptions:${sub.id}:connection`);
      }
      report.subscription_secrets_decrypted = subscriptions.length;
    } catch { failLostKeys('subscription storage cannot be decrypted with the restored key'); }
  } else {
    report.subscription_encryption = 'none (database from before the key existed; no key needed)';
  }
  if (requestId) {
    const row = db.prepare('SELECT status FROM assignments WHERE request_id=?').get(requestId);
    if (!row) fail(`request ${requestId} is not in the restored bridge.db`);
    report.request = { request_id: requestId, status: row.status };
  } else {
    report.assignments = db.prepare('SELECT count(*) n FROM assignments').get().n;
  }
  // The authorization store keeps its own key beside as.sqlite; its marker table says whether the key is required.
  const authOpened = openConfigStore(path.join(configRoot, 'as.sqlite'), 'as.sqlite');
  if (authOpened) {
    const auth = authOpened.db;
    try {
      const integrityAuth = auth.prepare('PRAGMA integrity_check').get().integrity_check;
      if (integrityAuth !== 'ok') fail(`as.sqlite integrity_check: ${integrityAuth}`);
      if (hasTable(auth, 'as_storage_meta')) {
        const key = readKey(path.join(configRoot, 'as-storage.key'), 'authorization storage key');
        // The store's own start authenticates the verifier and every sealed row; do the same, read-only.
        try {
          const marker = auth.prepare('SELECT verifier FROM as_storage_meta WHERE id=1').get();
          if (!marker || openAsValue(key, marker.verifier, 'verifier') !== 'dot-bridge storage v1') throw new Error();
          for (const row of auth.prepare('SELECT model,id,payload FROM oidc').all()) openAsValue(key, row.payload, `oidc:${row.model}:${row.id}`);
          for (const [table, column] of [['connections', 'connection_id'], ['pairings', 'code']]) {
            for (const row of auth.prepare(`SELECT ${column} AS id,resource FROM ${table}`).all()) openAsValue(key, row.resource, `${table}:${row.id}`);
          }
        } catch { failLostKeys('authorization storage cannot be decrypted with the restored key'); }
        report.as_sqlite = 'ok, key verified';
      }
      else report.as_sqlite = 'ok';
    } finally { auth.close(); authOpened.cleanup(); }
  }
  // Persistent audit state: the checkpoint must open, or the worker audit fails closed at the next start.
  const checkpointOpened = openConfigStore(path.join(configRoot, 'workers-audit-checkpoint.sqlite'), 'workers-audit-checkpoint.sqlite');
  if (checkpointOpened) {
    const checkpoint = checkpointOpened.db;
    try {
      const integrityAudit = checkpoint.prepare('PRAGMA integrity_check').get().integrity_check;
      if (integrityAudit !== 'ok') fail(`workers-audit-checkpoint.sqlite integrity_check: ${integrityAudit}`);
      report.audit_checkpoint = hasTable(checkpoint, 'checkpoint') && checkpoint.prepare('SELECT 1 FROM checkpoint WHERE id=1').get() ? 'ok, recorded' : 'ok, empty';
    } finally { checkpoint.close(); checkpointOpened.cleanup(); }
  }
  process.stdout.write(`${JSON.stringify(report)}\n`);
} finally { db.close(); }
