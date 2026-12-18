// Versioned config migrations that `dalan service update` runs, so an update does not need hand edits of owner files.
//
// Each migration names an id, the release whose files it reads (`from`) and the release that needs the change (`to`). An
// update from a release before `to` to `to` or later runs it. Each one works on one owner file in the bridge config folder:
//   - plan: reads the file and says what would change, in words, without writing (the dry run that `--check` prints);
//   - apply: keeps a backup of the file as it was (mode 0600, never overwriting an earlier one), writes the new content
//     atomically (mode 0600), and reads the file back to prove it holds exactly that content.
// A file that is absent is left absent. A file already migrated is left untouched, so a second run changes nothing.
// A key the migration does not know is refused, unless it is a timestamp key (a name ending in `_at` holding a date),
// which older releases or hand scripts wrote and the new release refuses: those are removed.
import fs from 'node:fs';
import path from 'node:path';
import { defaultPath } from './paths.mjs';
import { writeAtomic } from './as-files.mjs';
import { PUBLISHER_ATTESTATION, PUBLISHER_ATTESTATION_FIELDS } from './publisher-credential.mjs';
import { ROUTE_NAMESPACE } from '../qualification/publication-routes.mjs';

const MAX_BYTES = 1024 * 1024;
const fieldName = key => /^[a-z][a-z0-9_]{0,63}$/.test(key);
// A key is named in a message only when it reads as a short field name; anything else (a pasted secret) is never echoed.
const shown = key => fieldName(key) ? JSON.stringify(key) : 'a key that is not a field name';
const isTimestampKey = (key, value) => /^[a-z][a-z0-9_]*_at$/.test(key) &&
  ((typeof value === 'string' && Number.isFinite(Date.parse(value))) || (Number.isSafeInteger(value) && value > 0));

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
const isMap = value => !!value && typeof value === 'object' && !Array.isArray(value);

// publisher.json: 0.9.90 checks it strictly (src/publisher-credential.mjs attestationProblem). Install and attestation timestamps
// that older setups wrote are refused there, and the reserved namespace must be the route's.
function planPublisher(value) {
  if (!isMap(value)) refuse(`${PUBLISHER_ATTESTATION} is not a JSON object`);
  const next = clone(value), changes = [];
  for (const key of Object.keys(value)) {
    if (PUBLISHER_ATTESTATION_FIELDS.includes(key)) continue;
    if (!isTimestampKey(key, value[key])) refuse(`${PUBLISHER_ATTESTATION} has the field ${shown(key)}, which 0.9.90 does not accept and this migration does not know how to carry. Remove it or move it elsewhere, then run the update again. Nothing was changed.`);
    delete next[key]; changes.push(`remove ${key} (a timestamp 0.9.90 no longer accepts)`);
  }
  if (next.reserved_namespace !== ROUTE_NAMESPACE) {
    changes.push(`set reserved_namespace to ${ROUTE_NAMESPACE}`);
    next.reserved_namespace = ROUTE_NAMESPACE;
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

// limits.json: 0.9.90 reads a worker's start window from worker_start_window_ms. The 0.9.90 fix wave first read it from
// worker_post_start_hold_ms, and owners set that hold to get the window; the start window now does what the claim cap in
// worker_max_claims stood in for (keeping a worker from holding claims it never starts). So for each worker with a hold and
// no start window, the hold becomes its start window, and that worker's claim cap is removed.
function planLimits(value) {
  if (!isMap(value)) refuse('limits.json is not a JSON object');
  const next = clone(value), changes = [];
  for (const key of Object.keys(value)) {
    if (LIMITS_KEYS.includes(key)) continue;
    if (!isTimestampKey(key, value[key])) refuse(`limits.json has the key ${shown(key)}, which this migration does not know. Remove it or correct its name, then run the update again. Nothing was changed.`);
    delete next[key]; changes.push(`remove ${key} (a timestamp no release reads)`);
  }
  const holds = workerMap(value, 'worker_post_start_hold_ms'), windows = workerMap(value, 'worker_start_window_ms'), caps = workerMap(value, 'worker_max_claims');
  const start = { ...windows };
  for (const [worker, ms] of Object.entries(holds).sort(([a], [b]) => a.localeCompare(b))) {
    if (Object.hasOwn(start, worker)) continue;
    start[worker] = ms; changes.push(`set worker_start_window_ms.${worker} to ${ms} (its worker_post_start_hold_ms)`);
  }
  if (Object.keys(start).length !== Object.keys(windows).length) next.worker_start_window_ms = start;
  const keptCaps = { ...caps };
  for (const worker of Object.keys(caps).sort()) {
    if (!Object.hasOwn(start, worker) || Object.hasOwn(windows, worker)) continue;
    delete keptCaps[worker]; changes.push(`remove worker_max_claims.${worker} (its start window now applies)`);
  }
  if (Object.keys(keptCaps).length !== Object.keys(caps).length) {
    if (Object.keys(keptCaps).length) next.worker_max_claims = keptCaps; else delete next.worker_max_claims;
  }
  return { next, changes };
}

export const CONFIG_MIGRATIONS = Object.freeze([
  Object.freeze({ id: '0.9.90-publisher-strict', from: '0.9.89', to: '0.9.90', file: PUBLISHER_ATTESTATION, plan: planPublisher }),
  Object.freeze({ id: '0.9.90-limits-start-window', from: '0.9.89', to: '0.9.90', file: 'limits.json', plan: planLimits }),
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
  const text = fs.readFileSync(file, 'utf8');
  let value;
  try { value = JSON.parse(text); } catch { refuse(`${name} is not valid JSON. Fix it, then run the update again. Nothing was changed.`); }
  return { text, value };
}

function planOne(home, migration) {
  const file = path.join(configDir(home), migration.file);
  const base = { id: migration.id, from: migration.from, to: migration.to, file };
  const current = readOwnerFile(file);
  if (!current) return { ...base, status: 'absent', changes: [] };
  const { next, changes } = migration.plan(current.value);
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
function readBack(file, expected) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600) throw new Error(`${path.basename(file)} read back with the wrong type or mode`);
  if (canonical(JSON.parse(fs.readFileSync(file, 'utf8'))) !== canonical(expected)) throw new Error(`${path.basename(file)} read back with different content`);
}

/** Runs each migration between two releases. Every file is planned before any is written, so a refusal changes nothing. If a
 * write or its readback fails, every file this call wrote is put back from its backup before the error is thrown. */
export function applyConfigMigrations({ home, fromVersion, toVersion, migrations = CONFIG_MIGRATIONS, now = Date.now() }) {
  const planned = migrationsBetween(fromVersion, toVersion, migrations).map(m => planOne(home, m));
  const written = [], report = [];
  try {
    for (const entry of planned) {
      if (entry.status !== 'planned') { report.push(publicEntry(entry)); continue; }
      const backup = writeBackup(entry.file, entry.id, entry.current.text, now);
      written.push({ file: entry.file, text: entry.current.text });
      writeAtomic(entry.file, `${JSON.stringify(entry.next, null, 2)}\n`, { mode: 0o600 });
      readBack(entry.file, entry.next);
      report.push({ ...publicEntry(entry), status: 'applied', backup });
    }
  } catch (error) {
    for (const { file, text } of written.reverse()) { try { writeAtomic(file, text, { mode: 0o600 }); } catch { /* the backup beside it stays */ } }
    throw Object.assign(new Error(`config migration failed and the files it changed were put back: ${String(error.message).slice(0, 300)}`), { code: error.code ?? 'config_migration_failed' });
  }
  return report;
}
