import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sealFile, ownerKeyRequired } from './upgrade-snapshot.mjs';
import { defaultWitnessRoot, historyState, homeIdOf, issuerGeneration, writeWitness } from './restore-witness.mjs';

const KEEP = 3;
export const stampOf = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
export const PRE_UPGRADE_SUFFIX = /\.pre-v(\d+)-(\d{8}T\d{6}Z)(?:-(\d+))?\.bak$/;

// Overwrite a plain scratch copy in 1 MiB chunks, without following a link, then remove it. The removal runs even when the overwrite fails
// (a full or copy-on-write disk), so no plain copy is left behind. Shared by the pre-upgrade copy and `dalan backup` (db-backup.mjs).
export function discardScratch(file) {
  try {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
    try {
      const size = fs.fstatSync(fd).size, zeros = Buffer.alloc(Math.min(size, 1 << 20));
      for (let at = 0; at < size; at += zeros.length) fs.writeSync(fd, zeros, 0, Math.min(zeros.length, size - at), at);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  } catch { /* the removal below still runs */ }
  try { fs.unlinkSync(file); } catch { /* already gone */ }
}

// The scratch copies a process that stopped mid-copy left beside `filename` (`.bridge.db.sealing-<pid>-<ms>` from the pre-upgrade copy,
// `.bridge.db.backup-sealing-<pid>-<ms>` from `dalan backup`) are plain copies of the database that nothing else removes. The Store removes them
// when it opens. A copy whose process still runs (or is this one) is being written now and is kept.
export function sweepStaleScratch(filename) {
  const dir = path.dirname(filename), pattern = new RegExp(`^\\.${path.basename(filename).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(?:backup-)?sealing-(\\d+)-\\d+$`);
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const pid = Number(pattern.exec(name)?.[1] ?? 0);
    if (!pid || pid === process.pid) continue;
    try { process.kill(pid, 0); continue; } catch (error) { if (error.code !== 'ESRCH') continue; }
    discardScratch(path.join(dir, name));
  }
}

// A consistent, encrypted copy of the database, taken before an upgrade changes its schema: `bridge.db.pre-v<old>-<UTC stamp>.bak`, mode 0600.
// `key` is the owner's snapshot key (see upgrade-snapshot.mjs); with none this refuses with `owner_key_required` and writes nothing, never a plain copy.
// The copy is made with VACUUM INTO into a private scratch file in the same folder, checked (integrity_check and the history digest), sealed, and the
// scratch file is overwritten and removed. A witness checkpoint of the same state is then recorded outside the home. When any step fails the caller
// must not migrate, so this throws a message that names the path and the likely cause. Only the 3 newest copies are kept.
export function backupBeforeMigration(db, filename, oldVersion, { now = Date.now(), key = null, witnessRoot, configRoot = null } = {}) {
  if (!key) throw ownerKeyRequired('no storage key was given for the pre-upgrade copy.');
  const dir = path.dirname(filename), base = path.basename(filename), stamp = stampOf(now);
  let dest = path.join(dir, `${base}.pre-v${oldVersion}-${stamp}.bak`);
  for (let n = 1; fs.existsSync(dest); n++) dest = path.join(dir, `${base}.pre-v${oldVersion}-${stamp}-${n}.bak`);
  const scratch = path.join(dir, `.${base}.sealing-${process.pid}-${now}`);
  try {
    // SQLite accepts an empty target file, so the copy never exists with wider permissions than 0600.
    fs.closeSync(fs.openSync(scratch, 'wx', 0o600));
    db.prepare('VACUUM INTO ?').run(scratch);
    const state = historyState(scratch);
    const issuer = issuerGeneration(configRoot);
    const check = new DatabaseSync(scratch, { readOnly: true });
    try { const result = check.prepare('PRAGMA integrity_check').get().integrity_check; if (result !== 'ok') throw new Error(`the copy failed integrity_check (${result})`); } finally { check.close(); }
    sealFile(scratch, dest, key, { kind: 'pre-upgrade', schema: oldVersion, created_at: new Date(now).toISOString(), issuer_generation: issuer, high_water: state.high_water, history_digest: state.history_digest });
    writeWitness(witnessRoot ?? defaultWitnessRoot(filename, { adopt: true }), homeIdOf(filename), { kind: 'pre-upgrade', state, issuer, copy: path.basename(dest) });
  } catch (error) {
    try { fs.unlinkSync(dest); } catch { /* nothing was created */ }
    if (error.code === 'witness_unavailable' || error.code === 'owner_key_required') throw Object.assign(new Error(`pre_upgrade_backup_failed: ${error.message} The database was not upgraded.`), { code: error.code });
    throw new Error(`pre_upgrade_backup_failed: could not copy the database (schema ${oldVersion}) to ${dest} before upgrading it, so it was not upgraded: ${error.message}. Free disk space in ${dir} or make it writable, then start again.`);
  } finally {
    discardScratch(scratch);
  }
  const copies = fs.readdirSync(dir).filter(name => name.startsWith(`${base}.pre-v`)).map(name => ({ name, m: PRE_UPGRADE_SUFFIX.exec(name.slice(base.length)) }))
    .filter(entry => entry.m).sort((a, b) => b.m[2].localeCompare(a.m[2]) || Number(b.m[3] ?? 0) - Number(a.m[3] ?? 0));
  for (const old of copies.slice(KEEP)) fs.unlinkSync(path.join(dir, old.name));
  return dest;
}
