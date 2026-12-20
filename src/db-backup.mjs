// Backup and restore of the bridge database file (`dalan backup`, `dalan restore`). No server, no network.
// A copy is made with VACUUM INTO, so it is complete and consistent while the bridge runs, and a witness checkpoint of its state is recorded outside
// the home (restore-witness.mjs). A restore stages the copy, checks it, and only then moves the current database aside under a kept name and swaps
// the copy in, while a fence keeps every other writer out of the Store; nothing here deletes a database.
import {assertManagedRestoreCoverage,activateStagedDatabase,assertBridgeDatabaseOpen,openBridgeDatabase,openExistingBridgeDatabase,present,restoreRecoveryRequired,withBridgeDatabaseNamespace} from './restore-start-fence.mjs';
import {witnessCopyFailure} from './witness-write-outcome.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { PRE_UPGRADE_SUFFIX, discardScratch, stampOf } from './pre-migration-backup.mjs';
import { isSealed, openSealed, readOwnerKey, readSealedHeader, sealFile, snapshotKey } from './upgrade-snapshot.mjs';
import { checkRestore, checkAdmissionSnapshot, defaultWitnessRoot, historyState, homeIdOf, issuerGeneration, writeWitness } from './restore-witness.mjs';
import { archiveRefusal, isArchive, markArchive } from './archive-marker.mjs';
import { acquireSubscriptionStorage } from './subscription-storage.mjs';
import { carryLiveHighWater } from './w4-restore.mjs';
import { RECOVERY_CONFIG_MANIFEST_VERSION, supportedRecoveryConfigManifest, legacyRecoveryConfigGeneration, recoveryConfigGeneration, verifyRecoveryArtifacts } from './service-recovery-custody.mjs';

