import {assertManagedRestoreCoverage,activateRestoredTree,assertRestoreTreeClear,present,retainUpdateFallback,restoreRecoveryRequired,restoreTreeResidue,syncNamedDirectory,UPDATE_CLEANUP_UNCONFIRMED,withRestoreTreeNamespace} from './restore-start-fence.mjs';
import fs from 'node:fs';
import { retainVerifiedUpdateBackup } from './db-backup-retention.mjs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { defaultPath } from './paths.mjs';
import { loadRedeliveryLimits } from './store.mjs';
import { rehearseMigration as defaultRehearse, trialDatabase, rehearsalTimeoutMs, carriedUncertain as defaultCarried, removeStaleRehearsals } from './service-update-rehearsal.mjs';
import { trustFromReceipt } from './service-trust.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { MANIFEST_SCHEMA, managedEntries, mergeManagedEntries, verifyManagedEntries, handEdited, driftRefusal } from './service-manifest.mjs';
import { autoUpdateUnits, updateUnitLimit } from './service-auto-update.mjs';
import { pendingUpdate, keptUpdates, updaterRunning, beginAutomaticRecovery, automaticRecoveryHeld, activeFallbackHoldsData, validBackupMigration } from './service-update-gate.mjs';
import { systemdRecoveryCondition } from './service-recovery-exit.mjs';
import { launchdLabels } from './service-launchd.mjs';
import { writeAtomic } from './as-files.mjs';
import { goBackPluginNotice } from './status-summary.mjs';
import { configureRequesterPlugins, requesterPluginAttention, prepareRequesterPlugins, switchRequesterPlugins, pruneRequesterPlugins } from './requester-plugins.mjs';
import { requireUpgradeCustody } from './service-recovery-custody.mjs';
import { planConfigMigrations, applyConfigMigrations, assertConfigRollbackImages, CONFIG_MIGRATIONS, compareVersions } from './config-migrations.mjs';
import { managedServiceDataPath, readManagedInstallReceipt, readServiceOperatorKey, readStoredServiceOwner, rebindRestoredServiceHome, verifyManagedServiceOwner } from './service-home-binding.mjs';
import { observeServiceHome, homeStorageRefusal, storageObservationRecord } from './home-storage.mjs';
import { copyAhead, copyBack, finishCopy } from './saved-copy.mjs';
import { COMPLETE_BUT_BACKUPS, backupsParked, bytesOf, finishedBackups, leavesBackupsInPlace, notInSavedCopy, parkBackups, putBackupsBack, validLeftOut } from './finished-backups.mjs';
import { compareRetainedEffects, historyState, issuerGeneration, witnessInsideHome, witnessRootFor } from './restore-witness.mjs';
import { latestRelease as defaultLatest, installRelease as defaultInstall, probeService as defaultProbe, probeCandidate as defaultCandidate, controlService as defaultControl, servicePid as defaultPid, sealServiceRestart } from './service-update-runtime.mjs';

// The package this install came from. A fork or renamed package updates itself from its own name.
const PACKAGE = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).name;
const HEALTH_TIMEOUT_MS = 30_000;
// A restarted service on a loaded computer can need longer than that before it answers. While one and the same process stays up, the
// update waits up to this long, but only with time this run can spare; a process that ended or was replaced gets no extra time.
export const SLOW_START_MS = 90_000;
const SLOW_START_LOOK_MS = 5_000;
// The new release migrates the live database before it answers. The switch waits the base window plus this many times the
// migration time the rehearsal measured on a copy: the live disk and a loaded host can be slower than the copy. v3 names no
// figure; 2 is the smallest margin that covers a live start twice as slow as the rehearsal.
export const MIGRATION_HEALTH_FACTOR = 2;
// Amendment 4: the live switch's health window remains capped at 270 s. The offline rehearsal's separate limit can scale with size.
export const MAX_SWITCH_HEALTH_WINDOW_MS = 270_000;
export const MAX_REHEARSAL_MIGRATION_MS = 120_000;
// One post-switch probe attempt may use the remaining window up to this bound: a slow candidate
// answering /service-check in over 1 s is healthy, not a rollback reason.
export const HEALTH_PROBE_ATTEMPT_TIMEOUT_MS = 10_000;
export const switchHealthWindow = (baseMs, rehearsal) => {
  const migrationMs = rehearsal?.migration_ms;
  const migration = Number.isSafeInteger(migrationMs) && migrationMs > 0 ? Math.min(migrationMs, MAX_REHEARSAL_MIGRATION_MS) : 0;
  return Math.min(MAX_SWITCH_HEALTH_WINDOW_MS, baseMs + MIGRATION_HEALTH_FACTOR * migration);
};
const fail = message => { throw new Error(message); };
const privateDir = dir => fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
// A receipt names the home it was installed for; the same directory reached through a link is still that home.
const realHome = dir => { try { return fs.realpathSync(dir); } catch { return path.resolve(dir); } };
const resolveHome = home => realHome(path.resolve(home ?? fail('home is required')));
const sameHome = (recorded, home) => typeof recorded === 'string' && (recorded === home || realHome(recorded) === realHome(home));
function readReceipt(home) {
  const file = path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json');
  const value=readManagedInstallReceipt(path.dirname(file));
  if (!value) fail(`no Dalan service is installed in ${home} (there is no ${file}). A trial started with dalan try has no service; to install one, run dalan service install, or name the installed one with --home DIR`);
  if (value.schema_version !== 1 || !sameHome(value.home, home) || !value.unit) fail(`${file} has an unsupported service receipt`);
  const data=managedServiceDataPath(home,defaultPath(home,'.local/share/dot-bridge'),value);
  if(Object.hasOwn(value,'install_owner_sha256')||readStoredServiceOwner(data)!==null) {
    const config=path.dirname(file);
    verifyManagedServiceOwner(home,config,readServiceOperatorKey(config),value,data);
  }
  return { file, value };
}
export async function setRequesterPlugins({ home, action, token, account }) {
  home = resolveHome(home);
  const release = acquireUpdateLock(home);
  try {
    if (present(path.join(home, 'update-transaction.json'))) fail('Run dalan service recover before changing plugin updates.');
    const { value: receipt } = readReceipt(home);
    const candidate = fs.realpathSync(path.join(home, 'current'));
    if (candidate !== fs.realpathSync(receipt.repo)) fail('The installed service and its selected release disagree. Run dalan service status.');
    const { name, version } = JSON.parse(fs.readFileSync(path.join(candidate, 'package.json'), 'utf8'));
    if (name !== PACKAGE || receipt.version && version !== receipt.version) fail('The selected package differs from the installed service.');
    return await configureRequesterPlugins({ home, candidate, version, action, token, account });
  } finally { release(); }
}
function canonical(x) {
  if (Array.isArray(x)) return `[${x.map(canonical).join(',')}]`;
  if (x && typeof x === 'object') return `{${Object.keys(x).sort().map(k => `${JSON.stringify(k)}:${canonical(x[k])}`).join(',')}}`;
  return JSON.stringify(x);
}
function canonicalCatalogs(catalogs) {
  return canonical(Object.fromEntries(Object.keys(catalogs ?? {}).sort().map(worker => [worker,
    [...(catalogs[worker] ?? [])].sort((a, b) => String(a?.name).localeCompare(String(b?.name)))])));
}
function checkManagedLimitsBeforeSwitch(home) {
  try { loadRedeliveryLimits(defaultPath(home, '.config/dot-bridge/limits.json')); }
  catch (error) {
    if (error.code === 'invalid_settlement_capacity') {
      const detail = `${error.message} Raise or remove settlement_capacity in limits.json before updating. The running service was not stopped.`;
      throw Object.assign(new Error(detail), { updateOutcome: error.code, detail });
    }
    throw error;
  }
}
function configurationDigest(home, receipt) {
  const root = defaultPath(home, '.config/dot-bridge');
  const hash = createHash('sha256');
  const data=managedServiceDataPath(home,defaultPath(home,'.local/share/dot-bridge'),receipt);
  const owner=readStoredServiceOwner(data);
  if(owner!==null||Object.hasOwn(receipt,'install_owner_sha256')) {
    const live=readReceipt(home).value;
    const pin=verifyManagedServiceOwner(home,root,readServiceOperatorKey(root),live,data);
    if(Object.hasOwn(receipt,'install_owner_sha256')&&pin!==receipt.install_owner_sha256)fail('service owner changed during update');
    hash.update(`managed-owner:${pin}`);
  }
  hash.update(canonical({ enable_workspace: !!receipt.enable_workspace, enable_t3: !!receipt.enable_t3 }));
  for (const name of ['workers.json', 'workers-repos.json', 'limits.json', 'as.json', 'as-jwks.json', 'as-cookie-keys.json', 'as-storage.key', 'operator.key', 'env']) {
    const file = path.join(root, name);
    let st;
    try { st = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') { hash.update(`missing:${name}`); continue; } throw error; }
    if (!st.isFile() || st.isSymbolicLink()) fail(`configuration input must be a regular file: ${file}`);
    hash.update(`file:${name}:${st.mode & 0o777}:`); hash.update(fs.readFileSync(file));
  }
  return hash.digest('hex');
}
function completeCatalogs(a, b, workers) {
  if (!a?.catalogs || !b?.catalogs) return false;
  const keysA = Object.keys(a.catalogs).sort(), keysB = Object.keys(b.catalogs).sort();
  if (canonical(keysA) !== canonical(keysB) || canonical(keysA) !== canonical([...workers].sort())) return false;
  return true;
}
function catalogsEqual(a, b, workers) {
  return completeCatalogs(a, b, workers) && canonicalCatalogs(a.catalogs) === canonicalCatalogs(b.catalogs);
}
// A 0.6.0 or 0.6.1 server has no /service-check, so its catalogs are unknown (stored as {}); nothing can be compared against them.
const hasCatalogs = catalogs => !!catalogs && Object.keys(catalogs).length > 0;
function releaseVersion(r, current) {
  if (!r || r.name !== PACKAGE || typeof r.version !== 'string' || !/^\d+\.\d+\.\d+$/.test(r.version) || typeof r.dist?.integrity !== 'string' || !r.dist.integrity.startsWith('sha512-')) fail('registry returned invalid stable release metadata');
  if (typeof current !== 'string' || !/^\d+\.\d+\.\d+$/.test(current)) fail('installed service version is not a stable semantic version');
  const parts = s => s.split('.').map(Number), a = parts(r.version), b = parts(current);
  if (a.some(n => !Number.isSafeInteger(n))) fail('registry returned invalid stable release metadata');
  if (b.some(n => !Number.isSafeInteger(n))) fail('installed service version is not a stable semantic version');
  return a[0] > b[0] || a[0] === b[0] && (a[1] > b[1] || a[1] === b[1] && a[2] > b[2]);
}
function atomic(file, text) {
  privateDir(path.dirname(file)); writeAtomic(file, text);
}
const failedFile = home => path.join(home, 'update-failed.json');
function clearFailedReleaseMarker(home, warnings) {
  try { fs.rmSync(failedFile(home), { force: true }); }
  catch { warnings.push('failed release marker cleanup failed'); }
}
function readFailed(home, active) {
  try {
    const v = JSON.parse(fs.readFileSync(failedFile(home), 'utf8'));
    if (typeof v?.version !== 'string' || typeof v.integrity !== 'string') return null;
    // A cleanup failure may leave the marker for the very bytes now selected.
    // Do not infer integrity from the version alone or rewrite the marker here.
    if (active?.repo && sameHome(active.receipt.repo, active.repo) && active.receipt.version === active.version &&
        v.version === active.version && v.integrity === active.receipt.release_integrity) return null;
    return v;
  } catch { return null; }
}
function copyTree(src, dst, leaveOut = () => false) {
  if (leaveOut(src)) return;
  const st = fs.lstatSync(src);
  if (st.isSymbolicLink()) { fs.symlinkSync(fs.readlinkSync(src), dst); return; }
  if (!st.isDirectory() && !st.isFile()) return;
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true, mode: st.mode & 0o777 });
    for (const name of fs.readdirSync(src)) copyTree(path.join(src, name), path.join(dst, name), leaveOut);
    fs.chmodSync(dst, st.mode & 0o777);
  } else { fs.copyFileSync(src, dst); fs.chmodSync(dst, st.mode & 0o777); }
}
export function replaceTree(src, dst, { copy = copyTree, beforeAside, allowResidue = [], retainReplaced=false } = {}) {
  assertRestoreTreeClear(dst,fs,{allow:allowResidue});
  return withRestoreTreeNamespace(dst,()=>replaceTreeUnderNamespace(src,dst,copy,beforeAside,allowResidue,retainReplaced));
}
function replaceTreeUnderNamespace(src,dst,copy,beforeAside,allowResidue,retainReplaced) {
  assertRestoreTreeClear(dst,fs,{allow:allowResidue});
  if (!present(src)) {
    const aside=dst+'.previous-'+randomUUID();
    if(activateRestoredTree({destination:dst,aside,staging:null})) {
      if(retainReplaced)return aside;
      fs.rmSync(aside,{recursive:true,force:true});
    }
    return;
  }
  const staging = dst + '.restore-' + process.pid;
  if(allowResidue.includes(path.basename(staging))) fs.rmSync(staging, { recursive: true, force: true }); // this process's own stale copy
  try {
    copy(src, staging);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  const aside=dst+'.previous-'+randomUUID();
  const previous=fs.lstatSync(dst,{throwIfNoEntry:false});
  if(previous) beforeAside?.(dst,aside,previous);
  if(activateRestoredTree({destination:dst,aside,staging})) {
    if(retainReplaced)return aside;
    fs.rmSync(aside,{recursive:true,force:true});
  }
}
const SNAPSHOT_ROOTS = ['.config', '.local'];
function snapshotInventory(root, roots, paths, {rootNames=SNAPSHOT_ROOTS,excluded=null,leafRoots=false,special=true,leaveOut=()=>false}={}) {
  const entries = [], buffer = Buffer.alloc(128 * 1024);
  const visit = (rel,file) => {
    if(rel===excluded||leaveOut(rel))return;
    const stat = fs.lstatSync(file), mode = stat.mode & 0o777;
    if (stat.isSymbolicLink()) { entries.push({ path: rel, type: 'link', target: fs.readlinkSync(file) }); return; }
    if (stat.isDirectory()) {
      entries.push({ path: rel, type: 'directory', mode });
      for (const name of fs.readdirSync(file).sort()) visit(path.join(rel, name), path.join(file, name));
      return;
    }
    if (!stat.isFile() && !special) return; // copyTree leaves sockets out too
    if (!stat.isFile()) fail('transaction snapshot contains a non-regular entry');
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd), hash = createHash('sha256');
      if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.size !== stat.size) fail('transaction snapshot entry changed before verification');
      let bytes = 0;
      while (bytes < opened.size) {
        const n = fs.readSync(fd, buffer, 0, Math.min(buffer.length, opened.size - bytes), null);
        if (!n) fail('transaction snapshot file ended before its recorded size');
        hash.update(buffer.subarray(0, n)); bytes += n;
      }
      const checked = fs.fstatSync(fd);
      if (checked.size !== bytes || checked.mtimeMs !== opened.mtimeMs || checked.ctimeMs !== opened.ctimeMs) fail('transaction snapshot entry changed during verification');
      entries.push({ path: rel, type: 'file', mode, bytes, sha256: hash.digest('hex') });
    } finally { fs.closeSync(fd); }
  };
  for (const item of paths ? Object.keys(paths) : rootNames) {
    const file=paths?.[item]??path.join(root,item), info=fs.lstatSync(file,{throwIfNoEntry:false});
    if ((!leafRoots && !!info !== roots[item]) || (info && !leafRoots && !info.isDirectory())) fail(`transaction snapshot root is missing or invalid: ${item}`);
    if (info) visit(item,file);
  }
  return entries;
}
// `backups` (finishedBackups, looked up after the service stopped) stay beside the database; without them the copy is full.
const staysInPlace = (home, backups) => file => !!backups && path.dirname(file) === path.join(home, backups.dir) && backups.files.has(path.basename(file));
function snapshotRoots(home) {
  return Object.fromEntries(SNAPSHOT_ROOTS.map(item => {
    const src = path.join(home, item), st = fs.statSync(src, { throwIfNoEntry: false }) && fs.lstatSync(src);
    if (st && (!st.isDirectory() || st.isSymbolicLink())) fail(`cannot snapshot non-directory service state: ${src}`);
    return [item, !!st];
  }));
}
const pendingSnapshot = txn => path.join(txn, 'snapshot.pending');
const copiedRoots = roots => SNAPSHOT_ROOTS.filter(item => roots[item]);
/** Most of the work of `snapshot`, done while the service still runs. What changes until it stops is copied again then. The open database is
 *  such a file; it is copied here all the same, so that the time this takes tells how long going back would take. */
