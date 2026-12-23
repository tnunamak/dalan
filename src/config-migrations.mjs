// Versioned config migrations that `dalan service update` runs, so an update does not need hand edits of owner files.
//
// Each migration names an id, the release whose files it reads (`from`) and the release that needs the change (`to`). An
// update from a release before `to` to `to` or later runs it. Each one works on one owner file in the bridge config folder:
//   - plan: reads the file and says what would change, in words, without writing (the dry run that `--check` prints);
//   - apply: keeps a backup of the file as it was (mode 0600, never overwriting an earlier one), writes the new content
//     atomically (mode 0600), and reads the file back to prove it holds exactly that content.
// A file that is absent is left absent. A file already migrated is left untouched, so a second run changes nothing.
// Migration may add missing keys only. Existing owner values and unrecognized fields are never rewritten or removed.
import fs from 'node:fs';
import path from 'node:path';
import { defaultPath } from './paths.mjs';
import { writeAtomic } from './as-files.mjs';
import { acquireUpdateLock } from './service-update-lock.mjs';
import { PUBLISHER_ATTESTATION, PUBLISHER_ATTESTATION_FIELDS } from './publisher-credential.mjs';
import { ROUTE_NAMESPACE } from '../qualification/publication-routes.mjs';

const MAX_BYTES = 1024 * 1024;
const fieldName = key => /^[a-z][a-z0-9_]{0,63}$/.test(key);
// A key is named in a message only when it reads as a short field name; anything else (a pasted secret) is never echoed.
const shown = key => fieldName(key) ? JSON.stringify(key) : 'a key that is not a field name';

export class ConfigMigrationRefused extends Error {
  constructor(message) { super(`config_migration_refused: ${message}`); this.name = 'ConfigMigrationRefused'; this.code = 'config_migration_refused'; }
}
const refuse = message => { throw new ConfigMigrationRefused(message); };