const MANUAL_SUFFIX = /\.(?:update-)?backup-(\d{8}T\d{6}Z)(?:-(\d+))?\.bak$/;
const SIDECARS = ['-wal', '-shm', '-journal'];
const isoOfStamp = s => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`;
const fail = (code, message) => Object.assign(new Error(message), { code });

// Version labels are diagnostic data, not restore authority. In particular,
// the copy maker does not necessarily write the schema inside that copy.
const releaseLabel=value=>typeof value==='string'&&value.length<=80&&
  /^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$/.test(value)?value:null;
function releaseField(record,key) {
  const raw=record?.[key], value=releaseLabel(raw);
  return {value,unreadable:value===null&&(raw!=null||record?.[`${key}_unreadable`]===true)};
}
function readStagedSchemaRelease(db) {
  try {
    if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='bridge_state'").get())return {};
    const row=db.prepare('SELECT value FROM bridge_state WHERE key=?').get('schema_written_by_release');
    if(!row)return {};
    const field=releaseField({schema_release:row.value},'schema_release');
    return {schema_release:field.value,...(field.unreadable?{schema_release_unreadable:true}:{})};
  } catch { return {schema_release:null,schema_release_unreadable:true}; }
}
export function restoreReleaseFields(header,staged) {
  const made=releaseField(header,'created_by_release');
  const writer=releaseField(header??staged,'schema_release');
  const stagedUnreadable=(!header||writer.value===null&&!writer.unreadable)&&
    releaseField(staged,'schema_release').unreadable;
  return {created_by_release:made.value,...(made.unreadable?{created_by_release_unreadable:true}:{}),
    schema_release:writer.value,...(writer.unreadable||stagedUnreadable?{schema_release_unreadable:true}:{}),
    ...(stagedUnreadable?{schema_release_unreadable_source:'staged_database'}:{})};
}
export function restoreWriterAdvice(schema,releases) {
  const writer=releaseLabel(releases.schema_release);
  if(writer)return `Dalan ${writer}, the release that wrote schema ${schema}`;
  if(releases.schema_release_unreadable) {
    const where=releases.schema_release_unreadable_source==='staged_database'?'the staged database':'the copy header';
    return `the Dalan version that wrote that schema (its writer record in ${where} is unreadable)`;
  }
  return 'the Dalan version that wrote that schema (its writer is not recorded in this copy)';
}

// Read what a database file holds without changing it. A file that is not a SQLite database gives `error`.
export function inspectDatabase(file, { integrity = false, writerIfNewerThan } = {}) {
  let db;
  try {
    const sealed = readSealedHeader(file);
    if (sealed) return { schema: Number.isSafeInteger(sealed.header.schema)&&sealed.header.schema>0?sealed.header.schema:null, has_jobs_table: true, size: fs.statSync(file).size, encrypted: true };
    db = new DatabaseSync(file, { readOnly: true });
    const schema = db.prepare('PRAGMA user_version').get().user_version;
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const info = { schema, has_jobs_table: tables.has('assignments'), size: fs.statSync(file).size, archive: isArchive(db) };
    if (integrity) info.integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
    if(info.integrity==='ok'&&info.has_jobs_table&&!info.archive&&schema>writerIfNewerThan)
      Object.assign(info,readStagedSchemaRelease(db));
    return info;
  } catch (error) {
    return { error: error.message, size: fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0 };
  } finally { db?.close(); }
}

// `dalan backup`: a consistent copy of the live database at `out`, mode 0600, sealed to the owner's storage key like a pre-upgrade copy
// (v3: an owner-encrypted snapshot, key custody with the owner). With no usable key it refuses with `owner_key_required` and writes nothing,
// never a plain copy. The plain copy exists only as a scratch file beside the live database, which already holds the same bytes; it is
// checked there, sealed to `out`, then overwritten and removed. `dalan restore` opens sealed copies with the same key.
export function backupDatabase(dbFile, { out, now = Date.now(), witnessRoot, configRoot = null, managedUpdate = false, scratchDirectory = null, managedHome } = {}) {
  if(!assertBridgeDatabaseOpen(dbFile,{allowPristine:true,managedHome}))throw fail('no_database',`there is no bridge database at ${dbFile}; check DALAN_HOME`);
  const dir = path.dirname(dbFile), base = path.basename(dbFile), stamp = stampOf(now);
  const prefix=managedUpdate?"update-backup":"backup";
  let dest = out ? path.resolve(out) : path.join(dir, `${base}.${prefix}-${stamp}.bak`);
  if (!out) for (let n = 1; fs.existsSync(dest); n++) dest = path.join(dir, `${base}.${prefix}-${stamp}-${n}.bak`);
  if (fs.existsSync(dest)) throw fail('backup_exists', `${dest} already exists; choose another --out so an earlier backup is not overwritten`);
  if (!fs.statSync(path.dirname(dest), { throwIfNoEntry: false })?.isDirectory()) throw fail('backup_failed', `the folder ${path.dirname(dest)} does not exist; create it first`);
  const source = openBridgeDatabase(dbFile,{managedHome});
  try { source.exec('PRAGMA busy_timeout=30000'); }
  catch (error) { source.close(); throw error; }
  // A read-only archive is not a database to back up: its copy would carry no history a restore could trust, and a checkpoint of it would mislead.
  let archived = false;
  try { archived = isArchive(source); } catch { /* an unreadable file fails below, in VACUUM */ }
  if (archived) { source.close(); throw archiveRefusal(); }
  let key;
  try { key = snapshotKey(readOwnerKey(dbFile)); }
  catch (error) {
    source.close();
    const detail = String(error.message).replace(/^owner_key_required: /, '').split(' The pre-upgrade copy')[0];
    throw fail('owner_key_required', `owner_key_required: ${detail} A backup is encrypted to the owner's storage key, so Dalan will not make one without it, and will not fall back to a plain copy. Restore bridge.db.secrets/storage.key from your key backup (see docs/operations.md#backups), then try again. Nothing was written.`);
  }
  const scratch = path.join(scratchDirectory??dir, `.${base}.backup-sealing-${process.pid}-${now}`);
  let info, state, issuer, config_generation, scratchMade = false;
  try {
    try {
      config_generation=recoveryConfigGeneration(configRoot,key);
      // SQLite accepts an empty target file, so the scratch copy never exists with wider permissions than 0600.
      fs.closeSync(fs.openSync(scratch, 'wx', 0o600));
      scratchMade = true;
      source.prepare('VACUUM INTO ?').run(scratch);
    } catch (error) {
      throw fail('backup_failed', `could not copy the database to ${dest}: ${error.message}. Check that ${dir} has free space for one copy of the database and that the folder is writable.`);
    } finally { source.close(); }
    info = inspectDatabase(scratch, { integrity: true });
    if (info.error || info.integrity !== 'ok') throw fail('backup_failed', `the copy for ${dest} did not pass its own check (${info.error ?? info.integrity}); nothing was kept. Try again.`);
    state = historyState(scratch);
    issuer = issuerGeneration(configRoot);
    if(recoveryConfigGeneration(configRoot,key)!==config_generation)throw fail('restore_config_unverified','Owner configuration changed during backup; no backup was published.');
    try { sealFile(scratch, dest, key, { kind: 'backup', ...(managedUpdate?{managed_update:true}:!out?{managed_manual:true}:{}), backup_scope:'database_only', config_manifest_version: RECOVERY_CONFIG_MANIFEST_VERSION, config_generation, schema: info.schema, created_at: new Date(now).toISOString(), issuer_generation: issuer, high_water: state.high_water, history_digest: state.history_digest }); }
    catch (error) {
      // The snapshot writer owns its temporary name; the destination could
      // predate this attempt or have landed with unconfirmed publication.
      throw fail(error.code==='snapshot_publication_unconfirmed'?error.code:'backup_failed',
        `could not write the encrypted copy to ${dest}: ${error.message}. Check that the folder is writable and has free space.`);
    }
  } finally {
    if (scratchMade) discardScratch(scratch);
  }
  // An uncertain link can already name the exact copy; keep it for reconciliation.
  let witness;
  try { witness=writeWitness(witnessRoot??defaultWitnessRoot(dbFile,{adopt:true}),homeIdOf(dbFile),{kind:'backup',state,issuer,copy:path.basename(dest)}); }
  catch(error) {throw witnessCopyFailure(error,dest,()=>fs.unlinkSync(dest));}
  return {path:dest,size:fs.statSync(dest).size,schema:info.schema,encrypted:true,witness_generation:witness.witness_generation,
    ...(witness.witness_prune_pending?{witness_prune_pending:true}:{})};
}