function snapshotAhead(home, txn, backups) {
  const target = pendingSnapshot(txn); fs.rmSync(target, { recursive: true, force: true }); privateDir(target);
  const memory = `${defaultPath(home, '.local/share/dot-bridge', 'bridge.db')}-shm`; // written through memory, so its times say nothing
  return copyAhead(home, target, copiedRoots(snapshotRoots(home)), { leaveOut: staysInPlace(home, backups), skip: file => file === memory });
}
// On disk when it returns, not only in memory: a power cut after the switch must not leave a half-written way back.
function snapshot(home, txn, backups = null, ahead = null) {
  const target = pendingSnapshot(txn), roots = snapshotRoots(home);
  if (!ahead) { fs.rmSync(target, { recursive: true, force: true }); privateDir(target); }
  for (const item of SNAPSHOT_ROOTS) if (!roots[item]) fs.rmSync(path.join(target, item), { recursive: true, force: true });
  const seen = new Map(), entries = finishCopy(home, target, copiedRoots(roots), { leaveOut: staysInPlace(home, backups), ahead, seen });
  atomic(path.join(target, '.snapshot-complete.json'), JSON.stringify(markerOf(roots, entries, backups)));
  syncNamedDirectory(target, fs);
  const ready = path.join(txn, 'snapshot'); fs.rmSync(ready, { recursive: true, force: true }); fs.renameSync(target, ready);
  syncNamedDirectory(txn, fs); savedFrom = { home, ready, seen }; return ready;
}
// The live files as this process saved them. A later process, after a crash, has none of it and copies everything back.
let savedFrom = null;
const markerOf = (roots, entries, backups) => ({ ...(backups ? { complete: COMPLETE_BUT_BACKUPS, version: 2, backups: { dir: backups.dir, left_out: [...backups.files.keys()].sort() } } : { complete: true, version: 1 }), roots, entries });
/** The integrity marker of a finished snapshot: every entry under the copied roots, read now. Tests build interrupted updates with it. */
export const snapshotMarker = (root, roots, backups = null) => markerOf(roots, snapshotInventory(root, roots), backups);
// Before a change of the data format: read the stopped service's folders again and require the saved copy to hold exactly those files.
function requireExactSavedCopy(home, tx) {
  const marker = validateSnapshot(tx);
  if (canonical(snapshotInventory(home, marker.roots, undefined, { special: false, ...(marker.backups ? { leaveOut: notInSavedCopy(marker) } : {}) })) !== canonical(marker.entries)) fail('the saved copy does not match the stopped service; nothing was switched');
}
function treeBytes(dir) {
  const st = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return 0; // the running service removes files while they are counted
  if (!st.isDirectory()) return st.isFile() ? st.size : 0;
  let names;
  try { names = fs.readdirSync(dir); } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  return names.reduce((sum, name) => sum + treeBytes(path.join(dir, name)), 0);
}
const gigabytes = bytes => (bytes / 1e9).toFixed(1) + ' GB';
// An update saves the settings and data folders once, and writes them once more beside the current ones if it goes back. A change of the
// database adds that release's own safety copy and its work file. The last part covers the package and small files. Finished backups that stay
// where they are need no space.
const freeBytesOn = dir => { const s = fs.statfsSync(dir); return s.bavail * s.bsize; };
function requireUpdateDiskSpace(home, freeBytes, backups, written = 0) {
  const saved = Math.max(0, SNAPSHOT_ROOTS.reduce((sum, item) => sum + treeBytes(path.join(home, item)), 0) - bytesOf(backups));
  const database = treeBytes(defaultPath(home, '.local/share/dot-bridge/bridge.db'));
  requireFreeSpace(home, Math.max(0, 2 * saved - written) + 2 * database + 256e6, freeBytes, `It saves your settings and data (${gigabytes(saved)}) before it switches, and needs the same space again if it has to go back.`);
}
function requireFreeSpace(home, needed, freeBytes = freeBytesOn, why = '') {
  const free = freeBytes(home);
  if (free >= needed) return;
  const detail = `This needs about ${gigabytes(needed)} of free disk space and ${gigabytes(free)} is free on the disk that holds ${home}. ${why} Nothing was changed. Free some space, then try again.`;
  throw Object.assign(new Error(detail), { updateOutcome: 'not_enough_disk_space', detail });
}
function validateSnapshot(tx) {
  const root = tx.snapshot;
  let marker;
  try {
    const st = fs.lstatSync(root);
    if (!st.isDirectory() || st.isSymbolicLink()) fail('transaction snapshot is not a real directory');
    const file = path.join(root, '.snapshot-complete.json');
    const info = fs.lstatSync(file);
    if (!info.isFile() || info.size > 64 * 1024 ** 2) fail('invalid transaction snapshot marker file');
    marker = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { fail('transaction snapshot is missing or incomplete; refusing to restore service state'); }
  // Legacy inventories did not seal entry contents. Preserve the journal and current state for manual recovery.
  if (marker?.complete === true && marker.version === undefined && marker.entries === undefined) {
    fail('transaction snapshot integrity is unverified: the legacy inventory did not seal its contents; refusing to restore service state. Keep the journal and both copies. To inspect the saved database without replacing live data, use `dalan restore SAVED_DB --archive OUT` (OUT must be a new path outside the bridge data folder). Explicit recovery will not restore this snapshot; use a reviewed complete verified backup or repair forward with the live data preserved.');
  }
  const known = marker?.complete === true ? marker.version === 1 && marker.backups === undefined
    : marker?.complete === COMPLETE_BUT_BACKUPS && marker.version === 2 && validLeftOut(marker.backups);
  if (!known || !marker.roots || !Array.isArray(marker.entries) ||
      SNAPSHOT_ROOTS.some(item => typeof marker.roots[item] !== 'boolean')) fail('transaction snapshot integrity manifest is missing or invalid; refusing to restore service state');
  if (canonical(snapshotInventory(root, marker.roots)) !== canonical(marker.entries)) fail('transaction snapshot integrity check failed; refusing to restore service state');
  return marker;
}
function unitPath(receipt, home) {
  if (!/^[A-Za-z0-9_.@-]+$/.test(String(receipt.unit ?? ''))) fail('invalid service unit name in receipt');
  const xdg = process.env.XDG_CONFIG_HOME;
  const dir = receipt.unit_dir || path.join(xdg && path.isAbsolute(xdg) ? xdg : path.join(os.homedir(), '.config'), 'systemd/user');
  if (!path.isAbsolute(dir) || dir.includes('\n')) fail('invalid service unit directory in receipt');
  const name = String(receipt.unit).endsWith('.service') ? String(receipt.unit) : `${receipt.unit}.service`;
  return path.join(dir, name);
}
// A 0.6.0 or 0.6.1 receipt names no package, node binary or unit directory. Read them from the unit that runs the service,
// so the first update adopts the install with no hand step and keeps the node binary the service already uses.
function adoptInstall(receipt, home) {
  if (receipt.repo && receipt.node && receipt.unit_dir) return receipt;
  const file = unitPath(receipt, home);
  let text;
  try { const st = fs.lstatSync(file); if (!st.isFile() || st.isSymbolicLink()) fail('not a regular file'); text = fs.readFileSync(file, 'utf8'); }
  catch { fail(`cannot read the service unit to adopt this install: ${file}`); }
  // 0.6.0 and 0.6.1 wrote WorkingDirectory with a trailing slash; compare normalized paths and record the normalized repo.
  const written = text.match(/^WorkingDirectory=(.+)$/m)?.[1], exec = text.match(/^ExecStart=(\S+) (\S+)$/m);
  const repo = written && path.isAbsolute(written) ? path.resolve(written) : null;
  if (!repo || !exec || !path.isAbsolute(exec[2]) || path.resolve(exec[2]) !== path.join(repo, 'src/server.mjs') || !path.isAbsolute(exec[1])) fail(`service unit does not contain a supported Dalan command: ${file}`);
  return { ...receipt, repo: receipt.repo ?? repo, node: receipt.node ?? exec[1], unit_dir: receipt.unit_dir ?? path.dirname(file) };
}
function rewriteUnit(file, current, home) {
  if (!fs.existsSync(file)) fail(`service unit is missing: ${file}`);
  const st = fs.lstatSync(file);
  if (!st.isFile() || st.isSymbolicLink()) fail(`service unit must be a regular file: ${file}`);
  const before = fs.readFileSync(file, 'utf8');
  const oldRepoWritten = before.match(/^WorkingDirectory=(.+)$/m)?.[1];
  const oldRepo = oldRepoWritten && path.isAbsolute(oldRepoWritten) ? path.resolve(oldRepoWritten) : oldRepoWritten;
  const exec = before.match(/^ExecStart=(.+)$/m)?.[1];
  if (!oldRepo || !exec || !/\/src\/server\.mjs(?:\s.*)?$/.test(exec)) fail(`service unit does not contain a supported Dalan command: ${file}`);
  const after = before.split('\n').map(line => /^WorkingDirectory=/.test(line) ? `WorkingDirectory=${current}` : /^ExecStart=/.test(line) ? line.replace(/\/src\/server\.mjs(\s.*)?$/, (m, tail) => `${path.sep}src${path.sep}server.mjs${tail ?? ''}`) : line).join('\n');
  // Preserve the selected package in ExecStart, including its node executable prefix.
  const fixed = after.replaceAll(`${oldRepo}/src/server.mjs`, `${current}/src/server.mjs`);
  const lines = fixed.split('\n').filter(l => !/^Exec(?:StartPre|Condition)=.*\sservice recover\s/.test(l));
  const i = lines.findIndex(l => /^ExecStart=/.test(l));
  const execLine = lines[i].slice('ExecStart='.length), nodeBin = execLine.slice(0, execLine.indexOf(' '));
  lines.splice(i + 1, 0, systemdRecoveryCondition(nodeBin, current, home));
  atomic(file, lines.join('\n')); fs.chmodSync(file, st.mode & 0o777); return before;
}
// At commit the unit was just rewritten: refresh its fingerprint and start a new operation. A legacy receipt gets its manifest now,
// from the unit this update wrote plus any auto-update unit that is exactly what this release would generate.
function recordManifest(receipt, unitFile, home) {
  receipt.manifest_schema = MANIFEST_SCHEMA;
  receipt.operation_id = randomUUID();
  if (!unitFile) return;
  const dir = path.dirname(unitFile), names = [path.basename(unitFile)];
  if (Array.isArray(receipt.managed_entries)) { receipt.managed_entries = mergeManagedEntries(receipt.managed_entries, managedEntries(dir, names)); return; }
  const unrecorded = [];
  try {
    for (const [name, text] of Object.entries(autoUpdateUnits({ home, unit: receipt.unit, node: receipt.node }).files)) {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) continue;
      if (fs.lstatSync(file).isFile() && fs.readFileSync(file, 'utf8') === text) names.push(name); else unrecorded.push(file);
    }
  } catch { /* the units cannot be generated for this receipt: record the main unit only */ }
  receipt.managed_entries = managedEntries(dir, names);
  if (unrecorded.length) receipt.managed_entries_unrecorded = unrecorded;
}
function select(home, repo) {
  const current = path.join(home, 'current'), tmp = path.join(home, `.current-${randomUUID()}`);
  fs.symlinkSync(path.relative(home, repo), tmp); fs.renameSync(tmp, current);
}
export function prune(home, active, previous, receiptRepo) {
  const root = path.join(home, 'versions'); if (!fs.existsSync(root)) return;
  const dirs = fs.readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && !d.isSymbolicLink()).map(d => d.name).sort((a,b) => b.localeCompare(a, undefined, { numeric: true }));
  const protectedPaths = [];
  // The way back needs the older release for as long as its saved copy exists.
  for (const target of [path.join(home, 'current'), receiptRepo, ...keptUpdates(home).map(kept => keptJournal(kept)?.oldRepo)]) {
    try { if (target && fs.existsSync(target)) protectedPaths.push(fs.realpathSync(target)); } catch { /* an unavailable target cannot identify a version directory */ }
  }
  const keep = new Set([active, previous].filter(name => dirs.includes(name)));
  for (const name of dirs) {
    const directory = fs.realpathSync(path.join(root, name));
    if (protectedPaths.some(target => {
      const relative = path.relative(directory, target);
      return relative === '' || relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    })) keep.add(name);
  }
  for (const name of dirs) { if (keep.size >= 3) break; keep.add(name); }
  for (const name of dirs) if (!keep.has(name)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
}
async function probeStarting(probe, home, receipt, healthTimeoutMs, { extraMs, pid, lookMs = SLOW_START_LOOK_MS }) {
  // One end for the whole wait. Asking for the process counts as waiting too, and nothing is asked once the time is over.
  const end = performance.now() + healthTimeoutMs + extraMs, left = () => end - performance.now();
  let failure, started = null;
  try { return await probeReady(probe, home, receipt, healthTimeoutMs); } catch (error) { failure = error; }
  if (extraMs <= 0) throw failure;
  while (left() > 0) {
    const now = await pid(receipt);
    if (now === null || started !== null && now !== started || left() <= 0) break; // stopped, unknown or started again: no extra time
    started = now;
    try { return await probeReady(probe, home, receipt, Math.min(lookMs, left())); }
    catch { /* the first failure names the window that every update has */ }
  }
  throw failure;
}
async function probeReady(probe, home, receipt, healthTimeoutMs = HEALTH_TIMEOUT_MS) {
  const deadline = performance.now() + healthTimeoutMs;
  let error;
  for (let remaining = deadline - performance.now(); remaining > 0; remaining = deadline - performance.now()) {
    const controller = new AbortController();
    let timer;
    const expired = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error('health probe did not respond'));
        controller.abort();
      }, Math.ceil(remaining));
    });
    try {
      const live = await Promise.race([
        probe(home, receipt, { timeout: Math.max(1, Math.min(remaining, HEALTH_PROBE_ATTEMPT_TIMEOUT_MS)), signal: controller.signal }),
        expired,
      ]);
      if (performance.now() < deadline) return live;
    } catch (e) { error = e; }
    finally { clearTimeout(timer); }
    if (controller.signal.aborted) break;
    const delay = Math.min(150, Math.max(0, deadline - performance.now()));
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
  }
  throw new Error(`service health check timed out after ${healthTimeoutMs}ms${error ? `: ${error.message}` : ''}`);
}
function readJournal(home) {
  const file = path.join(home, 'update-transaction.json');
  let txStat;
  try { txStat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  if (!txStat.isFile() || txStat.isSymbolicLink() || (txStat.mode & 0o777) !== 0o600) fail('update transaction must be a private regular file');
  let tx;
  try { tx = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail('update transaction is invalid JSON'); }
  const oldReceipt = tx?.oldReceipt;
  if (!sameHome(tx.home, home) || !oldReceipt || !sameHome(oldReceipt.home, home) || oldReceipt.schema_version !== 1 || !oldReceipt.unit ||
      !tx.oldRepo || !tx.oldVersion || !tx.snapshot || !['prepared', 'switched', 'committed', 'forward_retaining'].includes(tx.phase)) fail('invalid interrupted update transaction');
  if (tx.unitFile !== (oldReceipt.unit && oldReceipt.platform !== 'darwin' ? unitPath(oldReceipt, home) : null) || !tx.oldCatalogs || typeof tx.oldCatalogs !== 'object') fail('update transaction control data is invalid');
  const snapshotAt = path.resolve(realHome(path.dirname(tx.snapshot)), path.basename(tx.snapshot));
  if (tx.owner_go_back === true && tx.phase !== 'committed' ? tx.phase !== 'switched' || !keptUpdates(home).some(kept => path.join(kept, 'update-backup', 'snapshot') === snapshotAt)
    : snapshotAt !== path.join(home, 'update-backup', 'snapshot')) fail('update transaction snapshot path is invalid');
  if(Object.hasOwn(tx,'cleanup_confirmed')&&(tx.cleanup_confirmed!==true||tx.phase==='forward_retaining'))
    throw restoreRecoveryRequired();
  if(tx.phase==='forward_retaining'&&(!KEPT_FORWARD.has(tx.forward_refusal)||typeof tx.candidate!=='string'||
      typeof tx.fence_release!=='string'||!tx.fence_release))throw restoreRecoveryRequired();
  if(Object.hasOwn(tx,'rollback_retention')) {
    const r=tx.rollback_retention;
    if(tx.phase!=='switched'||tx.fence_release!==tx.oldVersion||!r||
        typeof r.aside!=='string'||!/^\.config\.previous-[0-9a-f-]{36}$/.test(r.aside)||
        !Array.isArray(r.identity)||r.identity.length!==2||!r.identity.every(value=>typeof value==='string'&&/^\d+$/.test(value))||
        (r.selective!==null&&(typeof r.selective!=='string'||!/^[0-9a-f]{64}$/.test(r.selective))))
      throw rollbackRetentionHold();
  }
  return { file, tx };
}
// Only the exact pair observed on the trial copy can explain changed rows. Older journals
// named whole tables, which could hide a later revocation in a different row.
function matchesMigration(tx, before, after) {
  const matches = (mark, state) => mark?.schema === state.schema &&
    mark.history_digest === state.history_digest && mark.fact_digest === state.fact_digest;
  const plan = tx.backup_migration;
  return validBackupMigration(plan) && plan.schema_from === before.schema && plan.schema_to === after.schema &&
    matches(tx.migration_proof?.before, before) && matches(tx.migration_proof?.after, after);
}
// Reading the saved copy must leave the sealed snapshot as it was. SQLite opens a WAL-mode file, even read-only, by creating its -shm and -wal
// files beside it or rewriting the ones already there, and the snapshot's integrity check hashes every file. So the database and its sidecars
// are read from a throwaway copy beside the snapshot; the snapshot itself is never opened.
// Only a savedHistoryState scratch directory holds these disposable copies.
function removeStaleSavedReads(home) {
  const root = path.join(home, 'update-backup');
  const owner = process.getuid?.();
  const privateDirectory = stat => stat?.isDirectory() && (stat.mode & 0o077) === 0 && (owner === undefined || stat.uid === owner);
  if (!privateDirectory(fs.lstatSync(root, { throwIfNoEntry: false }))) return;
  const scratchNames = new Set(['bridge.db', 'bridge.db-wal', 'bridge.db-shm']);
  for (const name of fs.readdirSync(root)) {
    if (!/^saved-read-[A-Za-z0-9]{6}$/.test(name)) continue;
    const dir = path.join(root, name);
    if (!privateDirectory(fs.lstatSync(dir, { throwIfNoEntry: false }))) continue;
    const files = fs.readdirSync(dir);
    if (files.some(file => !scratchNames.has(file) || !fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false })?.isFile())) continue;
    for (const file of files) fs.unlinkSync(path.join(dir, file));
    fs.rmdirSync(dir);
  }
}
function savedHistoryState(saved, scratchRoot) {
  fs.mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
  const scratch = fs.mkdtempSync(path.join(scratchRoot, 'saved-read-'));
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(saved + suffix)) fs.copyFileSync(saved + suffix, path.join(scratch, 'bridge.db' + suffix));
    }
    return historyState(path.join(scratch, 'bridge.db'));
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}
const uncoveredDataCode='restore_managed_data_uncovered';
function assertRollbackDataCovered(home,tx) {
  const live=defaultPath(home,'.local/share/dot-bridge/bridge.db');
  assertManagedRestoreCoverage(live,{managedHome:home});
  // The recorded managed target and the copied selector must also be covered.
  // A saved symlink describes a path, not a copy of its target.
  const recorded=tx.oldReceipt?.install_data_path;
  if(typeof recorded==='string'&&path.isAbsolute(recorded))
    assertManagedRestoreCoverage(path.join(recorded,'bridge.db'),{managedHome:home});
  if(!present(tx.snapshot)?.isDirectory())return; // snapshot validation retains responsibility for a missing or non-directory snapshot
  const saved=path.join(tx.snapshot,path.relative(home,live));
  assertManagedRestoreCoverage(saved,{managedHome:tx.snapshot});
  const selectedSaved=defaultPath(tx.snapshot,'.local/share/dot-bridge/bridge.db');
  if(selectedSaved!==saved)assertManagedRestoreCoverage(selectedSaved,{managedHome:tx.snapshot});
}
function refuseRollbackPastNewRows(home, tx) {
  assertRollbackDataCovered(home,tx);
  if(tx.owner_go_back)return; // the owner said yes to losing the newer work (goBackService)
  const relative = path.relative(home, defaultPath(home, '.local/share/dot-bridge/bridge.db'));
  const live = path.join(home, relative), saved = path.join(tx.snapshot, relative);
  const cannotVerify = () => Object.assign(new Error('rollback_unverified: the live database could not be read. Its history is unknown, so the update was not rolled back.'), { code: 'rollback_unverified' });
  let stat;
  try { stat = fs.lstatSync(live); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw cannotVerify();
  }
  if (!stat.isFile()) throw cannotVerify();
  let now;
  try { now = historyState(live); } catch { throw cannotVerify(); }
  let before = null;
  if (fs.existsSync(saved)) { try { before = savedHistoryState(saved, path.dirname(tx.snapshot)); } catch { before = undefined; } }
  const effectRefusal=compareRetainedEffects(before,now);
  if(effectRefusal?.code==='retained_effect_evidence_incomparable')
    throw Object.assign(new Error(`rollback_unverified: retained local effect evidence cannot be compared to the saved copy (differing table(s): ${effectRefusal.tables.join(', ')}). The update was not rolled back.`),
      {code:'rollback_unverified',reason:effectRefusal.code,tables:effectRefusal.tables});
  const rows = state => Object.values(state.high_water).reduce((sum, n) => sum + (typeof n === 'number' ? n : 0), 0);
  if (before&&!effectRefusal) {
    let shaped;
    try { shaped = historyState(live, { shape: before.fact_shape }); } catch { throw cannotVerify(); }
    if (before.history_digest === shaped.history_digest && before.fact_digest === shaped.fact_digest) return;
    if (matchesMigration(tx, before, shaped)) return;
  }
  if (before === null && !effectRefusal && rows(now) === 0) return;
  throw Object.assign(new Error(`rollback_past_new_commit: the update could not be undone because ${before === undefined ? 'the copy of your data saved before it cannot be read' : 'your data holds jobs, claims or results newer than the copy saved before it'}${effectRefusal ? `. Retained effect table(s) that changed since the saved copy: ${effectRefusal.tables.join(', ')}` : ''}. The earlier release cannot take over newer data, so going on means fixing forward: run \`dalan service update\` again once a corrected release is out, or read the saved copy without replacing anything with \`dalan restore ${saved} --archive OUT\`, where OUT is a new file path outside the bridge data folder. Your current data is ${live}.`), { code: 'rollback_past_new_commit', ...(effectRefusal ? { reason: effectRefusal.code, tables: effectRefusal.tables } : {}) });
}
// A witness that IS a replaced root cannot be parked: parking moves the whole current root aside, the snapshot root is put back,
// and the finally then deletes that restored root and renames the current one back — a rollback that reports success and changes
// nothing (the database under `.local` included). Refuse it typed, by canonical path so a link cannot hide the equality; a witness
// in a proper subfolder of a root is parked as before.
const canonicalPath = target => {
  const rest = []; let at = path.resolve(target);
  for (;;) {
    try { return path.join(fs.realpathSync(at), ...rest.reverse()); } catch { /* resolve the nearest folder that exists */ }
    const up = path.dirname(at);
    if (up === at) return path.resolve(target);
    rest.push(path.basename(at)); at = up;
  }
};
function refuseWitnessAtReplacedRoot(home, witness = witnessRootFor(home)) {
  const witnessReal = canonicalPath(witness);
  for (const item of ['.config', '.local']) {
    if (witnessReal !== canonicalPath(path.join(home, item))) continue;
    throw Object.assign(new Error(`rollback_witness_is_replaced_root: the witness folder ${witness} is the ${item} folder itself, which a rollback replaces whole, so it cannot be kept aside while the saved copy is put back. Nothing was changed. Point DALAN_WITNESS_DIR at a folder inside ${item} or outside the service home, then run \`dalan service update\` again once a corrected release is out.`), { code: 'rollback_witness_is_replaced_root' });
  }
}
// The guard decides twice and rewrites nothing in between. Once before the service is stopped (a cheap early exit), and once after it has stopped and
// drained, when no writer is left, so a claim taken during the drain is seen. Only the second answer is final: if it refuses, the service is started
// again as it was, the fence is left naming the release that was running, and the pending update is closed as a forward repair: the journal and the
// saved copy move to update-backup.kept-<time> (never deleted), so no later start or update retries the rollback.
function rollbackRefusal(home, tx) {
  // A go-back drops later settings with the owner's yes, so an edited settings file must not stop it.
  try { if (!tx.owner_go_back) assertRollbackConfig(home,tx); refuseRollbackPastNewRows(home, tx); refuseWitnessAtReplacedRoot(home); return null; } catch (error) { if (['rollback_past_new_commit', 'rollback_unverified', 'rollback_witness_is_replaced_root'].includes(error.code)) return error; throw error; }
}
// What is true now, read from the service itself: it answers its health probe or it does not. `running` is the receipt of the release that should be
// answering (the candidate, since a refused rollback leaves it selected). With `restartIfDown`, a service that does not answer is started once before the
// sentence is written, so a candidate that crashed before the check does not stay down for lack of anyone to start it.
async function serviceStateSentence(probe, home, running, { control, restartIfDown = false } = {}) {
  const answer = async () => { try { return await probeReady(probe, home, running, 3000); } catch { return null; } };
  let live = await answer();
  if (!live && restartIfDown && control) { try { await control(running, 'restart'); } catch { /* the sentence says whether it runs */ } live = await answer(); }
  return live ? `The service is running release ${live.version}.` : 'The service is not answering. Start it again; the release selected now is the only one that can open your data.';
}
// A refused rollback leaves the candidate selected, so the install receipt must name it, exactly as a commit does: the next update expects the running
// release to match `receipt.repo`, and the unit file the switch rewrote must match the recorded managed entries. The live service-catalog.json names the
// candidate too and is removed. Returns a sentence when the receipt could not be moved forward; the refusal stands either way.
function configInventory(dir, excluded=null) {
  const name=path.basename(dir);
  if(!present(dir))return [];
  const rows=snapshotInventory(path.dirname(dir),{[name]:true},null,{rootNames:[name],excluded:excluded?path.join(name,excluded):null});
  return rows.filter(x=>x.path!==name).map(x=>({...x,path:path.relative(name,x.path)}));
}
export function configWriterPostimage(text,mode=0o600) {
  return {bytes:Buffer.byteLength(text),sha256:createHash('sha256').update(text).digest('hex'),mode};
}
function recordConfigPostimage(home,tx,rel,text) {
  const next={...tx.config_postimages,[rel]:configWriterPostimage(text)};
  atomic(path.join(home,'update-transaction.json'),JSON.stringify({...tx,config_postimages:next}));
  // Publication must have returned successfully before this map is authoritative.
  tx.config_postimages=next;
}
function matchesConfigPostimage(entry,post) {
  return entry?.type==='file'&&!!post&&entry.bytes===post.bytes&&entry.sha256===post.sha256&&entry.mode===post.mode;
}
export function changedRollbackConfig(saved,displaced,postimages={}) {
  const before=new Map(saved.map(row=>[row.path,row]));
  return displaced.filter(row=>row.type!=='directory'&&canonical(before.get(row.path))!==canonical(row)&&
    !matchesConfigPostimage(row,Object.hasOwn(postimages,row.path)?postimages[row.path]:null));
}
function verifiedConfigLeaf(base,rel) {
  for(const directory of [base,path.join(base,path.dirname(rel))]) {
    const entry=present(directory);
    if(!entry)return undefined;
    if(!entry.isDirectory()||entry.isSymbolicLink())throw new Error('configuration directory is not verified');
  }
  // Use the checked snapshot reader without walking the rest of the config tree.
  const rows=snapshotInventory(base,{[rel]:true},null,{rootNames:[rel],leafRoots:true});
  return rows[0];
}
function copyChangedConfigFile(source,dst,mode) {
  const src=fs.openSync(source,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const original=fs.fstatSync(src);
    if(!original.isFile())throw new Error('configuration source is not regular');
    const fd=fs.openSync(dst,'wx',mode);
    try {
      fs.fchmodSync(fd,mode);
      let offset=0;
      const buffer=Buffer.alloc(128*1024);
      while(offset<original.size) {
        const n=fs.readSync(src,buffer,0,Math.min(buffer.length,original.size-offset),offset);
        if(n<=0)throw new Error('configuration source changed during copy');
        for(let at=0;at<n;) {
          const written=fs.writeSync(fd,buffer,at,n-at);
          if(written<=0)throw new Error('configuration copy made no progress');
          at+=written;
        }
        offset+=n;
      }
      const actual=fs.fstatSync(src);
      if(actual.size!==offset||actual.mtimeMs!==original.mtimeMs||actual.ctimeMs!==original.ctimeMs)
        throw new Error('configuration source changed during copy');
    } finally {fs.closeSync(fd);}
  } finally {fs.closeSync(src);}
}