const semver = version => {
  const parts = typeof version === 'string' && /^\d+\.\d+\.\d+$/.test(version) ? version.split('.').map(Number) : null;
  if (!parts || parts.some(n => !Number.isSafeInteger(n))) throw new Error(`not a stable release version: ${String(version).slice(0, 40)}`);
  return parts;
};
export function compareVersions(a, b) {
  const x = semver(a), y = semver(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

function canonical(x) {
  if (Array.isArray(x)) return `[${x.map(canonical).join(',')}]`;
  if (x && typeof x === 'object') return `{${Object.keys(x).sort().map(k => `${JSON.stringify(k)}:${canonical(x[k])}`).join(',')}}`;
  return JSON.stringify(x);
}
const clone = value => JSON.parse(JSON.stringify(value));
function keepsExistingValues(before, after) {
  if (isMap(before)) return isMap(after) && Object.keys(before).every(key =>
    Object.hasOwn(after, key) && keepsExistingValues(before[key], after[key]));
  return canonical(before) === canonical(after);
}
const isMap = value => !!value && typeof value === 'object' && !Array.isArray(value);

// The publisher reader requires the known route namespace. Add it when absent; do not rewrite an
// explicit legacy namespace or remove legacy metadata, even when it needs owner attention.
function planPublisher(value) {
  if (!isMap(value)) refuse(`${PUBLISHER_ATTESTATION} is not a JSON object`);
  const next = clone(value), changes = [];
  for (const key of Object.keys(value)) {
    if (PUBLISHER_ATTESTATION_FIELDS.includes(key)) continue;
    refuse(`${PUBLISHER_ATTESTATION} has the field ${shown(key)}, which the installed publisher schema cannot carry. Review it with the owner before retrying. Nothing was changed.`);
  }
  if (!Object.hasOwn(value, 'reserved_namespace')) {
    changes.push(`add reserved_namespace ${ROUTE_NAMESPACE}`);
    next.reserved_namespace = ROUTE_NAMESPACE;
  } else if (value.reserved_namespace !== ROUTE_NAMESPACE) {
    refuse(`${PUBLISHER_ATTESTATION} has a different owner-set reserved_namespace. Review it with the owner before retrying. Nothing was changed.`);
  }
  return { next, changes };
}

// Every top-level key a release up to 0.9.90 reads from limits.json (src/store.mjs loadRedeliveryLimits, src/limits.mjs,
// src/projects.mjs loadCapacity, src/requester-allowance.mjs).
export const LIMITS_KEYS = Object.freeze([
  'adaptive_lanes', 'assignment_reannounce_interval_ms', 'assignment_reannounce_max_count', 'claim_idle_warning_ms', 'claim_lease_ms',
  'dispatch_bound_ms', 'dot_break_probe_ms', 'dot_break_silence_ms', 'dot_lane_capacity', 'fair_requeue', 'held_run_retirement',
  'main_thread_ids', 'max_claim_expiries_per_job', 'max_claimed_outer_assignments', 'max_claims_per_hour', 'max_response_bytes_per_24h',
  'max_response_bytes_per_hour', 'max_tool_calls_per_24h', 'max_tool_calls_per_hour', 'max_unstarted_claims', 'owner_thread_id',
  'pause_suspected_silence_ms', 'provider_physical_ceiling', 'queue_rewake_ms', 'queue_rewake_stale_ms', 'queue_rewake_window_ms',
  'recent_claim_work_ms', 'requester_allowance', 'settlement_capacity', 'settlement_horizon_ms', 'stale_claim_ms', 'start_bound_ms',
  't3_read_tools', 'worker_break_probe_ms', 'worker_break_silence_ms', 'worker_caller_reserve', 'worker_claim_hint',
  'worker_claim_lease_ms', 'worker_claim_min_gap_ms', 'worker_claim_silence_ms', 'worker_heartbeat_ms', 'worker_lane_capacity',
  'worker_max_claims', 'worker_post_start_hold_ms', 'worker_run_cap_ms', 'worker_start_window_ms',
]);
const workerMap = (value, key) => {
  const map = value[key];
  if (map === undefined) return {};
  if (!isMap(map) || Object.entries(map).some(([worker, n]) => !/^[a-z][a-z0-9_-]{0,31}$/.test(worker) || !Number.isSafeInteger(n) || n < 0))
    refuse(`limits.json ${key} is not a map of worker names to whole numbers. Fix it, then run the update again. Nothing was changed.`);
  return map;
};

// Add a missing worker start window from its earlier hold. An explicit window, a hold, and a claim cap
// are independent owner controls. In particular, zero remains a valid explicit cap or window.
function planLimits(value) {
  if (!isMap(value)) refuse('limits.json is not a JSON object');
  const next = clone(value), changes = [];
  for (const key of Object.keys(value)) {
    if (LIMITS_KEYS.includes(key)) continue;
    refuse(`limits.json has the key ${shown(key)}, which this migration does not know. Review it with the owner before retrying. Nothing was changed.`);
  }
  const holds = workerMap(value, 'worker_post_start_hold_ms'), windows = workerMap(value, 'worker_start_window_ms');
  workerMap(value, 'worker_max_claims');
  const start = { ...windows };
  for (const [worker, ms] of Object.entries(holds).sort(([a], [b]) => a.localeCompare(b))) {
    if (Object.hasOwn(start, worker)) continue;
    start[worker] = ms; changes.push(`set worker_start_window_ms.${worker} to ${ms} (its worker_post_start_hold_ms)`);
  }
  if (Object.keys(start).length !== Object.keys(windows).length) next.worker_start_window_ms = start;
  return { next, changes };
}

// A worker with no declaration keeps every quiet job waiting for it. Declare the cautious value for each such worker: it may
// act outside Dalan. An owner's own true or false stays as it is. The service reads workers.json itself and reports what is
// wrong with it, so a shape this cannot read is left alone and does not stop the update.
function planWorkers(value) {
  const next = clone(value), changes = [];
  if (!isMap(value) || !isMap(value.workers)) return { next, changes };
  for (const [name, setting] of Object.entries(value.workers).sort(([a], [b]) => a.localeCompare(b))) {
    if (!isMap(setting) || Object.hasOwn(setting, 'unmediated_effects')) continue;
    next.workers[name].unmediated_effects = true;
    const who = /^[a-z][a-z0-9_-]{0,31}$/.test(name) ? name : '(unreadable name)';
    changes.push(`Dalan now assumes worker ${who} can change things outside Dalan, for example push to GitHub, so a job it goes quiet on can pass to another worker. If it cannot, set "unmediated_effects": false for ${who} in workers.json.`);
  }
  return { next, changes };
}

export const CONFIG_MIGRATIONS = Object.freeze([
  Object.freeze({ id: '0.9.91-publisher-missing-namespace', from: '0.9.90', to: '0.9.91', file: PUBLISHER_ATTESTATION, plan: planPublisher }),
  Object.freeze({ id: '0.9.91-limits-start-window', from: '0.9.90', to: '0.9.91', file: 'limits.json', plan: planLimits }),
  // optional: a workers.json this cannot safely rewrite (a link, another mode) is skipped, not a reason to refuse the update.
  Object.freeze({ id: '0.9.111-workers-outside-effects', from: '0.9.110', to: '0.9.111', file: 'workers.json', plan: planWorkers, optional: true }),
]);

export const migrationsBetween = (fromVersion, toVersion, migrations = CONFIG_MIGRATIONS) =>
  migrations.filter(m => compareVersions(fromVersion, m.to) < 0 && compareVersions(toVersion, m.to) >= 0);

const configDir = home => defaultPath(home, '.config/dot-bridge');
const ownerUid = () => (typeof process.getuid === 'function' ? process.getuid() : null);

// Reads an owner file as the release reading it would: a regular, owner-owned, mode-0600 file, not a link, of bounded size.
function readOwnerFile(file) {
  let stat;
  try { stat = fs.lstatSync(file); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const name = path.basename(file);
  if (!stat.isFile() || stat.isSymbolicLink()) refuse(`${name} is not a regular file. Nothing was changed.`);
  if (ownerUid() !== null && stat.uid !== ownerUid()) refuse(`${name} is not owned by this user. Nothing was changed.`);
  if ((stat.mode & 0o777) !== 0o600) refuse(`${name} is not owner-only (mode 0600). Run chmod 600 on it, then run the update again. Nothing was changed.`);
  if (stat.size > MAX_BYTES) refuse(`${name} is larger than 1 MiB. Nothing was changed.`);
  const bytes = fs.readFileSync(file), text = bytes.toString('utf8');
  let value;
  try { value = JSON.parse(text); } catch { refuse(`${name} is not valid JSON. Fix it, then run the update again. Nothing was changed.`); }
  return { text, bytes, value, dev: stat.dev, ino: stat.ino };
}

function planOne(home, migration) {
  const file = path.join(configDir(home), migration.file);
  const base = { id: migration.id, from: migration.from, to: migration.to, file };
  let current;
  try { current = readOwnerFile(file); }
  catch (error) {
    if (!migration.optional || error.code !== 'config_migration_refused') throw error;
    return { ...base, status: 'skipped', changes: [] };
  }
  if (!current) return { ...base, status: 'absent', changes: [] };
  const { next, changes } = migration.plan(current.value);
  if (!keepsExistingValues(current.value, next)) refuse(`${migration.file} migration would change an owner-set value. Nothing was changed.`);
  return { ...base, status: changes.length ? 'planned' : 'unchanged', changes, current, next };
}
const publicEntry = ({ current: _current, next: _next, ...entry }) => entry;

/** The dry run: what each migration between two releases would change, read from the files now. Writes nothing. */
export function planConfigMigrations({ home, fromVersion, toVersion, migrations = CONFIG_MIGRATIONS }) {
  return migrationsBetween(fromVersion, toVersion, migrations).map(m => publicEntry(planOne(home, m)));
}

function backupName(file, id, now) {
  const stamp = new Date(now).toISOString().replace(/[-:.]/g, '').slice(0, 15);
  return `${file}.pre-${id}-${stamp}.bak`;
}
// The backup is created next to the file and never replaces an earlier one, so a second update cannot overwrite the original.
function writeBackup(file, id, text, now) {
  for (let n = 0; ; n++) {
    const target = n ? `${backupName(file, id, now)}.${n}` : backupName(file, id, now);
    try { writeAtomic(target, text, { createOnly: true, mode: 0o600 }); return target; }
    catch (error) { if (error.code !== 'EEXIST' || n >= 99) throw error; }
  }
}
const postImage = entry => Buffer.from(`${JSON.stringify(entry.next, null, 2)}\n`);
const stale = file => Object.assign(new Error(`${path.basename(file)} changed during config migration. Its newer contents were not overwritten; reconcile the file and retry.`), { code: 'config_migration_stale' });
function requireImage(file, expected, { identity = true } = {}) {
  let current;
  try { current = readOwnerFile(file); } catch { throw stale(file); }
  if ((current === null && expected === null) || (current && expected && current.bytes.equals(expected.bytes) &&
      (!identity || (current.dev === expected.dev && current.ino === expected.ino)))) return current;
  throw stale(file);
}

// The update journal can outlive the process. Only restore a migration file
// if it is still the saved pre-image or the migration's deterministic image.
export function assertConfigRollbackImages({home,snapshot,fromVersion,toVersion,liveConfigDir=configDir(home)}) {
  for (const migration of migrationsBetween(fromVersion,toVersion)) {
    const entry = planOne(snapshot,migration), file = path.join(liveConfigDir,migration.file);
    try { requireImage(file,entry.current??null,{identity:false}); }
    catch (error) {
      if (entry.status !== 'planned') throw error;
      requireImage(file,{bytes:postImage(entry)},{identity:false});
    }
  }
}

export function applyConfigMigrations({ home, fromVersion, toVersion, migrations = CONFIG_MIGRATIONS,
    now = Date.now(), updateLockHeld = false, expectedHome = null }) {
  // The updater/recovery already holds this per-home lock. Standalone
  // cooperating callers take the same lock before reading any plan inputs.
  const release = updateLockHeld ? () => {} : acquireUpdateLock(home);
  try {
    const selected = migrationsBetween(fromVersion,toVersion,migrations);
    const planned = selected.map(migration => planOne(home,migration));
    if(expectedHome) for (let i=0;i<selected.length;i++)
      requireImage(planned[i].file,planOne(expectedHome,selected[i]).current??null,{identity:false});
    const written = [], report = [];
    try {
      for (const entry of planned) {
        if (entry.status !== 'planned') { report.push(publicEntry(entry)); continue; }
        requireImage(entry.file,entry.current);
        const backup = writeBackup(entry.file, entry.id, entry.current.bytes, now);
        const bytes = postImage(entry);
        let applied;
        writeAtomic(entry.file,bytes,{beforeReplace:temp=>{
          const {dev,ino} = fs.lstatSync(temp);
          applied={bytes,dev,ino};
          // Atomic rename is not CAS against a non-cooperating editor; make
          // the comparison at the last possible boundary before replacing.
          requireImage(entry.file,entry.current);
        },afterReplace:()=>written.push({file:entry.file,before:entry.current,applied,backup})});
        requireImage(entry.file,applied);
        report.push({ ...publicEntry(entry), status: 'applied', backup });
      }
    } catch (error) {
      const skipped = [], unrestored = [];
      let staleRollback = false;
      for (const {file,before,applied,backup} of written.reverse()) {
        try {
          writeAtomic(file,before.bytes,{beforeReplace:()=>requireImage(file,applied)});
          // A rename that reported success is not proof; read the restored bytes back.
          requireImage(file,before,{identity:false});
        }
        catch (rollbackError) {
          skipped.push(path.basename(file));
          if (rollbackError.code === 'config_migration_stale') staleRollback = true;
          else unrestored.push({file,backup});
        }
      }
      // A restore that failed for any reason other than an owner's concurrent edit is not confirmed: say so, and keep the exact backups.
      if (unrestored.length)
        throw Object.assign(new Error(`config_migration_rollback_unconfirmed: Configuration rollback could not be verified for ${skipped.join(', ')}. Keep the private backups and use service recovery before retrying.`,{cause:error}),
          {code:'config_migration_rollback_unconfirmed',unrestored});
      const outcome = skipped.length ? `Rollback withheld for ${skipped.join(', ')}; backups were kept.` : 'Earlier migration writes were rolled back.';
      throw Object.assign(new Error(`Config migration failed: ${String(error.message).slice(0, 300)} ${outcome}`,{cause:error}), {
        code: staleRollback ? 'config_migration_stale' : error.code ?? 'config_migration_failed',
      });
    }
    return report;
  } finally { release(); }
}