// Pre-upgrade copies and manual backups beside the database (and in `extraDirs`), newest first.
export function listCopies(dbFile, supported, { extraDirs = [] } = {}) {
  const base = path.basename(dbFile), entries = [];
  // Beside the database only the names this tool makes count. In a folder the person names (a backup disk), any Dalan database counts,
  // because `dalan backup --out` takes any file name.
  for (const [dir, anyName] of [[path.dirname(dbFile), false], ...extraDirs.map(dir => [dir, true])]) {
    let names;
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const name of names) {
      const pre = !anyName && name.startsWith(`${base}.`) ? PRE_UPGRADE_SUFFIX.exec(name.slice(base.length)) : null;
      const man = pre || anyName || !name.startsWith(`${base}.`) ? null : MANUAL_SUFFIX.exec(name.slice(base.length));
      const match = pre ?? man;
      if (!match && !anyName) continue;
      const file = path.join(dir, name), stat = fs.statSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || (anyName && (SIDECARS.some(tail => name.endsWith(tail)) || file === dbFile))) continue;
      const info = inspectDatabase(file);
      const readable = !info.error && info.has_jobs_table && (info.schema > 0 || (info.encrypted && info.schema === null));
      if (anyName && !readable) continue;
      const at = match ? isoOfStamp(match[pre ? 2 : 1]) : stat.mtime.toISOString().replace(/\.\d+Z$/, 'Z');
      entries.push({ path: file, kind: pre ? 'pre-upgrade' : 'backup', at, seq: Number(match?.[pre ? 3 : 2] ?? 0),
        size: stat.size, schema: info.error ? null : info.schema, ...(info.encrypted ? { encrypted: true } : {}),
        openable: readable && !info.archive && info.schema !== null && info.schema <= supported,
        ...(!readable ? { problem: 'not a readable Dalan database' } : info.archive ? { problem: 'read-only archive, not restorable' } : info.schema === null ? { problem: 'sealed copy does not record its schema; opening it checks the schema inside' } : info.schema > supported ? { problem: `schema ${info.schema} is newer than this Dalan supports (${supported})` } : {}) });
    }
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq || b.path.localeCompare(a.path)).map(({ seq, ...rest }) => rest);
}

