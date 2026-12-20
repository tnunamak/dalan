// Import policy into a NEW home. Source loaders are read-only: no jobs, connections or keys carry over.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { DatabaseSync } from 'node:sqlite';
import { loadCapacity } from './projects.mjs';
import { loadEffectiveOwnerWorkers, parseWorkers, updateWorkerRepoPolicy, workerRepoMigrationFile } from './workers.mjs';

// These statuses describe only the supplied databases and selected rows, never live authority.
function tableCoverage(supplied, examined, observed) {
  const status = supplied === 0 ? 'no_source_database'
    : examined === 0 ? 'table_not_found'
    : examined < supplied ? 'partial_table_coverage'
    : observed === 0 ? 'observed_empty'
    : 'observed_rows';
  return {
    status, tables_examined: examined, databases_without_table: supplied - examined,
    rows_observed: examined > 0 ? observed : null,
  };
}

function reenrollmentIntent(files, workers) {
  const subscriptions = [], destinationApprovals = [];
  const asOf = new Date().toISOString();
  let tablesWithExpiry = 0, tablesWithoutExpiry = 0, approvalTables = 0;
  for (const file of files) {
    const db = new DatabaseSync(path.resolve(file), { readOnly: true });
    try {
      const hasTable = name => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      if (hasTable('subscriptions')) {
        // Never select encrypted connection/secret columns. Callback paths and queries can also contain credentials.
        const hasExpiry = db.prepare("SELECT 1 FROM pragma_table_info('subscriptions') WHERE name='expires_at'").get();
        const rows = hasExpiry
          ? db.prepare("SELECT worker,url,count(*) count FROM subscriptions WHERE state='active' AND expires_at>? GROUP BY worker,url").all(asOf)
          : db.prepare("SELECT worker,url,count(*) count FROM subscriptions WHERE state='active' GROUP BY worker,url").all();
        if (hasExpiry) tablesWithExpiry++;
        else tablesWithoutExpiry++;
        const evidence = hasExpiry ? 'expiry_filtered' : 'legacy_active_unverified';
        for (const row of rows) {
          if (!Object.hasOwn(workers, row.worker)) throw new Error(`subscription refers to unknown worker ${row.worker}`);
          let callbackOrigin = null;
          try { const url = new URL(row.url); if (['https:', 'http:'].includes(url.protocol)) callbackOrigin = url.origin; } catch { /* manual re-enrolment required */ }
          const old = subscriptions.find(item => item.worker === row.worker && item.callback_origin === callbackOrigin);
          const count = Number(row.count);
          if (old) {
            old.count += count;
            old.lifetime_evidence[evidence] += count;
          } else {
            subscriptions.push({
              worker: row.worker, callback_origin: callbackOrigin, count, action: 'reconnect_then_events_subscribe',
              lifetime_evidence: { expiry_filtered: 0, legacy_active_unverified: 0, [evidence]: count },
            });
          }
        }
      }
      if (hasTable('destination_approvals')) {
        const rows = db.prepare("SELECT json_extract(snapshot,'$.worker') worker,count(*) count FROM destination_approvals GROUP BY json_extract(snapshot,'$.worker')").all();
        approvalTables++;
        for (const row of rows) {
          if (!Object.hasOwn(workers, row.worker)) throw new Error(`destination approval refers to unknown worker ${row.worker}`);
          const old = destinationApprovals.find(item => item.worker === row.worker);
          if (old) old.count += Number(row.count);
          else destinationApprovals.push({ worker: row.worker, count: Number(row.count), action: 'review_new_destination_revision_on_each_new_job' });
        }
      }
    } finally { db.close(); }
  }
  const expiryFiltered = subscriptions.reduce((sum, item) => sum + item.lifetime_evidence.expiry_filtered, 0);
  const legacyUnverified = subscriptions.reduce((sum, item) => sum + item.lifetime_evidence.legacy_active_unverified, 0);
  const approvalRows = destinationApprovals.reduce((sum, item) => sum + item.count, 0);
  return {
    subscriptions, destination_approvals: destinationApprovals,
    inventory_coverage: {
      source_databases: files.length,
      subscriptions: {
        ...tableCoverage(files.length, tablesWithExpiry + tablesWithoutExpiry, expiryFiltered + legacyUnverified),
        tables_with_expiry: tablesWithExpiry, tables_without_expiry: tablesWithoutExpiry,
        // Passing the stored expiry filter is not a live-lifetime or re-enrolment check.
        expiry_filtered_rows: tablesWithExpiry > 0 ? expiryFiltered : null,
        legacy_active_unverified_rows: tablesWithoutExpiry > 0 ? legacyUnverified : null,
      },
      destination_approvals: tableCoverage(files.length, approvalTables, approvalRows),
    },
  };
}

