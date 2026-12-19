// Backup and restore of the bridge database file (`dalan backup`, `dalan restore`). No server, no network.
// A copy is made with VACUUM INTO, so it is complete and consistent while the bridge runs, and a witness checkpoint of its state is recorded outside
// the home (restore-witness.mjs). A restore stages the copy, checks it, and only then moves the current database aside under a kept name and swaps
// the copy in, while a fence keeps every other writer out of the Store; nothing here deletes a database.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { PRE_UPGRADE_SUFFIX, discardScratch, stampOf } from './pre-migration-backup.mjs';
import { createdByRelease, isSealed, openSealed, readOwnerKey, readSchemaRelease, readSealedHeader, releaseField, schemaField, sealFile, snapshotKey } from './upgrade-snapshot.mjs';
import { checkRestore, defaultWitnessRoot, historyState, homeIdOf, issuerGeneration, writeWitness } from './restore-witness.mjs';
import { archiveRefusal, isArchive, markArchive } from './archive-marker.mjs';
import { acquireSubscriptionStorage } from './subscription-storage.mjs';
import { carryLiveHighWater } from './w4-restore.mjs';

const MANUAL_SUFFIX = /\.backup-(\d{8}T\d{6}Z)(?:-(\d+))?\.bak$/;
const SIDECARS = ['-wal', '-shm', '-journal'];
const isoOfStamp = s => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:${s.slice(13, 15)}Z`;
const fail = (code, message) => Object.assign(new Error(message), { code });

// The two release fields of a copy, always present and always safe to print: a valid version string,
// or null when not recorded, with `<field>_unreadable: true` when a value was present but was not a
// valid version (a crafted sealed header, say). A raw header value never reaches any output.
const releaseFields = (created, schema) => ({
  created_by_release: created.value, ...(created.unreadable ? { created_by_release_unreadable: true } : {}),
  schema_release: schema.value, ...(schema.unreadable ? { schema_release_unreadable: true } : {}),
});
const headerReleaseFields = header => releaseFields(releaseField(header, 'created_by_release'), releaseField(header, 'schema_release'));
// Restore diagnostics are formed only after the staged copy is readable and
// passes integrity checks. A legacy header may know who made the copy but
// omit the unreadable-writer marker. Keep those two observations separate.
export function restoreReleaseFields(header, staged) {
  const stagedUnreadable=staged.schema_release===null&&staged.schema_release_unreadable===true;
  if(!header) return {
    ...releaseFields({value:null},{value:staged.schema_release,unreadable:stagedUnreadable}),
    ...(stagedUnreadable?{schema_release_unreadable_source:'staged_database'}:{}),
  };
  const releases=headerReleaseFields(header);
  if(releases.schema_release===null&&!releases.schema_release_unreadable&&stagedUnreadable)
    return {...releases,schema_release_unreadable:true,schema_release_unreadable_source:'staged_database'};
  return releases;
}
// Plain words for the two releases, keeping the copy's maker apart from the writer of its schema:
// only the schema writer is a release that can run the restored copy.
export function releaseSummary(copy) {
  const made = copy.created_by_release ? `made by Dalan ${copy.created_by_release}`
    : copy.created_by_release_unreadable ? 'maker unreadable in the copy header' : 'maker not recorded';
  const wrote = copy.schema_release ? `schema written by Dalan ${copy.schema_release}`
    : copy.schema_release_unreadable
      ? copy.schema_release_unreadable_source==='staged_database' ? 'schema writer unreadable in the staged database' : 'schema writer unreadable in the copy header'
      : 'schema writer not recorded';
  return `${made}; ${wrote}`;
}

// Read what a database file holds without changing it. A file that is not a SQLite database gives `error`.
export function inspectDatabase(file, { integrity = false } = {}) {
  let db;
  try {
    const sealed = readSealedHeader(file);
    if (sealed) { const schema = schemaField(sealed.header); return { schema: schema.value, ...(schema.unreadable ? { schema_unreadable: true } : {}), ...headerReleaseFields(sealed.header), has_jobs_table: true, size: fs.statSync(file).size, encrypted: true }; }
    db = new DatabaseSync(file, { readOnly: true });
    const schema = db.prepare('PRAGMA user_version').get().user_version;
    const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
    const info = { schema, ...releaseFields({ value: null }, readSchemaRelease(db)), has_jobs_table: tables.has('assignments'), size: fs.statSync(file).size, archive: isArchive(db) };
    if (integrity) info.integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
    return info;
  } catch (error) {
    return { error: error.message, size: fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0 };
  } finally { db?.close(); }
}

// `dalan backup`: a consistent copy of the live database at `out`, mode 0600, sealed to the owner's storage key like a pre-upgrade copy
// (v3: an owner-encrypted snapshot, key custody with the owner). With no usable key it refuses with `owner_key_required` and writes nothing,
// never a plain copy. The plain copy exists only as a scratch file beside the live database, which already holds the same bytes; it is
// checked there, sealed to `out`, then overwritten and removed. `dalan restore` opens sealed copies with the same key.
export function backupDatabase(dbFile, { out, now = Date.now(), witnessRoot, configRoot = null } = {}) {
  if (!fs.existsSync(dbFile)) throw fail('no_database', `there is no bridge database at ${dbFile}; check DALAN_HOME`);
  const dir = path.dirname(dbFile), base = path.basename(dbFile), stamp = stampOf(now);
  let dest = out ? path.resolve(out) : path.join(dir, `${base}.backup-${stamp}.bak`);
  if (!out) for (let n = 1; fs.existsSync(dest); n++) dest = path.join(dir, `${base}.backup-${stamp}-${n}.bak`);
  if (fs.existsSync(dest)) throw fail('backup_exists', `${dest} already exists; choose another --out so an earlier backup is not overwritten`);
  if (!fs.statSync(path.dirname(dest), { throwIfNoEntry: false })?.isDirectory()) throw fail('backup_failed', `the folder ${path.dirname(dest)} does not exist; create it first`);
  const source = new DatabaseSync(dbFile);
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
  const scratch = path.join(dir, `.${base}.backup-sealing-${process.pid}-${now}`);
  let info, state, issuer, scratchMade = false;
  try {
    try {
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
    try { sealFile(scratch, dest, key, { kind: 'backup', schema: info.schema, created_by_release: createdByRelease(), schema_release: info.schema_release, ...(info.schema_release_unreadable ? { schema_release_unreadable: true } : {}), created_at: new Date(now).toISOString(), issuer_generation: issuer, high_water: state.high_water, history_digest: state.history_digest }); }
    catch (error) {
      // sealFile creates `dest` exclusively: EEXIST means another file (another backup made at the same moment) took the name, and it is not ours to remove.
      if (error.code !== 'EEXIST') { try { fs.unlinkSync(dest); } catch { /* nothing was created */ } }
      throw fail('backup_failed', `could not write the encrypted copy to ${dest}: ${error.message}. Check that the folder is writable and has free space.`);
    }
  } finally {
    if (scratchMade) discardScratch(scratch);
  }
  // A copy with no checkpoint could never be restored, so a checkpoint that cannot be recorded removes the copy.
  let witness;
  try { witness = writeWitness(witnessRoot ?? defaultWitnessRoot(dbFile, { adopt: true }), homeIdOf(dbFile), { kind: 'backup', state, issuer, copy: path.basename(dest) }); }
  catch (error) { try { fs.unlinkSync(dest); } catch { /* ignore */ } throw fail(error.code ?? 'backup_failed', `${error.message} The copy at ${dest} was removed.`); }
  return { path: dest, size: fs.statSync(dest).size, schema: info.schema, ...releaseFields({ value: createdByRelease() }, { value: info.schema_release, ...(info.schema_release_unreadable ? { unreadable: true } : {}) }), encrypted: true, witness_generation: witness.witness_generation };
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
      const readable = !info.error && info.has_jobs_table && info.schema > 0;
      if (anyName && !readable) continue;
      const at = match ? isoOfStamp(match[pre ? 2 : 1]) : stat.mtime.toISOString().replace(/\.\d+Z$/, 'Z');
      entries.push({ path: file, kind: pre ? 'pre-upgrade' : 'backup', at, seq: Number(match?.[pre ? 3 : 2] ?? 0),
        size: stat.size, schema: info.error ? null : info.schema, ...(info.schema_unreadable ? { schema_unreadable: true } : {}), ...(info.error ? releaseFields({ value: null }, { value: null }) : releaseFields({ value: info.created_by_release, ...(info.created_by_release_unreadable ? { unreadable: true } : {}) }, { value: info.schema_release, ...(info.schema_release_unreadable ? { unreadable: true } : {}) })), ...(info.encrypted ? { encrypted: true } : {}),
        openable: readable && !info.archive && info.schema <= supported,
        ...(!readable ? { problem: 'not a readable Dalan database' } : info.archive ? { problem: 'read-only archive, not restorable' } : info.schema > supported ? { problem: `schema ${info.schema} is newer than this Dalan supports (${supported})` } : {}) });
    }
  }
  return entries.sort((a, b) => b.at.localeCompare(a.at) || b.seq - a.seq || b.path.localeCompare(a.path)).map(({ seq, ...rest }) => rest);
}

// The fix sentence for a database that is newer than this Dalan, used by the refusal in store.mjs. Never throws.
export function schemaRefusalFix(dbFile, supported) {
  try {
    const copies = dbFile ? listCopies(dbFile, supported).filter(entry => entry.openable) : [];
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
        const candidate = historyState(file), header = readSealedHeader(copy.path)?.header;
        if (header && header.history_digest !== candidate.history_digest) continue;
        let live = null;
        try { live = historyState(dbFile, { shape: candidate.fact_shape }); } catch { /* checkRestore refuses an unreadable live database */ }
        checkRestore({ witnessRoot: defaultWitnessRoot(dbFile), homeId: homeIdOf(dbFile), candidate, issuer, live });
        return `Fix: stop the service, then run \`dalan restore ${copy.path}\` to go back to the copy made at ${copy.at} (schema ${copy.schema}; ${releaseSummary(copy)}); \`dalan restore --list\` shows every copy. Or install the Dalan version that upgraded this database, or a newer one.`;
      } catch { /* not restorable in place; try the next copy */ } finally { stage?.discard(); }
    }
    if (copies.length) return `Fix: no copy this Dalan can open can be restored in place (the restore witness check would refuse it, e.g. work was committed after the copy was made). Read one read-only with \`dalan restore ${copies[0].path} --archive OUT\` (schema ${copies[0].schema}; ${releaseSummary(copies[0])}), or install the Dalan version that upgraded this database, or a newer one. \`dalan restore --list\` shows every copy.`;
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
function takeFence(dbFile, waitMs) {
  const storage = acquireSubscriptionStorage(dbFile);
  let live = null;
  if (fs.existsSync(dbFile)) {
    try { live = new DatabaseSync(dbFile); live.exec(`PRAGMA busy_timeout=${waitMs}`); live.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      try { live?.close(); } catch { /* ignore */ }
      live = null;
      // An unreadable live database does not stop the fence: the restore check then refuses it as `live_state_unreadable`, so the copy is archive-only.
      // Only a writer that will not let go is a refusal here.
      if (/locked|busy/i.test(error.message)) { storage.release(); throw fail('restore_fence_busy', `restore_fence_busy: another process is writing to ${dbFile}, so nothing was changed. Stop the Dalan service and any other program using this home, then run this command again.`); }
    }
  }
  return { release() { try { live?.exec('ROLLBACK'); } catch { /* ignore */ } try { live?.close(); } catch { /* ignore */ } storage.release(); } };
}