// The fix sentence for a database that is newer than this Dalan, used by the refusal in store.mjs. Never throws.
export function schemaRefusalFix(dbFile, supported) {
  try {
    const copies = dbFile ? listCopies(dbFile, supported).filter(entry => entry.openable || (entry.encrypted && entry.schema === null)) : [];
    // Recommend a copy only when the plan-mode witness check `dalan restore` runs would pass for it: work committed
    // after the copy (or a copy the newest checkpoint does not record) makes that restore refuse, so naming it
    // would send the owner to a dead end.
    const dir = path.dirname(path.resolve(dbFile)), share = path.dirname(dir);
    const inHome = ['dalan', 'dot-bridge'].includes(path.basename(dir)) && path.basename(share) === 'share' && path.basename(path.dirname(share)) === '.local';
    const issuer = issuerGeneration(inHome ? path.join(path.dirname(path.dirname(share)), '.config', 'dalan') : null);
    for (const copy of copies) {
      let stage = null;
      try {
        const file = isSealed(copy.path) ? (stage = stageCopy(copy.path, dbFile)).staged : copy.path;
        const stagedSchema = inspectDatabase(file).schema;
        if (!(stagedSchema > 0) || stagedSchema > supported) continue;
        const candidate = historyState(file), header = readSealedHeader(copy.path)?.header;
        if (header && ((header.schema!==undefined&&header.schema!==stagedSchema)||(header.history_digest && header.history_digest !== candidate.history_digest))) continue;
        let live = null;
        try { live = historyState(dbFile, { shape: candidate.fact_shape }); } catch { /* checkRestore refuses an unreadable live database */ }
        checkRestore({ witnessRoot: defaultWitnessRoot(dbFile), homeId: homeIdOf(dbFile), candidate, issuer, live });
        return `Fix: stop the service, then run \`dalan restore ${copy.path}\` to go back to the copy made at ${copy.at} (schema ${stagedSchema}); \`dalan restore --list\` shows every copy. Or install the Dalan version that upgraded this database, or a newer one.`;
      } catch { /* not restorable in place; try the next copy */ } finally { stage?.discard(); }
    }
    if (copies.length) return `Fix: no copy this Dalan can open can be restored in place (the restore witness check would refuse it, e.g. work was committed after the copy was made). Read one read-only with \`dalan restore ${copies[0].path} --archive OUT\`, or install the Dalan version that upgraded this database, or a newer one. \`dalan restore --list\` shows every copy.`;
  } catch { /* fall through to the general fix */ }
  return 'Fix: stop the service, then run `dalan restore --list` to see the copies this Dalan can open, or install the Dalan version that upgraded this database, or a newer one.';
}

function countJobs(file, newerThan) {
  let db;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    if (newerThan !== undefined) return db.prepare('SELECT COUNT(*) AS n FROM assignments WHERE created_at > ?').get(newerThan ?? '').n;
    const row = db.prepare('SELECT COUNT(*) AS jobs, MAX(created_at) AS newest FROM assignments').get();
    return { jobs: row.jobs, newest: row.newest };
  } catch { return null; } finally { db?.close(); }
}