function rollbackRetentionHold(cause) {
  const error=restoreRecoveryRequired(cause);
  error.message='restore_recovery_required: Rollback configuration retention is not confirmed. Leave the active update journal and all displaced and fallback copies unchanged; retry service recovery after correcting the storage problem.';
  return error;
}
function rollbackConfigIdentity(file) {
  const st=fs.lstatSync(file,{bigint:true});
  if(!st.isDirectory())throw rollbackRetentionHold();
  return [String(st.dev),String(st.ino)];
}
function rollbackConfigDigest(rows) {
  return createHash('sha256').update(canonical(rows)).digest('hex');
}
function preserveRollbackConfig(home,tx,aside,witness) {
  if(!aside)return null;
  const base=path.join(home,'.config'), relative=path.relative(canonicalPath(base),canonicalPath(witness));
  const excluded=relative&&!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative)?relative:null;
  try {
    let displaced, changed;
    try { displaced=configInventory(aside,excluded); changed=changedRollbackConfig(configInventory(path.join(tx.snapshot,'.config'),excluded),displaced,tx.config_postimages); }
    catch { changed=null; }
    if(changed?.length===0&&canonical(displaced)===canonical(configInventory(aside,excluded))) {
      // Under the name of a half-written folder first: a half-deleted one must not look like the replaced settings.
      const going=path.join(home,'.config.restore-'+process.pid);
      fs.renameSync(aside,going);fs.rmSync(going,{recursive:true,force:true});return null;
    }
    const identity=rollbackConfigIdentity(aside);
    const selective=changed?.length&&changed.every(row=>row.type==='file')?rollbackConfigDigest(changed):null;
    const retaining={...tx,fence_release:tx.oldVersion,rollback_retention:{aside:path.basename(aside),identity,selective,excluded}};
    // The archive locates the fallback by this journal inode. This is the only
    // write to its contents, and it precedes the first archive link.
    atomic(path.join(home,'update-transaction.json'),JSON.stringify(retaining));
    return finishRollbackConfigRetention(home,retaining,{changed,displaced});
  } catch(error) { throw rollbackRetentionHold(error); }
}

function finishRollbackConfigRetention(home,tx,initial=null) {
  const {aside:name,identity,selective,excluded}=tx.rollback_retention;
  const aside=path.join(home,name);
  let noticePath;
  const outputDigest=output=>rollbackConfigDigest(configInventory(output).filter(row=>row.type!=='directory'));
  try {
    const kept=archiveQualifiedUpdateFallback(home,tx,({kept,syncTree,syncDirectory})=>{
      const output=path.join(kept,'changed-config'), fallback=path.join(kept,'changed-config.replaced');
      const exact=file=>canonical(rollbackConfigIdentity(file))===canonical(identity);
      if(present(fallback)) {
        if(present(aside)||!exact(fallback))throw rollbackRetentionHold();
        syncTree(fallback);syncDirectory(kept);syncDirectory(home);
        noticePath=fallback;return;
      }
      if(!present(aside)) {
        // A previous invocation could delete the duplicate only after the
        // complete, inventoried selective copy and archive were confirmed.
        if(!selective||outputDigest(output)!==selective)throw rollbackRetentionHold();
        syncTree(output);syncDirectory(kept);noticePath=output;return;
      }
      if(!exact(aside))throw rollbackRetentionHold();
      if(initial&&selective)try {
        fs.mkdirSync(output,{mode:0o700});
        for(const row of initial.changed) {
          const source=path.join(aside,row.path), dst=path.join(output,row.path);
          privateDir(path.dirname(dst));copyChangedConfigFile(source,dst,row.mode);
        }
        if(outputDigest(output)!==selective)throw rollbackRetentionHold();
        syncTree(output);syncDirectory(kept);
        if(canonical(initial.displaced)!==canonical(configInventory(aside,excluded)))throw rollbackRetentionHold();
        noticePath=output;return;
      } catch { /* The exact original remains the source of truth. */ }
      fs.renameSync(aside,fallback);
      syncTree(fallback);syncDirectory(kept);syncDirectory(home);
      noticePath=fallback;
    },{retireJournal:false});
    if(present(aside)) {
      if(!initial||canonical(rollbackConfigIdentity(aside))!==canonical(identity)||
          canonical(initial.displaced)!==canonical(configInventory(aside,excluded)))throw rollbackRetentionHold();
      const retired=path.join(kept,'changed-config.original-retirement');
      if(present(retired))throw rollbackRetentionHold();
      fs.renameSync(aside,retired);
      // Original retirement takes place only after confirming the durable
      // selective copy; a crash leaves a duplicate inside the kept directory
      // rather than a sibling that would block future namespace recovery.
      try {fs.rmSync(retired,{recursive:true,force:true});}catch { /* Only a redundant copy remains. */ }
    }
    // Separate success here from retiring the journal in the existing caller.
    // A crash before retirement can re-prove the same archived material.
    const dir=fs.openSync(home,fs.constants.O_RDONLY|fs.constants.O_DIRECTORY);
    try {fs.fsyncSync(dir);}finally{fs.closeSync(dir);}
    return `Configuration files changed during the update were kept in ${noticePath}; compare them with the restored files.`;
  } catch(error) {throw rollbackRetentionHold(error);}
}