// The copy as a plain file in a private folder beside the database (so the final step is a rename), whether it was sealed or not.
function stageCopy(file, dbFile) {
  const dir = path.dirname(dbFile), stageDir = fs.mkdtempSync(path.join(dir, '.restore-stage-')), staged = path.join(stageDir, 'bridge.db');
  const discard = () => fs.rmSync(stageDir, { recursive: true, force: true });
  try {
    if (isSealed(file)) openSealed(file, snapshotKey(readOwnerKey(dbFile)), staged);
    else { fs.copyFileSync(file, staged, fs.constants.COPYFILE_EXCL); fs.chmodSync(staged, 0o600); }
  } catch (error) {
    discard();
    if (error.code) throw error;
    throw fail('restore_copy_failed', `could not copy ${file} into ${dir}: ${error.message}; nothing was changed`);
  }
  return { stageDir, staged, discard };
}

const liveState = dbFile => { try { return historyState(dbFile); } catch { return null; } };

// `dalan restore FILE`: check it and describe the plan; with `apply`, put it in place and keep the database it replaces.
// A copy is restored only when it matches the newest witness checkpoint and the covered live history (see restore-witness.mjs);
// otherwise it is `restore_unverified` and archive-only, and `archive` writes it read-only to a folder outside the home. Every check runs against a staged copy before
// anything is moved. `isRunning`, `stopHelp` and `startHelp` come from the caller, which knows how this home is served.
export function restoreDatabase(dbFile, source, { supported, apply = false, archive = null, isRunning = () => false, stopHelp = '', startHelp = '', configRoot = null, witnessRoot = null, fenceWaitMs = 5000, now = Date.now() } = {}) {
  const file = path.resolve(source);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw fail('restore_no_file', `${file} is not a file; run \`dalan restore --list\` to see the copies`);
  if (fs.existsSync(dbFile) && fs.realpathSync(file) === fs.realpathSync(dbFile)) throw fail('restore_is_live', 'that file is the live database; choose a backup copy');
  const dir = path.dirname(dbFile), base = path.basename(dbFile), stamp = stampOf(now), root = witnessRoot ?? defaultWitnessRoot(dbFile);
  const stage = stageCopy(file, dbFile);
  try {
    const found = inspectDatabase(stage.staged, { integrity: true });
    if (found.error) throw fail('restore_unreadable', `${file} is not a readable SQLite database (${found.error}); nothing was changed`);
    if (found.integrity !== 'ok') throw fail('restore_corrupt', `${file} failed SQLite integrity_check (${String(found.integrity).split('\n')[0]}); nothing was changed. Try an older copy: dalan restore --list`);
    if (found.archive) throw archiveRefusal();
    if (!found.has_jobs_table || found.schema < 1) throw fail('restore_not_bridge', `${file} is a SQLite database but not a Dalan bridge database; nothing was changed`);
    const header = readSealedHeader(file)?.header;
    const releases = restoreReleaseFields(header, found);
    if (found.schema > supported) {
      const unreadableIn = releases.schema_release_unreadable_source === 'staged_database' ? 'the staged database' : 'this copy';
      const writer = releases.schema_release ? `Dalan ${releases.schema_release}, the release that wrote schema ${found.schema}`
        : releases.schema_release_unreadable ? `the Dalan version that wrote that schema (its writer record in ${unreadableIn} is unreadable)`
        : 'the Dalan version that wrote that schema (its writer is not recorded in this copy)';
      throw fail('restore_too_new', `${file} is schema ${found.schema}, newer than this Dalan supports (${supported}); nothing was changed. Install ${writer}, or pick an older copy: dalan restore --list`);
    }
    const candidate = historyState(stage.staged);
    if (header && header.history_digest !== candidate.history_digest) throw fail('restore_unreadable', `${file} does not hold the history its header records; nothing was changed. Try an older copy: dalan restore --list`);
    const backup = { path: file, schema: found.schema, ...releases, size: fs.statSync(file).size, encrypted: !!header, jobs: candidate.high_water.assignments, newest: candidate.high_water.newest_created_at };
    if (archive) return archiveCopy(stage, backup, path.resolve(archive), dir, now);
    const current = fs.existsSync(dbFile) ? { path: dbFile, ...countJobs(dbFile) } : null;
    const plan = { backup, current, jobs_not_in_backup: current && current.jobs != null ? (backup.newest ? countJobs(dbFile, backup.newest) : current.jobs) : null, applied: false };
    const issuer = issuerGeneration(configRoot), homeId = homeIdOf(dbFile);
    // The live database's covered tables are read over the copy's shape, so an upgrade's new tables and columns are not a difference (restore-witness.mjs).
    const overCopy = live => { if (!live) return null; try { const facts = historyState(dbFile, { shape: candidate.fact_shape }); return { ...live, fact_digest: facts.fact_digest, fact_tables: facts.fact_tables }; } catch { return null; } };
    const verdict = live => { try { const witness = checkRestore({ witnessRoot: root, homeId, candidate, issuer, live: overCopy(live) }); return { ok: true, generation: witness.witness_generation, at: witness.at }; } catch (error) { if (!error.code) throw error; return { ok: false, code: error.code, message: error.message, error }; } };
    if (!apply) {
      const seen = verdict(fs.existsSync(dbFile) ? liveState(dbFile) : null);
      plan.witness = { ok: seen.ok, ...(seen.ok ? { generation: seen.generation, at: seen.at } : { code: seen.code, message: seen.message }) };
      return plan;
    }
    if (isRunning()) throw fail('restore_service_running', `the Dalan service for this home is running, and it must be stopped before its database is replaced. ${stopHelp} Then run this command again.`);
    const fence = takeFence(dbFile, fenceWaitMs);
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
        // Verify the staged copy against the owner's live (stopped-service) config root with the read-only restore check, before the current database moves.
        const keyFile = `${path.join(fs.realpathSync(dir), base)}.secrets/storage.key`;
        if (fs.existsSync(keyFile)) { fs.mkdirSync(`${stage.staged}.secrets`, { mode: 0o700 }); fs.copyFileSync(keyFile, path.join(`${stage.staged}.secrets`, 'storage.key')); fs.chmodSync(path.join(`${stage.staged}.secrets`, 'storage.key'), 0o600); }
        const check = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', fileURLToPath(new URL('./restore-check.mjs', import.meta.url)), '--live-config', stage.stageDir, configRoot], { encoding: 'utf8' });
        const output = (check.status === 0 ? check.stdout : check.stderr || check.stdout).trim();
        if (check.status !== 0) throw fail('restore_check_failed', `restore_check_failed: restore-check FAILED on the copy: ${output}\nNothing was changed; the current database is still in place. Fix what the check names (a missing or wrong key, a damaged authorization store), or try another copy.`);
        // Embed the check report with this restore's qualification, not the standalone check's
        // archive-only label: the witness verdict above is what qualifies the restored home.
        let reportOutput = output;
        try {
          const report = JSON.parse(output);
          if (report && typeof report === 'object') { report.restore_qualification = plan.restore_qualification; reportOutput = JSON.stringify(report); }
        } catch { /* a non-JSON check output is embedded verbatim */ }
        plan.restore_check = { ok: true, output: reportOutput };
        fs.rmSync(`${stage.staged}.secrets`, { recursive: true, force: true });
      }
      let aside = path.join(dir, `${base}.replaced-${stamp}`);
      for (let n = 1; fs.existsSync(aside); n++) aside = path.join(dir, `${base}.replaced-${stamp}-${n}`);
      const moved = [];
      try {
        for (const tail of ['', ...SIDECARS]) {
          if (fs.existsSync(dbFile + tail)) { fs.renameSync(dbFile + tail, aside + tail); moved.push(tail); }
        }
        fs.renameSync(stage.staged, dbFile);
      } catch (error) {
        for (const tail of moved.reverse()) try { fs.renameSync(aside + tail, dbFile + tail); } catch { /* the message below still names the kept files */ }
        throw fail('restore_failed', `could not put the backup in place: ${error.message}. The current database was put back; nothing was lost.`);
      }
      plan.applied = true;
      plan.moved_aside = moved.length ? aside : null;
      plan.start_help = startHelp;
    } finally { fence.release(); }
    return plan;
  } finally { stage.discard(); }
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