// Hold the Store still while a restore compares and swaps. The storage lock is the one every Store takes to open, so a bridge that starts now waits
// for it; the write transaction on the live database keeps out a writer that already has the Store open. Both are held until `release()`.
function takeFence(dbFile, waitMs, managedHome) {
  let storage, live;
  try {
    storage=acquireSubscriptionStorage(dbFile);
    if(!present(dbFile)?.isFile())throw restoreRecoveryRequired();
    live=withBridgeDatabaseNamespace(dbFile,()=>{
      assertManagedRestoreCoverage(dbFile,{managedHome});
      return openExistingBridgeDatabase(dbFile);
    },{managedHome});
    live.exec(`PRAGMA busy_timeout=${waitMs}`);
    live.exec('BEGIN IMMEDIATE');
  } catch(error) {
    try {live?.close();} catch { /* no live handle to hold */ }
    // SQLite extended result codes preserve the primary code in the low byte.
    // Neither a text diagnostic nor an unknown error proves a writer fence.
    const primary=Number.isInteger(error?.errcode)&&error.errcode>=0&&error.errcode<=0x7fffffff?error.errcode&0xff:null;
    // A file SQLite reports as corrupt (11) or not a database (26) has no writer to fence out. The restore check then refuses it as
    // `live_state_unreadable`, so the copy is archive-only; the storage lock stays held until release.
    if((primary===11||primary===26)&&storage&&!['restore_recovery_required','restore_managed_data_uncovered'].includes(error?.code))
      return { release() { storage.release(); } };
    try {storage?.release();} catch { /* preserve the original refusal */ }
    if(['restore_recovery_required','restore_managed_data_uncovered'].includes(error?.code))throw error;
    if(primary===5||primary===6)
      throw fail('restore_fence_busy',`restore_fence_busy: another process is writing to ${dbFile}, so nothing was changed. Stop the Dalan service and any other program using this home, then run this command again.`);
    throw fail('restore_fence_unavailable','restore_fence_unavailable: Dalan could not acquire the SQLite writer fence. The current Store was not replaced. Have the owner verify the current Store and staged copy.');
  }
  return { release() { try { live.exec('ROLLBACK'); } catch { /* ignore */ } try { live.close(); } catch { /* ignore */ } storage.release(); } };
}

function takeFenceOrHoldStage(acquire,hold) {
  try { return acquire(); }
  catch(error) {
    // A clear busy answer changed nothing, so the staged copy is discarded as before; only an unrecognised failure keeps it.
    if(error?.code!=='restore_fence_unavailable')throw error;
    hold();
    error.message+=' The private staged copy was retained for owner reconciliation; it is not an approved restore.';
    throw error;
  }
}

// The copy as a plain file in a private folder beside the database (so the final step is a rename), whether it was sealed or not.
function stageCopy(file, dbFile, scratchDirectory = null) {
  const dir = scratchDirectory??path.dirname(dbFile), stageDir = fs.mkdtempSync(path.join(dir, '.restore-stage-')), staged = path.join(stageDir, 'bridge.db');
  const discard = () => fs.rmSync(stageDir, { recursive: true, force: true });
  let header = null;
  try {
    if (isSealed(file)) header = openSealed(file, snapshotKey(readOwnerKey(dbFile)), staged);
    else { fs.copyFileSync(file, staged, fs.constants.COPYFILE_EXCL); fs.chmodSync(staged, 0o600); }
  } catch (error) {
    discard();
    if (error.code) throw error;
    throw fail('restore_copy_failed', `could not copy ${file} into ${dir}: ${error.message}; nothing was changed`);
  }
  return { stageDir, staged, discard, header };
}

const liveState = dbFile => { try { return historyState(dbFile); } catch { return null; } };

function checkStagedConfig(stage, dbFile, configRoot, timeout) {
  try {
    const keyFile = `${path.join(fs.realpathSync(path.dirname(dbFile)),path.basename(dbFile))}.secrets/storage.key`;
    if (fs.existsSync(keyFile)) { fs.mkdirSync(`${stage.staged}.secrets`, { mode: 0o700 }); fs.copyFileSync(keyFile, path.join(`${stage.staged}.secrets`, 'storage.key')); fs.chmodSync(path.join(`${stage.staged}.secrets`, 'storage.key'), 0o600); }
    const check = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./restore-check.mjs', import.meta.url)), '--live-config', stage.stageDir, configRoot], { encoding: 'utf8', timeout });
    const output = (check.status === 0 ? check.stdout : check.stderr || check.stdout)?.trim() ?? '';
    if (check.status !== 0) throw fail('restore_check_failed', `restore_check_failed: restore-check FAILED on the copy: ${output}\nNothing was changed; the current database is still in place. Fix what the check names (a missing or wrong key, a damaged authorization store), or try another copy.`);
    return output;
  } finally { fs.rmSync(`${stage.staged}.secrets`, { recursive: true, force: true }); }
}