export function adoptCandidate(home, tx, {
  io=fs, leaf=verifiedConfigLeaf, receiptFor=readReceipt, saveManifest=recordManifest,
  savePostimage=recordConfigPostimage, writeAtomic=atomic, exists=present,
}={}) {
  if(!tx.candidate)return '';
  const receipt=path.join('dot-bridge','service-install.json');
  const catalog=path.join('dot-bridge','service-catalog.json');
  const root=path.join(home,'.config');
  const saved=path.join(tx.snapshot,'.config');
  const unchanged=[];
  try {
    const before=leaf(saved,receipt), current=leaf(root,receipt);
    if(!matchesConfigPostimage(current,tx.config_postimages?.[receipt])&&!matchesConfigPostimage(current,before))
      throw new Error('receipt not an observed updater or pre-update revision');
    const {file,value}=receiptFor(home);
    const version=JSON.parse(io.readFileSync(path.join(tx.candidate,'package.json'),'utf8')).version;
    const alreadyAdopted=matchesConfigPostimage(current,tx.config_postimages?.[receipt])&&
      value.repo===tx.candidate&&value.version===version&&
      canonical(value.release_integrity)===canonical(tx.candidate_integrity||undefined);
    if(!alreadyAdopted) {
      // A retained backup is joined to this journal by inode, not by JSON.
      // Once retention has linked the journal, never replace that locator.
      const journal=io.lstatSync(path.join(home,'update-transaction.json'));
      if(journal.nlink!==1||!exists(path.dirname(tx.snapshot)))throw new Error('receipt adoption is not confirmed before fallback retention');
      value.repo=tx.candidate;
      value.version=version;
      if(tx.candidate_integrity)value.release_integrity=tx.candidate_integrity;else delete value.release_integrity;
      saveManifest(value,tx.unitFile,home);
      const text=JSON.stringify(value);
      savePostimage(home,tx,receipt,text);
      if(canonical(leaf(root,receipt))!==canonical(current))throw new Error('receipt changed during adoption');
      writeAtomic(file,text);
    }
  } catch { unchanged.push('service-install.json'); }
  try {
    const current=leaf(root,catalog);
    if(current) {
      if(matchesConfigPostimage(current,tx.config_postimages?.[catalog]))io.rmSync(path.join(root,catalog),{force:true});
      else unchanged.push('service-catalog.json');
    }
  } catch { unchanged.push('service-catalog.json'); }
  return unchanged.length ? ` Dalan did not confirm updating ${unchanged.join(' and ')}; run \`dalan service install\` again before the next update.` : '';
}
function keepForward(home,tx,refusal,state='') {
  const active=readJournal(home);
  if(!active||active.tx.phase!=='switched'||active.tx.snapshot!==tx.snapshot||
      active.tx.candidate!==tx.candidate||!KEPT_FORWARD.has(refusal.code))throw restoreRecoveryRequired();
  const candidateVersion=forwardCandidateVersion(home,active.tx);
  const retaining={...active.tx,phase:'forward_retaining',forward_refusal:refusal.code,fence_release:candidateVersion};
  try { atomic(active.file,JSON.stringify(retaining)); }
  catch(error) {throw restoreRecoveryRequired(error);}
  // Do not retry rollback if retention is interrupted, even if the original
  // refusal reason (for example an unobservable database) later clears.
  return finishForwardRetention(home,retaining,refusal,state);
}
function forwardCandidateVersion(home,tx) {
  try {
    if(fs.realpathSync(path.join(home,'current'))!==fs.realpathSync(tx.candidate))throw restoreRecoveryRequired();
    const {version}=JSON.parse(fs.readFileSync(path.join(tx.candidate,'package.json'),'utf8'));
    if(typeof version!=='string'||!version||(tx.phase==='forward_retaining'&&version!==tx.fence_release))
      throw restoreRecoveryRequired();
    return version;
  } catch(error) {if(error.code==='restore_recovery_required')throw error;throw restoreRecoveryRequired(error);}
}
function finishForwardRetention(home,tx,refusal,state='') {
  forwardCandidateVersion(home,tx);
  // An undo that was cut off can have moved the backups out of the way before it was refused.
  if(backupsParked(tx))putBackupsBack(home,tx,validateSnapshot(tx));
  const adoption=adoptCandidate(home,tx);
  const kept=archiveQualifiedUpdateFallback(home,tx);
  refusal.message+=`${state?` ${state}`:''}${adoption} The pending update was closed; its saved copy is kept in ${path.join(kept,'update-backup')}.`;
  refusal.kept=kept;
  return refusal;
}
const configAsideRecord = tx => path.join(path.dirname(tx.snapshot),'config-rollback-aside.json');
const asideFingerprint = (home,dir) => createHash('sha256')
  .update(JSON.stringify(snapshotInventory(home,{'.config':true},{'.config':dir}))).digest('hex');
// Persist the exact tree we are about to move. An absent live directory
// alone does not prove that rollback moved it, nor which aside is ours.
function rememberConfigAside(home,tx,live,aside,stat) {
  assertConfigRollbackImages({home,snapshot:tx.snapshot,fromVersion:tx.oldVersion,toVersion:tx.config_migration_target});
  const child=path.basename(defaultPath(home,'.config/dot-bridge'));
  const fingerprint=asideFingerprint(home,live);
  atomic(configAsideRecord(tx),JSON.stringify({name:path.basename(aside),child,dev:stat.dev,ino:stat.ino,fingerprint}));
}
function interruptedConfigDir(home,tx) {
  if(fs.lstatSync(path.join(home,'.config'),{throwIfNoEntry:false}))return undefined;
  const record=configAsideRecord(tx), marker=fs.lstatSync(record,{throwIfNoEntry:false});
  if(!marker)return undefined; // Old journals cannot prove that an arbitrary aside belongs to them.
  const stale=()=>Object.assign(new Error('Interrupted config rollback cannot verify the parked configuration. It was left intact.'),{code:'config_migration_stale'});
  try {
    if(!marker.isFile()||(marker.mode&0o777)!==0o600||marker.size>4096)throw stale();
    const {name,child,dev,ino,fingerprint}=JSON.parse(fs.readFileSync(record,'utf8'));
    if(!/^\.config\.previous-[a-f0-9-]{36}$/.test(name)||!['dalan','dot-bridge'].includes(child))throw stale();
    const aside=path.join(home,name), stat=fs.lstatSync(aside);
    if(!stat.isDirectory()||stat.dev!==dev||stat.ino!==ino||asideFingerprint(home,aside)!==fingerprint)throw stale();
    // Use only for comparison; the parked tree remains untouched, even on successful recovery.
    return path.join(aside,child);
  } catch { throw stale(); }
}
const stableConfigVersion=version=>typeof version==='string'&&/^\d+\.\d+\.\d+$/.test(version);
function assertRollbackConfig(home,tx) {
  let target=tx.config_migration_target;
  // Old journals did not name the crossing. Prefer the exact candidate or its
  // preserved fence; if neither is available, check all known guarded images.
  // The fallback is a config comparison ceiling, never a release selector.
  if(!stableConfigVersion(target)&&tx.candidate)try {
    target=JSON.parse(fs.readFileSync(path.join(tx.candidate,'package.json'),'utf8')).version;
  }catch {}
  if(!stableConfigVersion(target)&&tx.fence_release!==tx.oldVersion)target=tx.fence_release;
  if(!stableConfigVersion(target))target=CONFIG_MIGRATIONS.map(m=>m.to).sort(compareVersions).at(-1);
  if(target)assertConfigRollbackImages({home,snapshot:tx.snapshot,fromVersion:tx.oldVersion,toVersion:target,liveConfigDir:interruptedConfigDir(home,tx)});
  return target;
}
const syncDir = dir => { const fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } };
// Make a rename in `dir` last through a power cut, with every folder up to the home that may have been made for it.
function syncUpTo(home, dir) {
  for (let at = canonicalPath(dir); at.startsWith(home + path.sep); at = path.dirname(at)) if (fs.existsSync(at)) syncDir(at);
  syncDir(home);
}
// A restore that was cut off can leave its half-written and its replaced folders beside the live ones. They are its own only when its journal says that it
// had begun (`restore_started`, written after the check that no such folder was here). Then both folders go back to what they were before it, or to the saved
// state, and the restore starts over. The replaced settings return to their place, because they can hold edits that the owner gets back at the end.
// A stop at any step here leaves again one of the states that this handles.
function clearOwnHalfRestore(home) {
  for(const item of SNAPSHOT_ROOTS) {
    const live=path.join(home,item), written=live+'.restore-'+process.pid;
    withRestoreTreeNamespace(live,()=>{
      const left=restoreTreeResidue(live), replaced=left.filter(file=>path.basename(file).startsWith(item+'.previous-'));
      if(replaced.length>1)throw restoreRecoveryRequired();
      for(const file of left)if(!replaced.includes(file))fs.rmSync(file,{recursive:true,force:true});
      if(!replaced.length)return;
      if(item==='.local'&&present(live)) { fs.rmSync(replaced[0],{recursive:true,force:true});return; } // the saved data is in place; the other may be half deleted
      if(present(live))fs.renameSync(live,written);
      fs.renameSync(replaced[0],live);
      syncDir(home);
      fs.rmSync(written,{recursive:true,force:true});
    });
  }
}
// Put the old package, unit and saved state back on disk. Touches no service and probes nothing.
function restoreFiles(home, tx) {
  const marker=validateSnapshot(tx);
  // Infer a legacy config target from the prior candidate/fence before switching
  // the fence. Persist both decisions together, before selecting the old release.
  const target=tx.owner_go_back?null:assertRollbackConfig(home,tx);
  const inferred=!tx.config_migration_target&&stableConfigVersion(target)&&
    planConfigMigrations({home:tx.snapshot,fromVersion:tx.oldVersion,toVersion:target}).length;
  refuseRollbackPastNewRows(home, tx);
  // A go-back that was cut off starts over from the saved copy: its half-written folder and the replaced newer one both go. They are its own:
  // goBackService does not start while an earlier restore's leftovers are here.
  if(tx.owner_go_back)for(const item of SNAPSHOT_ROOTS)for(const left of restoreTreeResidue(path.join(home,item)))fs.rmSync(left,{recursive:true,force:true});
  // An interrupted config rollback's own verified aside is the one parked tree this recovery may proceed past.
  const parkedConfig=tx.owner_go_back?undefined:interruptedConfigDir(home,tx), allowConfigResidue=parkedConfig?[path.basename(path.dirname(parkedConfig)),'.config.restore-'+process.pid]:[];
  if(tx.restore_started!==true)for(const item of ['.config','.local'])assertRestoreTreeClear(path.join(home,item),fs,{allow:item==='.config'?allowConfigResidue:[]});
  const witness = witnessRootFor(home, { adopt: true }), parked = path.join(path.dirname(tx.snapshot), 'witness-kept');
  refuseWitnessAtReplacedRoot(home, witness);
  const rollback={...tx,restore_started:true,fence_release:tx.oldVersion,...(inferred?{config_migration_target:target}:{})};
  atomic(path.join(home,'update-transaction.json'),JSON.stringify(rollback));
  Object.assign(tx,rollback);
  // The fence now names the old release. Look again after it is down: a database that turned unreadable or newer
  // between the first look and the fence is refused here, before any file is replaced, and closes as a forward repair.
  refuseRollbackPastNewRows(home, tx);
  // A go-back selects the older release last (finishGoBack): until then the newer one, which knows this journal, finishes a go-back that was cut off.
  if (!tx.owner_go_back) select(home, tx.oldRepo);
  // A damaged plugin folder must never keep the service from going back.
  try {
    if (tx.owner_go_back && tx.go_back_plugins) switchRequesterPlugins(home, tx.go_back_plugins, { goBack: true });
    else switchRequesterPlugins(home, tx.requester_plugins, { rollback: true, goBack: tx.owner_go_back });
  }
  catch (error) { console.error(`dalan: the plugin for Claude Code and Codex did not go back (${error.message}). Run dalan status.`); }
  if (tx.unitFile && tx.oldUnit != null) atomic(tx.unitFile, tx.oldUnit);
  // The witness checkpoints are not part of the saved state (v3 line 791, Amendment 11 item 3). When DALAN_WITNESS_DIR, or a home that is the account's
  // own home, puts them inside `.local` or `.config`, putting back the saved `.config` or `.local` would delete every checkpoint written since the snapshot: the tail deletion the
  // witness exists to detect. That folder is parked beside the snapshot and put back as it is now; a run that stopped while it was parked finds it there.
  // Either replaced root can hold the witness (`witnessRootFor` accepts any explicit path), compared by real path so a link cannot hide it.
  const leftover = fs.existsSync(parked), witnessReal = canonicalPath(witness), keep = ['.config', '.local'].some(item => witnessInsideHome(witnessReal, canonicalPath(path.join(home, item)))) && (leftover || fs.existsSync(witness));
  if (keep) { // synced also when an earlier run parked it: that run may have stopped before its own sync
    if (!leftover) fs.renameSync(witness, parked);
    syncDir(path.dirname(parked)); syncUpTo(home, path.dirname(witness));
  }
  // A saved copy without the finished backups: they leave the data folder before it is replaced. The failed release's own copy from before its change
  // of the data format goes with the data it belongs to, as ever: the saved copy holds the same state.
  if(marker.backups) {
    const failed=!tx.owner_go_back&&validBackupMigration(tx.backup_migration)?`-u${tx.backup_migration.update_id}.bak`:null;
    parkBackups(home,tx,marker,name=>failed!==null&&name.endsWith(failed));
  }
  // Not before the checkpoints and the backups are out of the way: a run that failed may have put them back into a folder that goes now.
  clearOwnHalfRestore(home);
  let displacedConfig, replaced=false;
  try {
    displacedConfig=replaceTree(path.join(tx.snapshot,'.config'),path.join(home,'.config'),
      {allowResidue:allowConfigResidue,retainReplaced:true,...(tx.config_migration_target?{beforeAside:(live,aside,stat)=>rememberConfigAside(home,tx,live,aside,stat)}:{})});
    // Not for the settings: there the replaced folder stays, and two names of one file would change together.
    const known=savedFrom?.home===home&&savedFrom.ready===tx.snapshot?savedFrom.seen:null;
    replaceTree(path.join(tx.snapshot,'.local'),path.join(home,'.local'),known?{copy:(_saved,staging)=>copyBack(tx.snapshot,home,'.local',staging,known)}:{});
    replaced=true;
  }
  finally {
    // After a failure too, unless the data folder is away just now: then they stay parked, and the next run finds them.
    try { if(marker.backups&&(replaced||present(path.join(home,marker.backups.dir))))putBackupsBack(home,tx,marker); }
    finally { if (keep) { fs.rmSync(witness, { recursive: true, force: true }); fs.mkdirSync(path.dirname(witness), { recursive: true, mode: 0o700 }); fs.renameSync(parked, witness); syncUpTo(home, path.dirname(witness)); syncDir(path.dirname(parked)); } }
  }
  rebindRestoredServiceHome(home, defaultPath(home, '.config/dot-bridge'), defaultPath(home, '.local/share/dot-bridge'));
  if(tx.owner_go_back) { // the owner said yes to losing later settings
    if(displacedConfig)fs.rmSync(displacedConfig,{recursive:true,force:true});
    syncDir(home);
    return null;
  }
  syncDir(home);
  return preserveRollbackConfig(home,tx,displacedConfig,witness);
}
// Everything is back; what is left is to select the older release and drop the journal. An older release may not know the journal of a go-back, but
// every one knows a committed update and only removes its record. So the journal becomes that first: before the selection the newer release
// finishes it here, after it the older release finishes it in its own way.
function finishGoBack(home, tx) {
  if (tx.phase !== 'committed') atomic(path.join(home, 'update-transaction.json'), JSON.stringify({ ...tx, phase: 'committed', snapshot: path.join(home, 'update-backup', 'snapshot') }));
  select(home, tx.oldRepo);
  syncDir(home);
}
function discardJournal(home, tx, { warnOnFallbackRemoval = false } = {}) {
  if (tx.owner_go_back) { // the kept copy stays; only the attempt marker of an automatic retry can be here
    fs.rmSync(path.join(home, 'update-backup'), { recursive: true, force: true });
    fs.rmSync(path.join(home, 'update-transaction.json'), { force: true });
    return;
  }
  const journal = path.join(home, 'update-transaction.json');
  // Commit the decision before destroying its fallback. A restart with this
  // journal may finish cleanup, but must never replay a restore from the
  // partially removed snapshot. Only call after the selected state is safe.
  if (!tx.cleanup_confirmed) atomic(journal, JSON.stringify({ ...tx, cleanup_confirmed: true }));
  try {
    fs.rmSync(path.dirname(tx.snapshot), { recursive: true, force: true });
  } catch (error) {
    if (!warnOnFallbackRemoval) throw error;
    // The decision is already confirmed; retain its journal so the next
    // managed start can retry removal, not replay recovery.
    return 'Update fallback cleanup did not finish. The selected release can start; a later start will retry cleanup.';
  }
  const dir=fs.openSync(home,'r');
  try {
    fs.fsyncSync(dir); // The fallback must stay gone before the journal can disappear.
    fs.rmSync(journal, { force: true });
    fs.fsyncSync(dir);
  } finally { fs.closeSync(dir); }
}
// A committed update whose retention gate did not complete keeps its fallback outside the
// one writable transaction slot. The next update cannot overwrite it and this is not a restore.
export function archiveCommittedUpdateFallback(home) {
  const journal=readJournal(home);
  if(journal?.tx.phase!=='committed'||journal.tx.cleanup_confirmed)throw restoreRecoveryRequired();
  return archiveQualifiedUpdateFallback(home,journal.tx);
}
function archiveQualifiedUpdateFallback(home,tx,retainExtra,options={}) {
  return retainUpdateFallback(home,{
    ...options,retainExtra,
    name:()=>{
      const suffix=new Date().toISOString().replace(/[-:.]/g,'').slice(0,15);
      for(let n=process.pid;;n++){
        const candidate=`update-backup.kept-${suffix}-${n}`;
        if(!present(path.join(home,candidate)))return candidate;
      }
    },
    verify:retained=>validateSnapshot({...tx,snapshot:path.join(retained,'snapshot')}),
  });
}

