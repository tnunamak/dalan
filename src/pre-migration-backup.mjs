import {witnessCopyFailure} from './witness-write-outcome.mjs';
import { RECOVERY_CONFIG_MANIFEST_VERSION, recoveryConfigProof } from './service-recovery-custody.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sealFile, ownerKeyRequired, verifySealedFile } from './upgrade-snapshot.mjs';
import { SCRATCH_STALE_MS, scratchRemovable } from './scratch-rules.mjs';
import { sweepStaleSnapshots } from './as-snapshot.mjs';
import { defaultWitnessRoot, historyState, homeIdOf, issuerGeneration, writeWitness, witnessedBackupCopies } from './restore-witness.mjs';

const KEEP = 3;
export const stampOf = ms => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
export const PRE_UPGRADE_SUFFIX = /\.(?:update-)?pre-v(\d+)-(\d{8}T\d{6}Z)(?:-(\d+))?(?:-u[a-f0-9]{32})?\.bak$/;

// Overwrite a plain scratch copy in 1 MiB chunks, without following a link, then remove it. The removal runs even when the overwrite fails
// (a full or copy-on-write disk), so no plain copy is left behind. Shared by the pre-upgrade copy and `dalan backup` (db-backup.mjs).
// The overwrite advances by the bytes `writeSync` reports, so a short write leaves nothing un-overwritten, and re-reads the size once
// past the initial size, so a file that grew is covered too. The chase is bounded to that one re-check: a writer that keeps appending
// cannot hang this (and with it Store open or the backup `finally`) forever; whatever it appends after the re-check is removed by the
// unlink below rather than overwritten. A removal that fails is retried; if the file is still there, this throws `scratch_not_removed`
// naming it.
export function discardScratch(file) {
  try {
    const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW);
    try {
      const zeros = Buffer.alloc(1 << 20);
      let size = fs.fstatSync(fd).size, rechecked = false;
      for (let at = 0; at < size || !rechecked; ) {
        if (at >= size) { rechecked = true; size = fs.fstatSync(fd).size; continue; }
        const wrote = fs.writeSync(fd, zeros, 0, Math.min(zeros.length, size - at), at);
        if (wrote <= 0) break;
        at += wrote;
      }
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
  } catch { /* the removal below still runs */ }
  let failure = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.unlinkSync(file); return; } catch (error) { if (error.code === 'ENOENT') return; failure = error; }
  }
  throw Object.assign(new Error(`scratch_not_removed: the plain scratch copy ${file} could not be removed (${failure.message}). Remove it by hand.`), { code: 'scratch_not_removed' });
}

// A sealing run takes seconds to minutes; the rule for when a copy left by a stopped process may go is in scratch-rules.mjs.
export { SCRATCH_STALE_MS };

// The scratch copies a process that stopped mid-copy left beside `filename` (`.bridge.db.sealing-<pid>-<ms>` from the pre-upgrade copy,
// `.bridge.db.backup-sealing-<pid>-<ms>` from `dalan backup`) are plain copies of the database that nothing else removes, and so are the
// private login-token snapshot folders (`dalan-as-snapshot-<pid>-<ms>-*`, as-snapshot.mjs). The Store removes them when it opens.
export function sweepStaleScratch(filename, { now = Date.now() } = {}) {
  const dir = path.dirname(filename), pattern = new RegExp(`^\\.${path.basename(filename).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.(?:backup-)?sealing-(\\d+)-(\\d+)$`);
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const found = pattern.exec(name), pid = Number(found?.[1] ?? 0), stamp = Number(found?.[2] ?? 0);
    if (!scratchRemovable(pid, stamp, now)) continue;
    try { discardScratch(path.join(dir, name)); } catch { /* retried at the next open */ }
  }
  sweepStaleSnapshots(dir, { now });
}