// `dalan restore FILE`: check it and describe the plan; with `apply`, put it in place and keep the database it replaces.
// A copy is restored only when it matches the newest witness checkpoint and the covered live history (see restore-witness.mjs);
// otherwise it is `restore_unverified` and archive-only, and `archive` writes it read-only to a folder outside the home. Every check runs against a staged copy before
// anything is moved. `isRunning`, `stopHelp` and `startHelp` come from the caller, which knows how this home is served.
export function restoreDatabase(dbFile, source, { supported, apply = false, verifyStaged = false, verifyAdmissionSnapshot = false, archive = null, isRunning = () => false, stopHelp = '', startHelp = '', configRoot = null, witnessRoot = null, fenceWaitMs = 5000, now = Date.now(), scratchDirectory = null, managedHome } = {}) {
  if(verifyAdmissionSnapshot&&(apply||archive||!configRoot))throw fail('restore_config_unverified','Admission proof is a read-only preview for the exact owner configuration.');
  if(!archive)assertManagedRestoreCoverage(dbFile,{managedHome});
  if(apply&&!archive)assertBridgeDatabaseOpen(dbFile,{managedHome});
  const file = path.resolve(source);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw fail('restore_no_file', `${file} is not a file; run \`dalan restore --list\` to see the copies`);
  if (fs.existsSync(dbFile) && fs.realpathSync(file) === fs.realpathSync(dbFile)) throw fail('restore_is_live', 'that file is the live database; choose a backup copy');
  const dir = path.dirname(dbFile), base = path.basename(dbFile), stamp = stampOf(now), root = witnessRoot ?? defaultWitnessRoot(dbFile);
  const stage = stageCopy(file, dbFile, apply&&!archive?null:scratchDirectory);
  let keepStage=false;
  try {
    const found = inspectDatabase(stage.staged, { integrity: true, writerIfNewerThan: supported });
    if (found.error) throw fail('restore_unreadable', `${file} is not a readable SQLite database (${found.error}); nothing was changed`);
    if (found.integrity !== 'ok') throw fail('restore_corrupt', `${file} failed SQLite integrity_check (${String(found.integrity).split('\n')[0]}); nothing was changed. Try an older copy: dalan restore --list`);
    if (found.archive) throw archiveRefusal();
    if (!found.has_jobs_table || found.schema < 1) throw fail('restore_not_bridge', `${file} is a SQLite database but not a Dalan bridge database; nothing was changed`);
    const {header}=stage;
    if (found.schema > supported) {
      const writer=restoreWriterAdvice(found.schema,restoreReleaseFields(header,found));
      throw fail('restore_too_new', `${file} is schema ${found.schema}, newer than this Dalan supports (${supported}); nothing was changed. Install ${writer}, or pick an older copy: dalan restore --list`);
    }
    const candidate = historyState(stage.staged);
    if (header && header.history_digest !== candidate.history_digest) throw fail('restore_unreadable', `${file} does not hold the history its header records; nothing was changed. Try an older copy: dalan restore --list`);
    const backup = { path: file, schema: found.schema, size: fs.statSync(file).size, encrypted: !!header, jobs: candidate.high_water.assignments, newest: candidate.high_water.newest_created_at };
    if (archive) return archiveCopy(stage, backup, path.resolve(archive), dir, now);
    const current = fs.existsSync(dbFile) ? { path: dbFile, ...countJobs(dbFile) } : null;
    const plan = { backup, current, jobs_not_in_backup: current && current.jobs != null ? (backup.newest ? countJobs(dbFile, backup.newest) : current.jobs) : null, applied: false };
    const issuer = issuerGeneration(configRoot), homeId = homeIdOf(dbFile);
    // The live database's covered tables are read over the copy's shape, so an upgrade's new tables and columns are not a difference (restore-witness.mjs).
    const overCopy = live => { if (!live) return null; try { const facts = historyState(dbFile, { shape: candidate.fact_shape }); return { ...live, fact_digest: facts.fact_digest, fact_tables: facts.fact_tables, retained_effects: facts.retained_effects }; } catch { return null; } };
    const assertConfig=()=>{
      if(header?.config_manifest_version===2) {
        const archiveOnly=reason=>fail('restore_config_unverified',`This v2 backup ${reason}. The current Store was not changed. This copy is archive-only. Take a fresh backup of the current Store and configuration.`);
        if(!header.config_generation)throw archiveOnly('did not record a complete flat configuration');
        if(!configRoot)throw archiveOnly('cannot be checked without the current owner configuration');
        if(header.issuer_generation!==issuerGeneration(configRoot))throw archiveOnly('no longer matches the saved owner issuer');
        let generation;
        try { generation=legacyRecoveryConfigGeneration(configRoot,snapshotKey(readOwnerKey(dbFile))); }
        catch { throw archiveOnly('cannot be verified against the current owner configuration'); }
        if(generation===null)throw archiveOnly('cannot cover the current configuration because it is missing or not a supported flat layout');
        if(generation!==header.config_generation)throw archiveOnly('no longer matches the saved owner configuration');
        verifyRecoveryArtifacts(stage.staged,dbFile);
        return;
      }
      if(!configRoot)return;
      if(!supportedRecoveryConfigManifest(header?.config_manifest_version)||!header.config_generation
        ||header.issuer_generation!==issuerGeneration(configRoot)
        ||recoveryConfigGeneration(configRoot,snapshotKey(readOwnerKey(dbFile)),header.config_manifest_version)!==header.config_generation)
        throw fail('restore_config_unverified','The exact saved owner configuration cannot be proved. The current Store was not changed. This copy is archive-only.');
      return verifyRecoveryArtifacts(stage.staged,dbFile,{admissionAt:verifyAdmissionSnapshot?now:null});
    };
    const verdict = live => { try { assertConfig(); const witness = checkRestore({ witnessRoot: root, homeId, candidate, issuer, live: overCopy(live) }); return { ok: true, generation: witness.witness_generation, at: witness.at }; } catch (error) { if (!error.code) throw error; return { ok: false, code: error.code, message: error.message, error }; } };
    if(verifyAdmissionSnapshot) {
      let seen;
      try {
        if(header?.kind!=='backup') throw fail('restore_unreadable','Admission requires a sealed backup.');
        assertConfig();
        const witness=checkAdmissionSnapshot({witnessRoot:root,homeId,candidate,issuer,live:liveState(dbFile),now,createdAt:header.created_at});
        checkStagedConfig(stage,dbFile,configRoot);
        const abandoned=assertConfig();
        seen={ok:true,generation:witness.witness_generation,at:witness.at,
          ...(abandoned?.count?{abandoned_uploads:abandoned}:{})};
      } catch(error) {
        if(!error.code)throw error;
        seen={ok:false,code:error.code,message:error.message,
          ...(error.code==='restore_unverified'&&error.reason==='admission_snapshot_unverified'?{reason:error.reason}:{})};
      }
      return {...plan,witness:seen};
    }
    if (!apply) {
      let seen = verdict(fs.existsSync(dbFile) ? liveState(dbFile) : null);
      if(verifyStaged&&seen.ok&&configRoot) {
        try { checkStagedConfig(stage,dbFile,configRoot,30_000); seen=verdict(liveState(dbFile)); }
        catch(error) { seen={ok:false,code:error.code??'restore_check_failed',message:error.message}; }
      }
      plan.witness = { ok: seen.ok, ...(seen.ok ? { generation: seen.generation, at: seen.at } : { code: seen.code, message: seen.message }) };
      return plan;
    }
    if (isRunning()) throw fail('restore_service_running', `the Dalan service for this home is running, and it must be stopped before its database is replaced. ${stopHelp} Then run this command again.`);
    const fence = takeFenceOrHoldStage(()=>takeFence(dbFile, fenceWaitMs, managedHome),()=>{keepStage=true;});
    try {
      // The decision and the swap happen under the fence, so no row can be committed between them.
      const seen = verdict(liveState(dbFile));
      if (!seen.ok) throw seen.error;
      plan.witness = { ok: true, generation: seen.generation, at: seen.at };
      // The standalone restore check cannot verify the witness, so its own report stays archive-only
      // (v3 Slice 3 MissingOrStaleWitnessIsArchiveOnly); this in-place restore did verify it.
      plan.restore_qualification = { status: 'verified_in_place', witness_generation: seen.generation, witness_at: seen.at };
      // The copy keeps the live sequence high-water and gets a new Store incarnation before it is checked and swapped in (v3 W4.2).
      try { plan.carried = carryLiveHighWater(stage.staged, dbFile); }
      catch (error) { throw fail('restore_failed', `could not carry the live database's sequence high-water into the copy: ${error.message}. Nothing was changed.`); }
      if (configRoot) {
        const output = checkStagedConfig(stage, dbFile, configRoot);
        // Embed the check report with this restore's qualification, not the standalone check's
        // archive-only label: the witness verdict above is what qualifies the restored home.
        let reportOutput = output;
        try {
          const report = JSON.parse(output);
          if (report && typeof report === 'object') { report.restore_qualification = plan.restore_qualification; reportOutput = JSON.stringify(report); }
        } catch { /* a non-JSON check output is embedded verbatim */ }
        plan.restore_check = { ok: true, output: reportOutput };
      }
      assertConfig();
      let aside = path.join(dir,`${base}.replaced-${stamp}`);
      for(let n=1;['','-wal','-shm','-journal'].some(tail=>present(aside+tail))||present(path.join(dir,'.restore-complete-'+path.basename(aside)));n++)
        aside=path.join(dir,`${base}.replaced-${stamp}-${n}`);
      withBridgeDatabaseNamespace(dbFile,()=>{
        assertManagedRestoreCoverage(dbFile,{managedHome});
        keepStage=true;
        activateStagedDatabase({db:dbFile,aside,staged:stage.staged});
      },{managedHome});
      keepStage=false;
      plan.applied=true;
      plan.moved_aside=aside;
      plan.start_help = startHelp;
    } finally { fence.release(); }
    return plan;
  } finally { if(!keepStage)stage.discard(); }
}