function restoreFromJournal(home, tx, { automatic = false } = {}) {
  const cleanup = { warnOnFallbackRemoval: automatic && (tx.cleanup_confirmed === true || tx.phase === 'committed') };
  if (tx.cleanup_confirmed) return discardJournal(home, tx, cleanup) ?? null;
  if(tx.rollback_retention) {
    const notice=finishRollbackConfigRetention(home,tx);
    discardJournal(home,tx);
    console.error(notice);
    return null;
  }
  if(tx.phase==='forward_retaining') {
    const refusal=Object.assign(new Error('Rollback was refused; the selected release was preserved.'),{code:tx.forward_refusal});
    return {forward:finishForwardRetention(home,tx,refusal)};
  }
  if (tx.phase === 'committed') {
    if(tx.owner_go_back)finishGoBack(home,tx);
    if(Object.hasOwn(tx,'backup_migration')) {
      const kept=archiveCommittedUpdateFallback(home);
      return kept?'Retention was not confirmed; transaction fallback kept at '+kept:null;
    }
    return discardJournal(home, tx, cleanup) ?? null;
  }
  if (tx.phase === 'switched') {
    validateSnapshot(tx);
    const refusal = rollbackRefusal(home, tx);
    if (refusal) return { forward: keepForward(home, tx, refusal, 'The service starts on the release selected now.') };
    const notice=restoreFiles(home, tx);
    if(notice)console.error(notice);
    if (tx.owner_go_back) finishGoBack(home, tx);
  }
  discardJournal(home, tx);
}
// Run at service start (managed pre-start): finish filesystem recovery without touching systemd.
export function recoverService({ home, automatic = false }) {
  home = resolveHome(home);
  const journalFile = path.join(home, 'update-transaction.json');
  if(!present(journalFile)&&!present(path.join(home,'update-backup')))return {outcome:'nothing_pending'};
  let release;
  try { release = acquireUpdateLock(home); }
  catch (error) { if (/already running/.test(error.message)) return { outcome: 'update_running' }; throw error; }
  const held = { outcome: 'held', message: 'Automatic update recovery is held; the journal was kept. Inspect service status, then run dalan service recover explicitly once the cause is corrected.' };
  try {
    removeStaleRehearsals(home);
    const hasJournal=!!present(journalFile);
    let candidate;
    if(hasJournal)try { candidate=readJournal(home); } catch { /* preserve normal validation and automatic retry accounting */ }
    if(candidate?.tx.phase==='switched'&&!candidate.tx.rollback_retention&&!candidate.tx.cleanup_confirmed)assertRollbackDataCovered(home,candidate.tx);
    // Writing the attempt marker would recreate the active path after a
    // custody move and obscure the exact retained-name restart proof.
    const archiveOnly=candidate?.tx.rollback_retention||candidate?.tx.phase==='forward_retaining'||candidate?.tx.phase==='committed'&&Object.hasOwn(candidate.tx,'backup_migration');
    // A go-back, and an undo that has begun to replace files, may try again at every start: each always begins from the same saved copy, and a start
    // that cannot finish it serves nothing.
    if(automatic&&hasJournal&&!candidate?.tx.owner_go_back&&candidate?.tx.restore_started!==true&&!candidate?.tx.cleanup_confirmed&&!(archiveOnly&&!present(path.join(home,'update-backup')))&&!beginAutomaticRecovery(home))return held;
    removeStaleSavedReads(home);
    if(!hasJournal) {
      if(activeFallbackHoldsData(home))throw restoreRecoveryRequired();
      return {outcome:'nothing_pending'};
    }
    const journal=readJournal(home);
    if (!journal) return { outcome:'nothing_pending' };
    const warning = restoreFromJournal(home, journal.tx, { automatic });
    if (warning?.forward) return { outcome: 'rolled_forward', code: warning.forward.code, message: warning.forward.message, kept: warning.forward.kept };
    return { outcome: 'recovered', ...(warning ? { cleanup_warning: warning } : {}) };
  } catch (error) {
    if(error.code===UPDATE_CLEANUP_UNCONFIRMED) {
      const cleanup={code:error.code,kept:error.kept,fallback_retained:true,cleanup_warning:error.message};
      return error.journalUnlinked?{outcome:'recovered',...cleanup}:{...held,...cleanup};
    }
    if(automatic&&(error.code==='restore_recovery_required'||error.code===uncoveredDataCode))
      return {...held,code:error.code,message:error.message};
    if (automatic && fs.existsSync(journalFile)) return held;
    if (automatic && !fs.existsSync(journalFile)) return { outcome: 'nothing_pending', cleanup_warning: 'saved-read cleanup did not finish' };
    throw error;
  } finally { release(); }
}

// What the owner can rely on after a rollback, read back from the running old service and the disk rather than assumed.
// databaseRestored is true (restored and observed), false (nothing was restored) or null (a restore began and its end was not observed).
function rollbackReceipt({ home, repo, receipt, live, databaseRestored, drain, restoreNote }) {
  let packageVersion = null, currentLink = null;
  try { packageVersion = JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version; } catch { /* reported as null */ }
  try { currentLink = fs.realpathSync(path.join(home, 'current')); } catch { /* reported as null */ }
  return {
    serving: live ? { version: live.version, schema_version: live.schema_version ?? null, issuer_generation: live.issuer_generation ?? null } : null,
    artifact: { repo, release_integrity: receipt?.release_integrity ?? null },
    executable: { package_version: packageVersion, current_link: currentLink },
    store: { database_restored: databaseRestored === null ? null : !!databaseRestored, ...(databaseRestored === null ? { database_restore_note: restoreNote ?? 'the restore began and did not finish; the state of the database is unknown' } : {}), drain: drain ?? null },
  };
}
async function recover(home, control, probe, healthTimeoutMs, outcome = {}) {
  const journal = readJournal(home);
  if(!journal) {
    if(activeFallbackHoldsData(home))throw restoreRecoveryRequired();
    return;
  }
  const { tx } = journal, oldReceipt = tx.oldReceipt;
  // The owner asked for the older release; an update must not decide otherwise, or finish it by the way.
  if (tx.owner_go_back) fail(`going back to release ${tx.oldVersion} is not finished. Run dalan service go-back --yes --home ${home} first`);
  if (tx.cleanup_confirmed) return restoreFromJournal(home, tx);
  if(tx.rollback_retention) {
    const notice=finishRollbackConfigRetention(home,tx);
    await control(oldReceipt,'daemon-reload');await control(oldReceipt,'restart');
    const live=await probeReady(probe,home,{...oldReceipt,repo:tx.oldRepo},healthTimeoutMs);
    if (tx.oldCatalogs && (live.version !== tx.oldVersion || hasCatalogs(tx.oldCatalogs) && !catalogsEqual({ catalogs: tx.oldCatalogs }, live, Object.keys(tx.oldCatalogs)))) fail('interrupted update recovery restored selection but old service health failed');
    outcome.receipt=rollbackReceipt({home,repo:tx.oldRepo,receipt:oldReceipt,live,databaseRestored:true});
    discardJournal(home,tx);return notice;
  }
  if(tx.phase==='forward_retaining')return restoreFromJournal(home,tx).forward.message;
  if (tx.phase === 'committed') return restoreFromJournal(home, tx);
  if (tx.phase === 'prepared') {
    await control(oldReceipt, 'restart');
    const live = await probeReady(probe, home, { ...oldReceipt, repo: tx.oldRepo }, healthTimeoutMs);
    if (live.version !== tx.oldVersion || hasCatalogs(tx.oldCatalogs) && !catalogsEqual({ catalogs: tx.oldCatalogs }, live, Object.keys(tx.oldCatalogs))) fail('interrupted update recovery could not verify old service');
    outcome.receipt = rollbackReceipt({ home, repo: tx.oldRepo, receipt: oldReceipt, live, databaseRestored: false });
  } else {
    assertRollbackDataCovered(home,tx);
    validateSnapshot(tx);
    let refusal = rollbackRefusal(home, tx), stopped = false;
    if (!refusal) {
      await control(oldReceipt, 'stop'); stopped = true;
      refusal = rollbackRefusal(home, tx);
      if (refusal) { try { await control(oldReceipt, 'restart'); } catch { /* the state sentence says whether it runs */ } }
    }
    if (refusal) {
      const running = tx.candidate ? { ...oldReceipt, repo: tx.candidate, release_integrity: tx.candidate_integrity ?? null }
        : { ...oldReceipt, repo: tx.oldRepo };
      const forward = keepForward(home, tx, refusal, await serviceStateSentence(probe, home, running, { control, restartIfDown: !stopped }));
      outcome.receipt = rollbackReceipt({ home, repo: running.repo, receipt: running, live: null, databaseRestored: false });
      outcome.receipt.refusal = { code: forward.code, message: forward.message, kept: forward.kept };
      return forward.message;
    }
    let configNotice;
    try { configNotice=restoreFiles(home, tx); }
    catch (error) {
      outcome.receipt = rollbackReceipt({ home, repo: tx.oldRepo, receipt: oldReceipt, live: null, databaseRestored: null, restoreNote: `restoring the saved copy failed part way (${String(error.message).slice(0, 200)}); the state of the database is unknown` });
      throw error;
    }
    await control(oldReceipt, 'daemon-reload'); await control(oldReceipt, 'restart');
    const live = await probeReady(probe, home, { ...oldReceipt, repo: tx.oldRepo }, healthTimeoutMs);
    if (tx.oldCatalogs && (live.version !== tx.oldVersion || hasCatalogs(tx.oldCatalogs) && !catalogsEqual({ catalogs: tx.oldCatalogs }, live, Object.keys(tx.oldCatalogs)))) fail('interrupted update recovery restored selection but old service health failed');
    outcome.receipt = rollbackReceipt({ home, repo: tx.oldRepo, receipt: oldReceipt, live, databaseRestored: true });
    if(configNotice){discardJournal(home,tx);return configNotice;}
  }
  discardJournal(home, tx);
}
function actualWorkers(home) {
  const file = path.join(defaultPath(home, '.config/dot-bridge'), 'workers.json');
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { fail(`cannot read configured workers: ${file}`); }
  const workers = Object.keys(value?.workers ?? {}).sort();
  if (!workers.length) fail('configured worker set is empty');
  return workers;
}
// update-result.json is an optional record. If it cannot be written the outcome stands; the failure is reported as a warning.
// The update lock orders the writers, never the clock: start times can be equal or go backwards. An update and a go-back
// hold the lock from before their work until after this write, so the last one to write is the last one that ran, and it
// always replaces the record. A check waits for the registry without the lock, so it passes the record it saw when it
// started, and is refused if another run has written one since. Callers must hold the lock, so read and write cannot
// interleave with another writer. started_at_ms stays in the record because installed releases order their writes by it.
function readRecord(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}
function recordResult(file, result, startedAtMs, seenAtStart) {
  try {
    if (seenAtStart !== undefined && readRecord(file) !== seenAtStart) return false;
    atomic(file, JSON.stringify({ ...result, started_at_ms: startedAtMs, timestamp: new Date().toISOString() }));
    return true;
  }
  catch {
    const warning = 'could not write the optional update-result.json record';
    console.error(`dalan: ${warning}`);
    (result.warnings ??= []).push(warning);
    return false;
  }
}
// A pre-update probe of the running service waits this long. A loaded bridge took 80 to 89 s to answer /service-check
// while every /status call ran full-history counts; the old 30 s refused the update meant to fix it. v3 names no figure.
export const LIVE_PROBE_TIMEOUT_MS = 180_000;
// Preparation and the switch each have 15 minutes. Both must leave time for recovery.
// Each systemctl call waits up to 30 s (src/service-update-runtime.mjs controlService).
const CONTROL_STEP_MS = 30_000;
// Going back from a stopped but unswitched service: stop, reload and restart at their caps, the 30 s health window, and a minute for
// the record writes. This gap stays between the deadline and the unit's limit.
export const GO_BACK_RESERVE_MS = 3 * CONTROL_STEP_MS + HEALTH_TIMEOUT_MS + 60_000;
export const UPDATE_DEADLINE_MS = 900_000;
// After the switch: reload and restart, the health window, then a rollback (stop, reload, restart, health window) and the restore,
// which copies what the snapshot copied, so it is given the time the snapshot took.
const switchReserve = (healthWindowMs, healthTimeoutMs, restoreMs = 0) => 5 * CONTROL_STEP_MS + healthWindowMs + healthTimeoutMs + restoreMs;
function drainCapMs() {
  const budget = Number(process.env.DALAN_UPGRADE_DRAIN_TIMEOUT_MS ?? 300_000);
  return (Number.isSafeInteger(budget) && budget >= 1000 ? budget : 300_000) + 20_000; // sealServiceRestart kills the drain 20 s after its budget
}
function outOfTime(leftMs, neededMs, after, shared = false) {
  const reason = neededMs === 0 ? 'Update preparation ran out of time.' :
    `There is not enough time for the switch and a possible rollback (${Math.max(0, Math.round(leftMs / 1000))} s left, ${Math.round(neededMs / 1000)} s needed).`;
  const detail = `${reason} ${after} Retry when the computer is less busy.` + (shared ? ' To renew an older timer, run dalan service auto-update on.' : '');
  return Object.assign(new Error(detail), { updateOutcome: 'update_deadline_reached', cutoverOutcome: 'update_deadline_reached', detail });
}
// Typed outcomes of an update that stopped before switching. They do not mark the release as failed.
const NOT_STARTED = new Set(['live_service_unresponsive', 'update_deadline_reached', 'migration_health_window_exceeded', 'invalid_settlement_capacity', 'upgrade_inputs_unverified', 'update_incompatible', 'config_migration_refused', 'not_enough_disk_space']);
async function probeLive(probe, home, receipt) {
  try { return await probe(home, receipt, { timeout: LIVE_PROBE_TIMEOUT_MS }); }
  catch (error) {
    if (error?.code !== 'ETIMEDOUT') throw error;
    const detail = `the running service did not answer its update check within ${LIVE_PROBE_TIMEOUT_MS / 1000} s, so it is too busy to update safely. The service was not stopped or changed. Run the update again when it is less busy; dalan doctor shows whether it answers.`;
    throw Object.assign(new Error(detail), { updateOutcome: 'live_service_unresponsive', detail });
  }
}
// A refused rollback that closed the update as a forward repair, by the reason it was refused: newer data, or a live database that could not be read.
const KEPT_FORWARD = new Set(['rollback_past_new_commit', 'rollback_unverified', 'rollback_witness_is_replaced_root']);
const UPDATE_FAILURES = new Set(['rolled_back', 'rollback_failed', 'rollback_past_new_commit', 'rollback_unverified', 'rollback_witness_is_replaced_root', 'commit_uncertain', 'candidate_migration_failed', 'candidate_schema_mismatch', 'candidate_issuer_mismatch', 'candidate_workspace_mismatch']);
// After the switch, the running service must carry the identity the update promised. A promise that exists is checked
// against what the service reported: a field it left out, or sent as the wrong type, is a mismatch, never a skip.
// A leg is skipped only when there is no promise (no rehearsal schema, no reported or configured issuer).
export function cutoverMismatch(live, { schemaTo, issuer, workspace }) {
  if (Number.isInteger(schemaTo) && live.schema_version !== schemaTo) return ['candidate_schema_mismatch', Number.isInteger(live.schema_version) ? `schema ${live.schema_version}, expected ${schemaTo}` : `did not report its schema version, expected ${schemaTo}`];
  if (typeof issuer === 'string' && live.issuer_generation !== issuer) return ['candidate_issuer_mismatch', typeof live.issuer_generation === 'string' ? 'the issuer key generation changed' : 'did not report its issuer key generation'];
  if (live.enable_workspace !== !!workspace) return ['candidate_workspace_mismatch', typeof live.enable_workspace === 'boolean' ? `workspace gate ${live.enable_workspace}, expected ${!!workspace}` : `did not report its workspace gate, expected ${!!workspace}`];
  return null;
}
function incompatible(reason,detail) {
  return Object.assign(new Error(`update_incompatible: ${detail} No service cutover was started.`),
    {code:'update_incompatible',updateOutcome:'update_incompatible',reason,detail});
}