function assertUnoccupied(home) {
  try { fs.lstatSync(home); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
  throw Object.assign(new Error(`EEXIST: migration destination already exists: ${home}`), { code: 'EEXIST' });
}

export function migrateWorkers({ home, sources, sourceDbs = [], workspaceWorkers = [] }) {
  if (!home || !Array.isArray(sources) || !sources.length) throw new Error('--home and at least one --source workers.json are required');
  if (!Array.isArray(sourceDbs) || !Array.isArray(workspaceWorkers)) throw new Error('sourceDbs and workspaceWorkers must be arrays');
  home = path.resolve(home);
  const workers = {};
  const grants = new Map();
  const deniedRepositories = [];
  let limits = null;
  const droppedLimitKeys = new Set();
  for (const source of sources) {
    const file = path.resolve(source);
    if (!fs.existsSync(file) && !fs.existsSync(workerRepoMigrationFile(file))) throw new Error(`no worker policy at ${file}`);
    const sourceLimits = path.join(path.dirname(file), 'limits.json');
    if (fs.existsSync(sourceLimits)) {
      const capacity = loadCapacity(sourceLimits);
      const rawLimits = JSON.parse(fs.readFileSync(sourceLimits, 'utf8'));
      const carried = { max_claimed_outer_assignments: capacity };
      for (const key of ['main_thread_ids', 't3_read_tools']) if (Object.hasOwn(rawLimits, key)) carried[key] = rawLimits[key];
      for (const key of Object.keys(rawLimits)) if (!Object.hasOwn(carried, key)) droppedLimitKeys.add(key);
      if (limits && JSON.stringify(limits) !== JSON.stringify(carried)) throw new Error('conflicting capacity limits in sources');
      limits = carried;
    }
    const profile = loadEffectiveOwnerWorkers(file);
    deniedRepositories.push(...profile.deniedRepoGrants.map(item => ({ source: file, ...item })));
    for (const [name, worker] of profile.workers) {
      if (Object.hasOwn(workers, name)) throw new Error(`duplicate worker ${name} in sources`);
      workers[name] = {
        repos: [],
        workspaceAllowed: worker.workspaceAllowed === true || workspaceWorkers.includes(name),
        ...(worker.workerSelfPush ? { worker_push: true } : {}),
        ...(worker.maxConcurrent !== undefined ? { max_concurrent: worker.maxConcurrent } : {}),
        ...(worker.publish !== undefined ? { publish: worker.publish } : {}),
        ...(worker.unmediatedEffects !== undefined ? { unmediated_effects: worker.unmediatedEffects } : {}),
        ...(worker.autoImplementation ? { auto_implementation: true } : {}),
        ...(worker.adapter !== undefined ? { adapter: worker.adapter } : {}),
        ...(worker.finishHandoff ? { finish_handoff: {
          wait_ms: worker.finishHandoff.waitMs,
          // R-096: max_jobs is a declared route-width bound only when the source wrote it (workers.mjs parseFinishHandoff).
          ...(worker.finishHandoff.declaredMaxJobs !== undefined ? { max_jobs: worker.finishHandoff.declaredMaxJobs } : {}),
          ...(worker.finishHandoff.lease ? { lease: worker.finishHandoff.lease } : {}),
          ...(worker.finishHandoff.declaredIdleLeaseMs !== undefined ? { idle_lease_ms: worker.finishHandoff.declaredIdleLeaseMs } : {}),
          ...(worker.finishHandoff.onlyWhenEmpty ? { only_when_empty: true } : {}),
          ...(worker.finishHandoff.onPoll ? { on_poll: true } : {}),
        } } : {}),
        ...(worker.capabilities.size ? { capabilities: [...worker.capabilities] } : {}),
        ...(worker.guidance ? { guidance: worker.guidance } : {}),
        ...(worker.destination ? { destination: worker.destination } : {}),
      };
      grants.set(name, profile.repoPolicy(name).repos);
    }
  }
  for (const name of workspaceWorkers) if (!Object.hasOwn(workers, name)) throw new Error(`unknown workspace worker ${name}`);
  const value = { workers, default_execution: 'none' };
  parseWorkers(value, { builtin: true });
  const intent = reenrollmentIntent(sourceDbs, workers);
  const manifest = {
    schema_version: 1, authoritative: false, ...intent,
    required_actions: [
      'Pair and approve every connector in the new home; old connections and tokens are not valid here.',
      'Each connector must call events/subscribe again with its callback and a fresh signing key; callback paths and credentials were omitted.',
      'Review the new destination disclosure and approve its current destination_revision when submitting each new job; old approvals bind old jobs and connections.',
      ...(droppedLimitKeys.size ? [`Limits settings not carried over: ${[...droppedLimitKeys].sort().join(', ')}; re-apply them in the new home limits.json if still wanted.`] : []),
    ],
  };
  const parent = path.dirname(home);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  assertUnoccupied(home);
  const key = createHash('sha256').update(path.basename(home)).digest('hex');
  // Stable per destination, in the parent shared by cooperating importers. The kernel
  // releases the SQLite lock if the process dies; never unlink/recreate its inode.
  const release = acquirePrivateLock(path.join(parent, `.dalan-migrate-${key}.sqlite`), 'another worker migration is already running');
  const relativeConfig = path.join('.config', 'dalan');
  const workersFile = path.join(home, relativeConfig, 'workers.json');
  const manifestFile = path.join(home, relativeConfig, 'service-migration.json');
  const limitsFile = limits ? path.join(home, relativeConfig, 'limits.json') : null;
  let stage;
  try {
    assertUnoccupied(home);
    stage = fs.mkdtempSync(path.join(parent, '.dalan-migrate-stage-'));
    const config = path.join(stage, relativeConfig);
    const stagedWorkers = path.join(config, 'workers.json');
    fs.mkdirSync(config, { recursive: true, mode: 0o700 });
    if (limits) fs.writeFileSync(path.join(config, 'limits.json'), JSON.stringify(limits, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    fs.writeFileSync(stagedWorkers, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    for (const [name, repos] of grants) for (const repo of repos) updateWorkerRepoPolicy(stagedWorkers, name, 'allow', repo);
    fs.writeFileSync(path.join(config, 'service-migration.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    // Generic rename may replace an empty directory. The check plus the lock
    // excludes cooperating writers, not arbitrary processes writing the parent.
    assertUnoccupied(home);
    fs.renameSync(stage, home);
    stage = undefined;
  } finally {
    try { if (stage) fs.rmSync(stage, { recursive: true, force: true }); } finally { release(); }
  }
  return { home, workers_file: workersFile, migration_manifest: manifestFile, limits, limits_file: limitsFile,
    workers: [...grants].map(([worker, repos]) => ({ worker, repos, workspaceAllowed: workers[worker].workspaceAllowed })),
    default_execution: 'none', reenrollment_required: true, denied_repositories: deniedRepositories, dropped_settings: [...droppedLimitKeys].sort() };
}

export function migrationMain(args = process.argv.slice(4)) {
  let home;
  let json = false;
  const sources = [], sourceDbs = [], workspaceWorkers = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--json') { json = true; continue; }
    if (!['--home', '--source', '--source-db', '--workspace-worker'].includes(args[i]) || !args[i + 1] || args[i + 1].startsWith('--')) throw new Error(`invalid migration option ${args[i]}`);
    const option = args[i++];
    if (option === '--home') { if (home) throw new Error('duplicate --home'); home = args[i]; }
    else if (option === '--source') sources.push(args[i]);
    else if (option === '--source-db') sourceDbs.push(args[i]);
    else workspaceWorkers.push(args[i]);
  }
  const result = migrateWorkers({ home, sources, sourceDbs, workspaceWorkers });
  process.stdout.write(json ? JSON.stringify(result) + '\n' : `Created ${result.workers.length} workers in ${result.home}; execution defaults to none. Capacity limits: ${result.limits ? result.limits.max_claimed_outer_assignments : 'default (1; no limits file)'}. Re-enrol connectors, subscriptions and destination approvals using ${result.migration_manifest}. No sign-ins or jobs were copied.${result.denied_repositories.length ? ` Denied unaudited additions: ${result.denied_repositories.map(item => `${item.worker}: ${item.repos.join(', ')}`).join('; ')}.` : ''}\n`);
  return result;
}