// `dalan restore FILE --archive OUT`: the copy, opened for reading only, outside the home. It is never the current database, takes no witness
// and changes nothing in the home.
function archiveCopy(stage, backup, out, dir, now) {
  if (out === dir || out.startsWith(`${dir}${path.sep}`)) throw fail('restore_archive_inside_home', `${out} is inside the bridge data folder ${dir}; choose a folder outside the home. Nothing was written.`);
  if (!fs.statSync(path.dirname(out), { throwIfNoEntry: false })?.isDirectory()) throw fail('restore_archive_failed', `the folder ${path.dirname(out)} does not exist; create it first`);
  if (fs.existsSync(out) || fs.lstatSync(out, { throwIfNoEntry: false })) throw fail('restore_archive_exists', `restore_archive_exists: ${out} already exists, so nothing was changed. Choose a file name that does not exist yet.`);
  let created = false;
  try {
    fs.copyFileSync(stage.staged, out, fs.constants.COPYFILE_EXCL);
    created = true;
    fs.chmodSync(out, 0o600);
    const db = new DatabaseSync(out);
    try { markArchive(db, { now }); } finally { db.close(); }
    fs.chmodSync(out, 0o400);
  } catch (error) {
    if (created) try { fs.chmodSync(out, 0o600); fs.unlinkSync(out); } catch { /* nothing was written */ }
    throw fail('restore_archive_failed', `could not write ${out}: ${error.message}; nothing was changed`);
  }
  return { backup, current: null, jobs_not_in_backup: null, applied: false, archived: out };
}