function requirePrecutoverCompatibility({base,liveAgain,tested,receipt,rehearsal,storedIssuer,storedIssuerPresent}) {
  const workspace=!!receipt.enable_workspace,t3=!!receipt.enable_t3;
  for(const proof of [base,liveAgain,tested]) {
    if((proof.update_protocol===1||proof.enable_workspace!==undefined)&&proof.enable_workspace!==workspace)
      throw incompatible('config','A release did not report the configured workspace setting.');
    if((proof.enable_t3!==undefined||proof===tested&&proof.update_protocol===1)&&proof.enable_t3!==t3)
      throw incompatible('config','A release did not report the configured T3 setting.');
  }
  // The candidate self-check is deliberately in a scratch home with a synthetic issuer.
  // Only the two old-service readings and its configured signing generation are comparable.
  const oldIssuer=base.issuer_generation,newReading=liveAgain.issuer_generation;
  const validIssuer=value=>value===null||typeof value==='string'&&value.length>0;
  const legacyOmission=base.update_protocol===undefined&&liveAgain.update_protocol===undefined&&
    oldIssuer===undefined&&newReading===undefined;
  // A legacy endpoint cannot name its issuer. Bind the new service to the
  // persisted generation from the same config fenced before and after stopping.
  if((base.update_protocol===1&&(!validIssuer(oldIssuer)||!validIssuer(newReading)))||
    (tested.update_protocol===1&&(typeof tested.issuer_generation!=='string'||!tested.issuer_generation))||
    oldIssuer!==newReading||
    (legacyOmission ? storedIssuerPresent&&(!validIssuer(storedIssuer)||storedIssuer===null) :
      storedIssuer!==null&&storedIssuer!==oldIssuer))
    throw incompatible('issuer','The running authorization issuer does not match its earlier or configured identity.');
  const validSchema=value=>Number.isSafeInteger(value)&&value>0;
  const from=base.schema_version,again=liveAgain.schema_version,to=tested.schema_version;
  if((base.update_protocol===1&&!validSchema(from))||(tested.update_protocol===1&&!validSchema(to))||from!==again||
    (rehearsal&&(rehearsal.ok!==true||!validSchema(rehearsal.schema_to)||!Number.isSafeInteger(rehearsal.schema_from)||
      rehearsal.schema_from<0||rehearsal.schema_from>rehearsal.schema_to||
      (from!==undefined&&rehearsal.schema_from!==from)||(to!==undefined&&rehearsal.schema_to!==to)))||
    (!rehearsal&&validSchema(from)&&validSchema(to)&&from!==to))
    throw incompatible('store','The running, candidate or migrated Store format does not agree with the migration rehearsal.');
  return legacyOmission ? storedIssuer : newReading;
}
const formatChangeNote = (next, old) => `Release ${next} changes the format of your data. Release ${old} cannot read the new format, so going back later means putting back a full copy saved before the update and losing the work done since.`;
function failedUpdate(error, phase) {
  if(error.code==='restore_recovery_required'||error.code===UPDATE_CLEANUP_UNCONFIRMED)
    return {outcome:error.code,code:error.code,phase,message:error.message,
      ...(error.kept?{kept:error.kept,fallback_retained:true}:{}),
      ...(error.rollback_receipt?{rollback_receipt:error.rollback_receipt}:{})};
  const outcome = error.code===uncoveredDataCode?uncoveredDataCode:
    UPDATE_FAILURES.has(error.updateOutcome) || NOT_STARTED.has(error.updateOutcome) ? error.updateOutcome : 'failed';
  return { outcome, phase, error: `service update failed during ${phase.replaceAll('_', ' ')}`, ...((outcome === 'candidate_migration_failed' || KEPT_FORWARD.has(outcome) || outcome===uncoveredDataCode || NOT_STARTED.has(outcome)) && (error.detail||outcome===uncoveredDataCode) ? { message: error.detail??error.message } : {}), ...(KEPT_FORWARD.has(outcome) && error.kept ? { kept: error.kept } : {}), ...(outcome==='update_incompatible'?{compatibility_reason:error.reason}:{}), ...(error.drain ? { drain: error.drain } : {}), ...(error.carried_uncertain ? { carried_uncertain: error.carried_uncertain } : {}), ...(error.rollback_receipt ? { rollback_receipt: error.rollback_receipt } : {}) };
}