// A consistent, encrypted copy of the database, taken before an upgrade changes its schema: `bridge.db.pre-v<old>-<UTC stamp>.bak`, mode 0600.
// `key` is the owner's snapshot key (see upgrade-snapshot.mjs); with none this refuses with `owner_key_required` and writes nothing, never a plain copy.
// The copy is made with VACUUM INTO into a private scratch file in the same folder, checked (integrity_check and the history digest), sealed, and the
// scratch file is overwritten and removed. A witness checkpoint of the same state is then recorded outside the home. When any step fails the caller
// must not migrate, so this throws a message that names the path and the likely cause. Only the 3 newest copies are kept.
export function backupBeforeMigration(db, filename, oldVersion, { now = Date.now(), key = null, witnessRoot, configRoot = null, managedUpdate = false, updateBackupId = null } = {}) {
  if (!key) throw ownerKeyRequired('no storage key was given for the pre-upgrade copy.');
  const dir = path.dirname(filename), base = path.basename(filename), stamp = stampOf(now);
  const prefix=managedUpdate?"update-pre-v":"pre-v";
  // The witness already binds the exact filename. A transaction-bound name lets
  // retention distinguish this migration's copy from a different managed update.
  const tag=managedUpdate&&/^[a-f0-9]{32}$/.test(updateBackupId??'')?'-u'+updateBackupId:'';
  let dest = path.join(dir, `${base}.${prefix}${oldVersion}-${stamp}${tag}.bak`);
  for (let n = 1; fs.lstatSync(dest,{throwIfNoEntry:false}); n++) dest = path.join(dir, `${base}.${prefix}${oldVersion}-${stamp}-${n}${tag}.bak`);
  const scratch = path.join(dir, `.${base}.sealing-${process.pid}-${now}`);
  let witnessing=false;
  const witnesses=()=>witnessRoot??defaultWitnessRoot(filename,{adopt:true});
  let tokenStoreUnproved=false;
  const configProofOrNull=()=>{
    try { return recoveryConfigProof(configRoot,key,{scratchDirectory:dir}); }
    catch(error) { if(error.code?.startsWith('token_store_')) { tokenStoreUnproved=true; return null; } throw error; }
  };
  try {
    // The login-token database is not something this upgrade changes. When it cannot be proved (marker in cleanup, no marker table, an empty
    // file, a leftover sidecar without the file, a missing storage key, busy, unreadable), the copy records no configuration generation:
    // it is archive-only, which is what a copy with no configuration proof already means. Every other refusal still stops the upgrade.
    let proof=configProofOrNull();
    // SQLite accepts an empty target file, so the copy never exists with wider permissions than 0600.
    fs.closeSync(fs.openSync(scratch, 'wx', 0o600));
    db.prepare('VACUUM INTO ?').run(scratch);
    const state = historyState(scratch);
    const issuer = issuerGeneration(configRoot);
    const check = new DatabaseSync(scratch, { readOnly: true });
    try { const result = check.prepare('PRAGMA integrity_check').get().integrity_check; if (result !== 'ok') throw new Error(`the copy failed integrity_check (${result})`); } finally { check.close(); }
    // One unproved read, before or after the copy, makes the copy archive-only. Only two proved reads can show a change.
    const after=tokenStoreUnproved?null:configProofOrNull();
    if(tokenStoreUnproved)proof=null;
    else if((after?.generation??null)!==(proof?.generation??null))
      throw Object.assign(new Error('the owner settings changed while the database was copied; start again'),{code:'owner_configuration_changed'});
    const config_generation=proof?.generation??null;
    sealFile(scratch, dest, key, { kind: 'pre-upgrade', ...(managedUpdate?{managed_update:true}:{}), backup_scope: 'database_only', config_manifest_version: RECOVERY_CONFIG_MANIFEST_VERSION, config_generation, ...(proof?.token_store?{token_store_binding:proof.token_store}:{}), schema: oldVersion, created_at: new Date(now).toISOString(), issuer_generation: issuer, high_water: state.high_water, history_digest: state.history_digest });
    witnessing=true;
    writeWitness(witnesses(), homeIdOf(filename), { kind: 'pre-upgrade', state, issuer, copy: path.basename(dest) });
  } catch (error) {
    if(witnessing) {
      const failure=witnessCopyFailure(error,dest,()=>fs.unlinkSync(dest));
      failure.message+=' The database was not upgraded.';
      throw failure;
    }
    if(error.code==='snapshot_publication_unconfirmed')
      throw Object.assign(new Error(`pre_upgrade_backup_failed: ${error.message} The database was not upgraded. Existing copies were kept; verify custody before using them.`),{code:error.code});
    if (error.code!=='EEXIST') try { fs.unlinkSync(dest); } catch { /* nothing was created */ }
    // A named refusal (not a disk error such as ENOSPC) has a cause that more disk space does not fix.
    if(/^[a-z][a-z_]*$/.test(error.code??''))
      throw Object.assign(new Error(`pre_upgrade_backup_failed: the database (schema ${oldVersion}) was not upgraded: ${error.message}`),{code:error.code});
    throw new Error(`pre_upgrade_backup_failed: could not copy the database (schema ${oldVersion}) to ${dest} before upgrading it, so it was not upgraded: ${error.message}. Free disk space in ${dir} or make it writable, then start again.`);
  } finally {
    discardScratch(scratch);
  }
  if(managedUpdate) return dest; // The verified updater, not diagnosis/startup, owns retention for this family.
  try {
    const recorded=witnessedBackupCopies(witnesses(),homeIdOf(filename));
    const copies=fs.readdirSync(dir).filter(name=>name.startsWith(`${base}.pre-v`)).map(name=>({name,m:PRE_UPGRADE_SUFFIX.exec(name.slice(base.length))}))
      .filter(entry=>entry.m).sort((a,b)=>b.m[2].localeCompare(a.m[2])||Number(b.m[3]??0)-Number(a.m[3]??0));
    const verified=[];
    for(const {name} of copies)try {
      const file=path.join(dir,name),before=fs.lstatSync(file),receipt=recorded.get(name),header=verifySealedFile(file,key),after=fs.lstatSync(file);
      if(receipt?.kind!=='pre-upgrade'||header.kind!==receipt.kind||header.schema!==receipt.schema||header.history_digest!==receipt.history_digest||
          before.ino!==after.ino||before.dev!==after.dev||before.size!==after.size||before.ctimeMs!==after.ctimeMs||before.mtimeMs!==after.mtimeMs)continue;
      verified.push({file,stat:after});
    } catch { /* an unqualified copy neither counts nor gets removed */ }
    if(verified.some(row=>row.file===dest)) {
      const older=verified.filter(row=>row.file!==dest);
      for(const {file,stat} of older.slice(KEEP-1)) {
        const seen=fs.lstatSync(file);
        if(seen.ino===stat.ino&&seen.dev===stat.dev&&seen.size===stat.size&&seen.ctimeMs===stat.ctimeMs&&seen.mtimeMs===stat.mtimeMs)
          fs.unlinkSync(file);
      }
    }
  } catch { /* retention must not dispose of copies on an unverified inventory */ }
  return dest;
}