export async function updateService({ home, check = false, yes = false, retry = false, rehearsalTimeoutSeconds }, seams = {}) {
  const wall = seams.now ?? Date.now, startedAtMs = wall();
  // On Linux hrtime shares CLOCK_MONOTONIC with the manager's activation timestamp.
  const now = seams.now ?? (() => Number(process.hrtime.bigint() / 1_000_000n));
  const started = now(), prepareBy = started + UPDATE_DEADLINE_MS;
  const checkPreparation = () => {
    if (now() >= prepareBy) throw outOfTime(0, 0, 'Nothing was changed, and the service kept running.');
  };
  rehearsalTimeoutMs(0, rehearsalTimeoutSeconds);
  if (check && rehearsalTimeoutSeconds !== undefined) fail('--check cannot be used with --rehearsal-timeout-seconds');
  if (check && retry) fail('--retry cannot be used with --check');
  home = resolveHome(home);
  const latest = seams.latestRelease ?? defaultLatest, install = seams.installRelease ?? defaultInstall;
  const probe = seams.probeService ?? defaultProbe, candidateProbe = seams.probeCandidate ?? defaultCandidate;
  const control = seams.controlService ?? defaultControl, pruneVersions = seams.pruneVersions ?? prune;
  const sealRestart = seams.sealServiceRestart ?? sealServiceRestart, rehearseMigration = seams.rehearseMigration ?? defaultRehearse, readCarried = seams.carriedUncertain ?? defaultCarried;
  const healthTimeoutMs = seams.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
  // Without the real service control there is no process to ask about.
  const pid = seams.servicePid ?? (seams.controlService ? async () => null : defaultPid);
  if (!Number.isFinite(healthTimeoutMs) || healthTimeoutMs <= 0) fail('healthTimeoutMs must be a positive finite duration');
  if (check) {
    const checkFile = path.join(home, 'update-result.json'), seenAtStart = readRecord(checkFile);
    let checked, phase = 'read_install';
    try {
      const receipt = adoptInstall(readReceipt(home).value, home), active = fs.existsSync(path.join(home, 'current')) ? fs.realpathSync(path.join(home, 'current')) : receipt.repo;
      if (!active) fail('current service repository is missing');
      const current = JSON.parse(fs.readFileSync(path.join(active, 'package.json'), 'utf8')).version;
      phase = 'check_release';
      const r = await latest(receipt); const forward = releaseVersion(r, current);
      checked = { outcome: forward ? 'update_available' : 'up_to_date', current_version: current, latest_version: r.version };
      // The dry run of the config migrations this update would run: what each would change, read from the files now.
      if (forward) {
        try { checked.config_migrations = planConfigMigrations({ home, fromVersion: current, toVersion: r.version }); }
        catch (error) { if (error.code !== 'config_migration_refused') throw error; checked.config_migrations = { refused: error.message }; }
      }
      return checked;
    } catch (error) {
      checked = failedUpdate(error, phase);
      throw error;
    } finally {
      if (checked) {
        // The check holds no lock while it waits on the registry, so an update may finish first. Take the
        // update lock for this write, so the read of the record and the write cannot interleave with the update's write.
        // When an update is already running, its own result supersedes this check, so the write is skipped.
        let releaseCheckLock = null;
        try { releaseCheckLock = acquireUpdateLock(home); } catch (error) {
          if (!/already running/.test(error.message) && !/active in another/.test(error.message) && error.code !== 'session_busy') {
            console.error('dalan: could not write the optional update-result.json record');
            (checked.warnings ??= []).push('could not write the optional update-result.json record');
          }
        }
        try { if (releaseCheckLock) recordResult(checkFile, checked, startedAtMs, seenAtStart); }
        finally { releaseCheckLock?.(); }
      }
    }
  }
  // Without an installed service there is nothing to update, and a file left here would make a later install refuse this home.
  if (![path.join(defaultPath(home, '.config/dot-bridge'), 'service-install.json'), path.join(home, 'update-transaction.json'), path.join(home, 'update-backup')].some(file => present(file))) readReceipt(home);
  privateDir(home);
  const releaseLock = acquireUpdateLock(home);
  const resultFile = path.join(home, 'update-result.json');
  let result, attempted, recoveryWarning, earlyCopy, phase = 'recover';
  const crashRecovery = {};
  try {
    removeStaleRehearsals(home);
    removeStaleSavedReads(home);
    recoveryWarning = await recover(home, control, probe, healthTimeoutMs, crashRecovery);
    // An update that was killed while it copied leaves a whole copy behind, whose space this one may need.
    fs.rmSync(pendingSnapshot(path.join(home, 'update-backup')), { recursive: true, force: true });
    phase = 'read_install';
    const { value: storedReceipt, file: receiptFile } = readReceipt(home);
    const receipt = adoptInstall(storedReceipt, home);
    // A home that now looks synced or network-mounted fails closed, whether or not the install recorded a declaration.
    const storage = observeServiceHome(home, { observe: seams.observeHomeStorage, statfs: seams.statfs, exists: seams.exists });
    const storageRefusal = homeStorageRefusal(storage);
    if (storageRefusal) fail(storageRefusal);
    // A generated file the owner edited by hand is never overwritten. A legacy receipt (no manifest) is never refused here.
    const edited = handEdited(verifyManagedEntries(receipt));
    if (edited.length) {
      result = { outcome: 'managed_entry_drift', phase, message: driftRefusal(edited[0]).replace('then run install again', 'then run update again') };
      return result;
    }
    let current = path.join(home, 'current');
    const hadSelection = fs.existsSync(current);
    const oldRepo = hadSelection ? fs.realpathSync(current) : receipt.repo;
    if (!oldRepo || !fs.existsSync(oldRepo)) fail('current service repository is missing');
    const oldVersion = JSON.parse(fs.readFileSync(path.join(oldRepo, 'package.json'), 'utf8')).version;
    const workers = actualWorkers(home);
    phase = 'check_release';
    const r = await latest(receipt), forward = releaseVersion(r, oldVersion);
    if (!forward) { result = { outcome: 'up_to_date', current_version: oldVersion, latest_version: r.version }; return result; }
    const failed = readFailed(home, { repo: oldRepo, version: oldVersion, receipt });
    if (!retry && failed && failed.version === r.version && failed.integrity === r.dist.integrity) {
      const reason = failed.outcome === 'commit_uncertain' ? 'has an uncertain earlier commit' : 'was rolled back earlier';
      result = { outcome: 'skipped_failed_release', current_version: oldVersion, latest_version: r.version, failed_version: failed.version, message: `Release ${r.version} ${reason}; not retrying automatically. Run dalan service update --retry to try it again.` };
      return result;
    }
    phase = 'preflight_limits';
    checkManagedLimitsBeforeSwitch(home);
    phase = 'check_disk_space';
    let backups = leavesBackupsInPlace(oldRepo) ? finishedBackups(home) : null;
    requireUpdateDiskSpace(home, seams.freeBytes, backups);
    attempted = r;
    phase = 'install';
    const installed = await install(home, r);
    const candidate = path.resolve(installed), versions = path.resolve(home, 'versions');
    if (candidate !== path.join(versions, r.version, 'node_modules', ...PACKAGE.split('/')) || !candidate.startsWith(`${versions}${path.sep}`) || fs.realpathSync(candidate) !== candidate) fail('candidate repository does not match exact package version path');
    const packageInfo = JSON.parse(fs.readFileSync(path.join(candidate, 'package.json'), 'utf8'));
    if (packageInfo.name !== PACKAGE || packageInfo.version !== r.version) fail('installed candidate package identity does not match registry release');
    phase = 'verify_candidate';
    const base = await probeLive(probe, home, receipt), legacy = base.legacy === true;
    const configBeforeCandidate = configurationDigest(home, receipt);
    checkManagedLimitsBeforeSwitch(home);
    const tested = await candidateProbe(home, receipt, candidate);
    if (configurationDigest(home, receipt) !== configBeforeCandidate) throw incompatible('config','Service configuration changed during candidate self-check.');
    if (base.version !== oldVersion || tested.version !== r.version) fail('service probe returned an unexpected package version');
    if (!completeCatalogs(legacy ? tested : base, tested, workers)) fail('candidate self-check failed or worker catalogs are incomplete');
    const changedCatalog = !legacy && !catalogsEqual(base, tested, workers);
    if (changedCatalog && !yes) {
      result = { outcome: 'connector_refresh_required', current_version: oldVersion, candidate_version: r.version, connector_refresh_required: true, message: `Worker tool catalogs changed.${tested.schema_version > base.schema_version ? ' ' + formatChangeNote(r.version, oldVersion) : ''} Run dalan service update --yes with the same --home to switch, then refresh hosted connectors.` };
      pruneVersions(home, oldVersion, r.version, receipt.repo);
      return result;
    }
    // A trial belongs to this installed selection and this staged release for this run only.
    const marker = path.join(versions, r.version, '.dalan-release.json');
    const integrity = () => present(marker) ? JSON.parse(fs.readFileSync(marker, 'utf8')).integrity : null;
    const installedIntegrity = integrity();
    if (installedIntegrity !== null && installedIntegrity !== r.dist.integrity) fail('installed candidate integrity does not match registry release');
    const recoveryDb=defaultPath(home,'.local/share/dot-bridge/bridge.db');
    const original = trialDatabase(recoveryDb);
    const checkTrial = (stopped = false) => {
      const changed = (reason, message) => {
        const detail = message + (stopped ? ' Nothing was switched.' : ' The service kept running.') + ' Run the update again.';
        throw Object.assign(incompatible(reason, detail), { cutoverOutcome: 'update_incompatible' });
      };
      let db, config, selected;
      try {
        const staged = JSON.parse(fs.readFileSync(path.join(candidate, 'package.json'), 'utf8'));
        selected = (hadSelection ? fs.realpathSync(current) === oldRepo : !present(current)) &&
          JSON.parse(fs.readFileSync(path.join(oldRepo,'package.json'),'utf8')).version === oldVersion &&
          integrity() === installedIntegrity && fs.realpathSync(candidate) === candidate && staged.name === PACKAGE && staged.version === r.version;
        config = canonical(readReceipt(home).value) === canonical(storedReceipt) && configurationDigest(home, receipt) === configBeforeCandidate;
        db = trialDatabase(recoveryDb);
      } catch { changed('config','The settings, package or database could no longer be verified.'); }
      if (!selected) changed('config','The selected package or the new release changed during preparation.');
      if (!config) changed('config', stopped ? 'Service configuration changed while stopping.' : 'Service configuration changed during preparation.');
      if (recoveryDb !== defaultPath(home,'.local/share/dot-bridge/bridge.db') || db.identity !== original.identity) changed('store','The database, its layout or its storage key changed during preparation.');
      if (db.bytes > 2 * original.bytes) changed('store','The database grew to more than twice its trial size.');
      return db.bytes > original.bytes ? db.bytes / original.bytes : 1;
    };
    checkPreparation();
    phase = 'rehearse_migration';
    let rehearsal;
    try { rehearsal = await rehearseMigration({ home, candidate, node: receipt.node, minimumSeconds: rehearsalTimeoutSeconds, databaseBytes: original.bytes, remainingMs: () => prepareBy - now() }) ?? undefined; }
    catch (error) {
      if (error.updateOutcome === 'update_deadline_reached') throw error;
      throw Object.assign(new Error(error.message), { updateOutcome: 'candidate_migration_failed', detail: String(error.message).slice(0, 700) });
    }
    checkPreparation();
    const formatChange = rehearsal?.ok === true && rehearsal.schema_to > rehearsal.schema_from;
    if (formatChange && !yes) {
      result = { outcome: 'data_format_change_requires_yes', current_version: oldVersion, candidate_version: r.version, message: `${formatChangeNote(r.version, oldVersion)} The change worked on a private copy of your data. Nothing was switched. To update, run dalan service update --yes with the same --home.` };
      pruneVersions(home, oldVersion, r.version, receipt.repo);
      return result;
    }
    // Every config migration is planned before anything stops: a file it refuses ends the update with nothing changed.
    phase = 'config_migrations';
    let configPlan;
    try { configPlan = planConfigMigrations({ home, fromVersion: oldVersion, toVersion: r.version }); }
    catch (error) { if (error.code === 'config_migration_refused') { error.updateOutcome = 'config_migration_refused'; error.detail = error.message; } throw error; }
    // Generate from the authenticated candidate before the service stops; enrollment pointers still have not moved.
    phase = 'requester_plugins';
    const requesterRefreshWarnings = [];
    let requesterPlugins = [];
    try { requesterPlugins = await prepareRequesterPlugins({ home, candidate, version: r.version }); }
    catch (error) { requesterRefreshWarnings.push(`The plugin for Claude Code and Codex was not updated: ${error.message}. Dalan itself was updated. Run dalan service plugins on.`); }
    const verifyUpgradeCustody=()=>{
      try { return requireUpgradeCustody(recoveryDb,rehearsal); }
      catch(error) { throw Object.assign(error,{updateOutcome:error.code,detail:error.message}); }
    };
    const recoverySchema=verifyUpgradeCustody();
    checkPreparation();
    backups = backups && leavesBackupsInPlace(candidate) ? finishedBackups(home, backups) : null;
    requireUpdateDiskSpace(home, seams.freeBytes, backups);
    const unitFile = receipt.unit && receipt.platform !== 'darwin' ? unitPath(receipt, home) : null;
    const txDir = path.join(home, 'update-backup'); privateDir(txDir);
    earlyCopy = pendingSnapshot(txDir);
    const aheadStarted = now();
    const ahead = snapshotAhead(home, txDir, backups), aheadMs = now() - aheadStarted;
    checkPreparation();
    phase = 'verify_compatibility';
    requireUpdateDiskSpace(home, seams.freeBytes, backups, ahead.bytes);
    const liveAgain = await probeLive(probe, home, receipt);
    if (liveAgain.version !== oldVersion || !legacy && !catalogsEqual(base, liveAgain, workers))
      throw incompatible('config','The running release or worker catalog changed. The service kept running. Check the connectors and retry.');
    const healthFor = stopped => {
      const growth = checkTrial(stopped);
      const migration_ms = Math.ceil((rehearsal?.migration_ms ?? 0) * growth);
      const window = switchHealthWindow(healthTimeoutMs, { migration_ms });
      if (migration_ms > Math.floor((window - healthTimeoutMs) / MIGRATION_HEALTH_FACTOR)) {
        const state = stopped ? 'Nothing was switched.' : 'The running service was not stopped or switched.';
        const detail = `The successful migration rehearsal took ${rehearsal.migration_ms} ms. At the current database size, startup does not fit the ${MAX_SWITCH_HEALTH_WINDOW_MS} ms health limit. ${state} Retry when the computer is less busy.`;
        throw Object.assign(new Error(detail), { updateOutcome: 'migration_health_window_exceeded', cutoverOutcome: 'migration_health_window_exceeded', detail });
      }
      return window;
    };
    let healthWindow = healthFor(false);
    const configRoot=defaultPath(home,'.config/dot-bridge');
    const storedIssuerPresent=fs.existsSync(path.join(configRoot,'as-jwks.json'));
    const storedIssuer=issuerGeneration(configRoot);
    const expectedIssuer=requirePrecutoverCompatibility({base,liveAgain,tested,receipt,rehearsal,
      storedIssuer,storedIssuerPresent});
    const limit = updateUnitLimit(receipt.unit, started, seams.updateManager ?? (seams.controlService ? { platform: 'test' } : {}));
    const shared = limit === null || limit.shared;
    const switchStart = now();
    checkPreparation();
    const deadline = Math.min(shared ? prepareBy : switchStart + UPDATE_DEADLINE_MS, (limit?.end ?? Infinity) - GO_BACK_RESERVE_MS);
    phase = 'switch';
    const checkSwitch = () => {
      const beforeDrain = (liveAgain.restart_drain === true ? drainCapMs() : 0) + CONTROL_STEP_MS + switchReserve(healthWindow, healthTimeoutMs, aheadMs);
      const left = deadline - now();
      if (left < beforeDrain) throw outOfTime(left, beforeDrain, 'Nothing was changed, and the service kept running.', shared);
    };
    checkSwitch();
    const plan={update_id:randomUUID().replaceAll('-',''),schema_from:rehearsal?.schema_from,schema_to:rehearsal?.schema_to};
    const backupMigration=rehearsal?.ok===true&&validBackupMigration(plan)&&
      (!Number.isSafeInteger(liveAgain.schema_version)||liveAgain.schema_version===plan.schema_from)?plan:null;

    const tx = { home, oldRepo, candidate, snapshot: path.join(txDir, 'snapshot'), unitFile, oldUnit: unitFile && fs.existsSync(unitFile) ? fs.readFileSync(unitFile, 'utf8') : null, oldCatalogs: base.catalogs ?? {}, oldVersion, oldReceipt: { ...receipt }, phase: 'prepared', fence_release: oldVersion, candidate_integrity: r.dist.integrity, candidate_version: r.version, backup_migration:backupMigration, ...(requesterPlugins.length ? { requester_plugins: requesterPlugins } : {}), ...(rehearsal?.migrated ? { migration_proof: rehearsal.migrated } : {}) };
    if (unitFile && tx.oldUnit == null) fail(`service unit is missing: ${unitFile}`);
    atomic(path.join(home, 'update-transaction.json'), JSON.stringify(tx));
    let stopRequested=false, drain, carried, snapshotMs=0;
    const backupDb=defaultPath(home,'.local/share/dot-bridge','bridge.db');
    try {
      healthWindow = healthFor(false);
      checkSwitch();
      // Older bridges still use the complete process stop as their snapshot barrier.
      if(liveAgain.restart_drain===true) {
        phase='drain';
        drain = await sealRestart(home) ?? undefined;
        phase='switch';
      }
      stopRequested=true;
      await control(receipt, 'stop');
      healthWindow = healthFor(true);
      // Counted after the old service stopped: nothing can turn a delivery uncertain any more, so the count is final.
      try { carried = readCarried(home) ?? undefined; } catch { /* the count is advisory */ }
      const snapshotStarted = now();
      if(verifyUpgradeCustody()!==recoverySchema)fail('Store schema changed during update; nothing was switched');
      if (backups) { // only a file that is new or changed since the last look is read again
        const planned = bytesOf(backups);
        backups = finishedBackups(home, backups);
        // One that cannot be told as finished any more goes into the copy, so it needs space that nobody asked for yet.
        if (bytesOf(backups) < planned) requireUpdateDiskSpace(home, seams.freeBytes, backups, ahead.bytes);
      }
      snapshot(home, txDir, backups, ahead);
      if (formatChange) requireExactSavedCopy(home, tx);
      healthWindow = healthFor(true);
      // The copy has no bound. Switch only if the switch, its health window and a rollback that copies everything back still fit.
      snapshotMs = aheadMs + now() - snapshotStarted;
      const afterSnapshot = switchReserve(healthWindow, healthTimeoutMs, snapshotMs);
      if (deadline - now() < afterSnapshot) throw outOfTime(deadline - now(), afterSnapshot, `Release ${oldVersion} is started again; nothing was switched.`);
      tx.phase = 'switched'; tx.fence_release = r.version;
      if(configPlan.length) tx.config_migration_target = r.version;
      atomic(path.join(home, 'update-transaction.json'), JSON.stringify(tx));
      // The old service has stopped and the saved copy holds the files as they were, so a rollback puts them back too.
      let configMigrations = [];
      if (configPlan.length) { phase = 'config_migrations'; configMigrations = applyConfigMigrations({ home, fromVersion: oldVersion, toVersion: r.version, now: wall(), updateLockHeld:true, expectedHome:tx.snapshot }); phase = 'switch'; }
      const catalogText=JSON.stringify({ version:r.version,catalogs:tested.catalogs });
      recordConfigPostimage(home,tx,path.join('dot-bridge','service-catalog.json'),catalogText);
      atomic(defaultPath(home, '.config/dot-bridge', 'service-catalog.json'),catalogText);
      select(home, candidate);
      // The journal covers both selections before the candidate restarts.
      try {
        for (const {reason} of switchRequesterPlugins(home, tx.requester_plugins))
          requesterRefreshWarnings.push(`Plugin update held for ${reason}. Run dalan status.`);
      } catch (error) { requesterRefreshWarnings.push(`The plugin for Claude Code and Codex kept its previous version: ${error.message}. Run dalan status.`); }
      if (unitFile) rewriteUnit(unitFile, current, home);
      await control(receipt, 'daemon-reload'); await control(receipt, 'restart');
      phase = 'health_check';
      // Extra time never touches what a rollback needs: stop, reload, restart, its health window and the copy back.
      const spare = deadline - now() - healthWindow - 3 * CONTROL_STEP_MS - healthTimeoutMs - snapshotMs;
      const live = await probeStarting(probe, home, { ...receipt, repo: candidate }, healthWindow,
        { extraMs: Math.min((seams.slowStartMs ?? SLOW_START_MS) - healthWindow, spare), pid, lookMs: seams.slowStartLookMs });
      if (live.version !== r.version || !completeCatalogs(tested, live, workers) || !catalogsEqual(tested, live, workers)) fail('updated service health or worker catalogs failed');
      const mismatch = cutoverMismatch(live, { schemaTo: rehearsal?.schema_to, issuer: expectedIssuer, workspace: receipt.enable_workspace });
      if (mismatch) { const e = new Error(`updated service ${mismatch[1]}`); e.cutoverOutcome = mismatch[0]; throw e; }
      phase = 'commit';
      receipt.repo = candidate; receipt.version = r.version; receipt.release_integrity = r.dist.integrity;
      recordManifest(receipt, unitFile, home);
      receipt.storage_observation = storageObservationRecord(storage); // storage_class is the owner's declaration; only install writes it
      const receiptText=JSON.stringify(receipt);
      recordConfigPostimage(home,tx,path.join('dot-bridge','service-install.json'),receiptText);
      atomic(receiptFile,receiptText);
      fs.rmSync(defaultPath(home, '.config/dot-bridge', 'service-catalog.json'), { force: true });
      const committedTx = { ...tx, phase: 'committed' };
      try { atomic(path.join(home, 'update-transaction.json'), JSON.stringify(committedTx)); }
      catch (error) {
        let journal;
        try { journal = JSON.parse(fs.readFileSync(path.join(home, 'update-transaction.json'), 'utf8')); }
        catch { error.preserveCandidate = true; throw error; }
        if (journal.phase === 'committed' && sameHome(journal.home, home)) {
          tx.phase = 'committed';
          const cleanupWarnings = ['committed journal is visible but its durability check failed and recovery data was preserved', ...requesterRefreshWarnings];
          clearFailedReleaseMarker(home, cleanupWarnings);
          result = { outcome: 'commit_uncertain', phase, previous_version: oldVersion, version: r.version, cleanup_warning: cleanupWarnings.join('; ') };
          return result;
        }
        if (journal.phase !== 'switched') { error.preserveCandidate = true; throw error; }
        throw error;
      }
      tx.phase = 'committed';
      const { migrated: _migrated, ...publicRehearsal } = rehearsal ?? {};
      result = { outcome: 'updated', previous_version: oldVersion, version: r.version, ...(rehearsal ? { migration_rehearsal: publicRehearsal } : {}), ...(configMigrations.length ? { config_migrations: configMigrations } : {}), ...(drain ? { drain } : {}), ...(carried ? { carried_uncertain: carried } : {}), ...(legacy ? { adopted_legacy_server: true } : {}) };
      const cleanupWarnings = [...requesterRefreshWarnings];
      clearFailedReleaseMarker(home, cleanupWarnings);
      try {
        if(fs.existsSync(backupDb)||backupMigration!==null) {
          const backupRetention=retainVerifiedUpdateBackup(backupDb,{
            commit:{phase:tx.phase,healthVerified:true,restartVerified:true},migration:backupMigration,
            witnessRoot:witnessRootFor(home,{adopt:true}),configRoot:defaultPath(home,'.config/dot-bridge')});
          if(!backupRetention)throw Object.assign(new Error('the updated Store could not be verified for retention'),{code:'update_post_backup_unverified'});
          result.backup_retention=backupRetention;
          cleanupWarnings.push(...(backupRetention.warnings??[]));
        }
        if (formatChange) {
          // The old release cannot read the new format: this copy is the only way back, so the owner decides when it goes.
          const kept = archiveCommittedUpdateFallback(home);
          result.kept = kept;
          result.message = keptRemedy(home, kept);
        } else {
          discardJournal(home, committedTx);
        }
      } catch(error) {
        result.backup_retention_code=error.code??'update_backup_retention_unavailable';
        cleanupWarnings.push('Post-update backup cleanup was not confirmed: '+error.message+'.');
        try {
          const pendingCleanup=readJournal(home)?.tx;
          if(pendingCleanup&&!pendingCleanup.cleanup_confirmed) {
            const kept=archiveCommittedUpdateFallback(home);
            if(kept){result.kept=kept;if(formatChange)result.message=keptRemedy(home,kept);cleanupWarnings.push('The transaction fallback is kept in '+kept+'.');}
          }
        } catch(archiveError) {
          result.cleanup_code=archiveError.code===UPDATE_CLEANUP_UNCONFIRMED?UPDATE_CLEANUP_UNCONFIRMED:'restore_recovery_required';
          if(archiveError.code===UPDATE_CLEANUP_UNCONFIRMED) {
            result.kept=archiveError.kept;result.fallback_retained=true;
            cleanupWarnings.push(archiveError.message);
          } else cleanupWarnings.push('The committed journal cleanup was not confirmed; keep the transaction fallback and any remaining journal unchanged for recovery.');
        }
      }
      try { pruneVersions(home, r.version, oldVersion, receipt.repo); } catch { cleanupWarnings.push('version pruning failed'); }
      try {
        const retained = keptUpdates(home).flatMap(dir => keptJournal(dir)?.requester_plugins ?? []);
        pruneRequesterPlugins(home, r.version, oldVersion, [...requesterPlugins, ...retained]);
      } catch { cleanupWarnings.push('requester integrations pruning failed'); }
      if (cleanupWarnings.length) result.cleanup_warning = cleanupWarnings.join('; ');
    } catch (error) {
      if (drain) error.drain = drain;
      if (carried) error.carried_uncertain = carried;
      if(!stopRequested) {
        discardJournal(home,tx);
        throw error;
      }
      if (error.preserveCandidate) {
        const uncertain = new Error(`update commit state is uncertain; candidate and recovery data were preserved: ${error.message}`);
        uncertain.updateOutcome = 'commit_uncertain';
        throw uncertain;
      }
      let rollbackError, databaseRestored = false, readback, restoreNote, configNotice;
      try {
        if (tx.phase === 'switched') {
          assertRollbackDataCovered(home,tx);
          validateSnapshot(tx);
          const refusal = rollbackRefusal(home, tx);
          if (refusal) throw keepForward(home, tx, refusal, await serviceStateSentence(probe, home, { ...receipt, repo: candidate }, { control, restartIfDown: true }));
        }
        await control(receipt, 'stop');
        if (tx.phase === 'switched') {
          // The service has stopped and drained: this answer sees every row it wrote, and is the one that counts.
          const refusal = rollbackRefusal(home, tx);
          if (refusal) {
            try { await control(receipt, 'restart'); } catch { /* the state sentence says whether it runs */ }
            throw keepForward(home, tx, refusal, await serviceStateSentence(probe, home, { ...receipt, repo: candidate }));
          }
        }
        if (tx.phase === 'switched') {
          databaseRestored = null; // a restore that throws part way leaves the database in an unknown state, never "not restored"
          try { configNotice=restoreFiles(home, tx); }
          catch (restoreError) {
            // The live database became unreadable or newer after the refusal checks above: restoreFiles refuses before
            // touching anything, so this is the same forward repair as a refusal there, not a failed rollback. The fence
            // journal was already rewritten to name the old release; name the candidate again before it is kept.
            if (KEPT_FORWARD.has(restoreError.code)) {
              databaseRestored = false;
              // The candidate is about to restart; a failed fence change is a hold, not forward custody.
              try { tx.fence_release=r.version;atomic(path.join(home,'update-transaction.json'),JSON.stringify(tx)); }
              catch(error) {throw restoreRecoveryRequired(error);}
              try { await control(receipt, 'restart'); } catch { /* the state sentence says whether it runs */ }
              throw keepForward(home, tx, restoreError, await serviceStateSentence(probe, home, { ...receipt, repo: candidate }));
            }
            restoreNote = `restoring the saved copy failed part way (${String(restoreError.message).slice(0, 200)}); the state of the database is unknown`; throw restoreError;
          }
          databaseRestored = true;
        }
        await control(receipt, 'daemon-reload'); await control(receipt, 'restart');
        const restored = await probeStarting(probe, home, { ...receipt, repo: oldRepo }, healthTimeoutMs,
          { extraMs: Math.min((seams.slowStartMs ?? SLOW_START_MS) - healthTimeoutMs, deadline - now() - healthTimeoutMs), pid, lookMs: seams.slowStartLookMs });
        readback = restored;
        if (restored.version !== oldVersion || !legacy && !catalogsEqual(base, restored, workers)) fail('old service health verification failed');
        discardJournal(home, { ...tx, fence_release: oldVersion });
      } catch (e) { rollbackError = e; }
      if (rollbackError) {
        if([uncoveredDataCode,'restore_recovery_required',UPDATE_CLEANUP_UNCONFIRMED].includes(rollbackError.code)) {
          rollbackError.rollback_receipt=rollbackReceipt({home,repo:oldRepo,receipt,live:readback,databaseRestored,drain,restoreNote});
          throw rollbackError;
        }
        const e = new Error(`update failed: ${error.message}; rollback failed: ${rollbackError.message}${configNotice?' '+configNotice:''}`);
        // A refused rollback that closed the update as a forward repair has its own outcome; the record keeps its words and the kept copy.
        if (KEPT_FORWARD.has(rollbackError.code) && rollbackError.kept) Object.assign(e, { updateOutcome: rollbackError.code, detail: rollbackError.message, kept: rollbackError.kept });
        else e.updateOutcome = 'rollback_failed';
        e.rollback_receipt = rollbackReceipt({ home, repo: oldRepo, receipt, live: readback, databaseRestored, drain, restoreNote }); if (drain) e.drain = drain; if (carried) e.carried_uncertain = carried; throw e;
      }
      if(configNotice)error.message+=' '+configNotice;
      error.updateOutcome = error.cutoverOutcome ?? 'rolled_back';
      error.rollback_receipt = rollbackReceipt({ home, repo: oldRepo, receipt, live: readback, databaseRestored, drain, restoreNote });
      throw error;
    }
    return result;
  } catch (error) {
    result = failedUpdate(error, phase);
    if (attempted && UPDATE_FAILURES.has(result.outcome)) {
      try { atomic(failedFile(home), JSON.stringify({ version: attempted.version, integrity: attempted.dist.integrity, outcome: result.outcome, timestamp: new Date().toISOString() })); } catch { /* best effort */ }
    }
    throw error;
  } finally {
    try {
      if (earlyCopy && present(earlyCopy)) fs.rmSync(earlyCopy, { recursive: true, force: true });
      if (result) {
        if (crashRecovery.receipt && !result.rollback_receipt) result.rollback_receipt = crashRecovery.receipt;
        if (recoveryWarning) result.cleanup_warning = [recoveryWarning, result.cleanup_warning].filter(Boolean).join('; ');
        recordResult(resultFile, result, startedAtMs);
      }
    } finally { releaseLock(); }
  }
}

// Only outcomes persisted by updateService are accepted; recovery commands return their own ephemeral status.
const UPDATE_RESULT_OUTCOMES = new Set([
  'update_available', 'up_to_date', 'skipped_failed_release', 'connector_refresh_required',
  'updated', 'failed', 'rolled_back', 'rollback_failed', uncoveredDataCode, 'restore_recovery_required', UPDATE_CLEANUP_UNCONFIRMED, 'commit_uncertain', 'managed_entry_drift',
  'candidate_migration_failed', 'candidate_schema_mismatch', 'candidate_issuer_mismatch', 'candidate_workspace_mismatch',
  'live_service_unresponsive', 'update_deadline_reached', 'invalid_settlement_capacity', 'upgrade_inputs_unverified', 'update_incompatible', 'config_migration_refused', 'rollback_past_new_commit', 'rollback_unverified', 'rollback_witness_is_replaced_root',
  'migration_health_window_exceeded', 'data_format_change_requires_yes', 'not_enough_disk_space', 'went_back', 'go_back_failed',
]);

// Persisted fields written by updateService; do not publish arbitrary file keys.
const UPDATE_RESULT_FIELDS = [
  'outcome', 'current_version', 'latest_version', 'candidate_version', 'failed_version',
  'previous_version', 'version', 'connector_refresh_required', 'adopted_legacy_server',
  'cleanup_warning', 'cleanup_code', 'fallback_retained', 'code', 'error', 'phase', 'message', 'compatibility_reason', 'migration_rehearsal', 'config_migrations', 'backup_retention', 'backup_retention_code', 'drain', 'carried_uncertain', 'rollback_receipt', 'kept', 'timestamp',
];

export function serviceStatus({ home }) {
  home = resolveHome(home);
  const { value: receipt } = readReceipt(home), current = path.join(home, 'current');
  const repo = fs.existsSync(current) ? fs.realpathSync(current) : null;
  const version = repo ? JSON.parse(fs.readFileSync(path.join(repo, 'package.json'), 'utf8')).version : receipt.version;
  let last_result = null;
  let raw;
  try { raw = fs.readFileSync(path.join(home, 'update-result.json'), 'utf8'); }
  catch (error) {
    if (error.code !== 'ENOENT') last_result = { status: 'unavailable', reason: 'unreadable' };
  }
  if (raw !== undefined) {
    try {
      const result = JSON.parse(raw);
      last_result = result && typeof result === 'object' && !Array.isArray(result) &&
        Object.hasOwn(result, 'outcome') && UPDATE_RESULT_OUTCOMES.has(result.outcome)
        ? Object.fromEntries(UPDATE_RESULT_FIELDS.filter(key => Object.hasOwn(result, key)).map(key => [key, result[key]]))
        : { status: 'unavailable', reason: 'malformed' };
    } catch {
      last_result = { status: 'unavailable', reason: 'malformed' };
    }
  }
  return { version, auto_update: receipt.auto_update ?? false, steward: receipt.steward ?? false, trust: trustFromReceipt(receipt), last_result, failed_release: readFailed(home, { repo, version, receipt })?.version ?? null,
    pending_update: pendingUpdateStatus(home, receipt), kept_updates: keptUpdates(home).map(kept => ({ path: kept, remedy: keptRemedy(home, kept) })) };
}
// An update journal left on disk, whether an updater still holds it, and what the owner does about it (v3 docs/design/target-architecture-v3.md:799).
function pendingUpdateStatus(home, receipt) {
  const pending = pendingUpdate(home);
  if (!pending) return null;
  const running = updaterRunning(home);
  const restart = receipt.platform === 'darwin' && typeof process.getuid === 'function'
    ? `launchctl kickstart -k user/${process.getuid()}/${launchdLabels(receipt.unit).service}` : `systemctl --user restart ${receipt.unit}.service`;
  const held = running === false && automaticRecoveryHeld(home);
  const remedy = running === true ? 'An update is running now; wait for it to finish.'
    : held ? `Automatic recovery is held and retrying the service will not fix it. Keep the journal and backup. With the service stopped, run \`dalan service recover --home ${home}\` to inspect the refusal or complete recovery after correcting the cause.`
    : pending.phase === 'forward_retaining' ? 'Rollback was refused. Keep the active journal and any retained copy; service recovery must confirm that copy before finishing.'
    : pending.phase === 'committed' ? 'The update committed; only its cleanup is left. The next update run or service start removes this record.'
    : pending.phase === 'unreadable' ? `The update record cannot be read, so the bridge holds every call. Stop the service, run \`dalan service recover --home ${home}\` and read the error it prints.`
    : `An update stopped part way and no updater is running${pending.phase === 'switched' ? ', so the bridge refuses every call' : '; after its drain the bridge may refuse new work'}. Restart the service (${restart}); its start runs \`dalan service recover\` first, which finishes or undoes the update.`;
  return { ...pending, updater_running: running, ...(held ? { recovery_held: true } : {}), remedy };
}
function keptJournal(kept) {
  try { return JSON.parse(fs.readFileSync(path.join(kept, 'update-transaction.json'), 'utf8')); } catch { return null; }
}
const GO_BACK_FIELDS = ['home', 'oldRepo', 'candidate', 'candidate_version', 'unitFile', 'oldUnit', 'oldCatalogs', 'oldVersion', 'oldReceipt', 'requester_plugins'];
const formatChanged = tx => tx?.backup_migration?.schema_to > tx?.backup_migration?.schema_from;
// Put back the full copy from before a change of the data format, and the release that reads it. One atomic write of the update journal starts it;
// from then on it is the restore of a failed update, so a stop part way is finished by the next start or holds it, and never serves mixed files.
export async function goBackService({ home, yes = false }, seams = {}) {
  home = resolveHome(home);
  const probe = seams.probeService ?? defaultProbe, control = seams.controlService ?? defaultControl;
  const startedAtMs = (seams.now ?? Date.now)(), releaseLock = acquireUpdateLock(home);
  let result;
  try {
    let tx = readJournal(home)?.tx;
    if (tx && !tx.owner_go_back) fail(`an update is not finished. Run dalan service status --home ${home} and follow its remedy first`);
    if (!tx) {
      if (activeFallbackHoldsData(home)) throw restoreRecoveryRequired();
      const kept = keptUpdates(home).filter(dir => formatChanged(keptJournal(dir))).at(-1);
      if (!kept) return { outcome: 'nothing_to_go_back_to', message: 'No saved copy from before a change of the data format is kept for this home. Nothing was changed.' };
      const found = keptJournal(kept);
      // Only what the restore needs: the kept journal can hold fields that steer another recovery.
      tx = { ...Object.fromEntries(GO_BACK_FIELDS.filter(key => Object.hasOwn(found, key)).map(key => [key, found[key]])), phase: 'switched', owner_go_back: true, fence_release: found.oldVersion, snapshot: path.join(kept, 'update-backup', 'snapshot') };
      const saved = fs.statSync(path.join(tx.snapshot, '.snapshot-complete.json')).mtime.toISOString();
      if (!fs.existsSync(tx.oldRepo)) fail(`release ${tx.oldVersion} is no longer in ${tx.oldRepo}, so nothing can read the saved copy in place`);
      if (!yes) return { outcome: 'go_back_requires_yes', current_version: serviceStatus({home}).version, version: tx.oldVersion, kept, message: `This puts back release ${tx.oldVersion} with your settings and data from ${saved}. Every job, result and setting since then is lost, and access that you took away since then comes back: take it away again. Nothing was changed. To go back, run dalan service go-back --yes with the same --home.` };
      requireFreeSpace(home, treeBytes(tx.snapshot) + 256e6, seams.freeBytes, 'It writes the saved settings and data next to the current ones before it replaces them.');
      const left = SNAPSHOT_ROOTS.flatMap(item => restoreTreeResidue(path.join(home, item)));
      if (left.length) fail(`an earlier restore was cut off and left ${left.join(' and ')}. Nothing was changed. Look at it, move it out of ${home}, then try again`);
      validateSnapshot(tx);
      refuseWitnessAtReplacedRoot(home);
    } else if (!yes) return { outcome: 'go_back_requires_yes', version: tx.oldVersion, message: `Going back to release ${tx.oldVersion} was started and did not finish. To finish it, run dalan service go-back --yes with the same --home.` };
    let savedRelease;
    try { savedRelease = JSON.parse(fs.readFileSync(path.join(tx.oldRepo, 'package.json'), 'utf8')); }
    catch { fail('cannot verify the saved release version'); }
    if (typeof tx.oldVersion !== 'string' || !tx.oldVersion || savedRelease?.version !== tx.oldVersion) fail('saved release version does not match its update record');
    // A plugin first enabled after this update has no previous selection.
    // Stage the saved release before stopping and journal the ordinary comparison
    // so recovery cannot treat a new permission as previously approved.
    const priorPlugin = tx.requester_plugins?.[0];
    if ((!priorPlugin?.old || priorPlugin.h) && !tx.go_back_plugins && tx.phase !== 'committed') {
      try {
        const plan = await prepareRequesterPlugins({home,candidate:tx.oldRepo,version:tx.oldVersion});
        if (plan.length) tx.go_back_plugins = plan;
      } catch { /* Keep the current pair. Report the selection after the service is back. */ }
    }
    await control(tx.oldReceipt, 'stop');
    atomic(path.join(home, 'update-transaction.json'), JSON.stringify(tx));
    restoreFromJournal(home, tx);
    await control(tx.oldReceipt, 'daemon-reload'); await control(tx.oldReceipt, 'restart');
    const live = await probeReady(probe, home, { ...tx.oldReceipt, repo: tx.oldRepo }, seams.healthTimeoutMs ?? HEALTH_TIMEOUT_MS);
    if (live.version !== tx.oldVersion) fail(`the running service answers as ${live.version}, not ${tx.oldVersion}`);
    const kept = keptUpdates(home).filter(dir => formatChanged(keptJournal(dir))).at(-1);
    result = { outcome: 'went_back', version: tx.oldVersion, kept, message: `Release ${tx.oldVersion} runs again with your settings and data from before the update. The saved copy is still in ${kept}; delete that folder when you no longer need it.` };
    const notice = goBackPluginNotice(requesterPluginAttention(home,tx.oldVersion),tx.oldVersion);
    if (notice) result.message += ' ' + notice;
    return result;
  } catch (error) {
    result = { outcome: 'go_back_failed', message: `${String(error.message).replace(/\.$/, '')}. Run dalan service go-back --yes again, or dalan service status --home ${home} to see what is left to do.` };
    throw error;
  } finally {
    try { if (result) recordResult(path.join(home, 'update-result.json'), result, startedAtMs); } finally { releaseLock(); }
  }
}
function keptRemedy(home, kept) {
  for(const retained of ['changed-config.replaced','changed-config']) {
    const dir=path.join(kept,retained);
    if(present(dir)?.isDirectory())return `Configuration files changed during the update were kept in ${dir}; compare them with the restored files.`;
  }
  const saved = path.join(kept, 'update-backup', 'snapshot', path.relative(home, defaultPath(home, '.local/share/dot-bridge/bridge.db')));
  try {
    const savedJournal=path.join(kept,'update-transaction.json');
    const marker=fs.lstatSync(savedJournal,{bigint:true});
    const active=fs.lstatSync(path.join(home,'update-transaction.json'),{bigint:true,throwIfNoEntry:false});
    if(!marker.isFile()||!fs.lstatSync(path.join(kept,'update-backup','snapshot'),{throwIfNoEntry:false})?.isDirectory()||
        active&&marker.dev===active.dev&&marker.ino===active.ino)
      return 'Update fallback custody is not yet confirmed. Keep the journal and all copies unchanged.';
    const found=JSON.parse(fs.readFileSync(savedJournal,'utf8'));
    if(formatChanged(found)) {
      const what=`A full copy of your settings and data from before the update to ${found.candidate_version??found.fence_release} is kept in ${kept} (${gigabytes(treeBytes(path.join(kept,'update-backup')))}).`;
      if(fs.realpathSync(path.join(home,'current'))===fs.realpathSync(found.oldRepo))return `${what} Release ${found.oldVersion} runs now. Delete that folder when you no longer need it.`;
      return `${what} The update changed the format of your data, and release ${found.oldVersion} cannot read the new format. To go back to ${found.oldVersion} and lose the work done since the update, run dalan service go-back --home ${home}. ${found.phase==='committed'?'':'To go forward instead, run dalan service update once a corrected release is out. '}Delete that folder when you are sure that you will not go back.`;
    }
    if(found.phase==='committed')return `The update committed, but backup retention was not confirmed. The transaction fallback was kept without restoring anything. Keep it until you have a verified replacement; to inspect the old database without replacing anything, run \`dalan restore ${saved} --archive OUT\`.`;
  } catch { return 'Update fallback custody is not yet confirmed. Keep the journal and all copies unchanged.'; }
  return `An update could not be undone because your data holds jobs, claims or results newer than the copy saved before it, or could not be read to check; that copy is kept here. Fix forward: run \`dalan service update\` once a corrected release is out, or read the saved copy without replacing anything with \`dalan restore ${saved} --archive OUT\` (OUT: a new file path outside the bridge data folder).`;
}
