import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { defaultPath } from './paths.mjs';
import { historyState } from './restore-witness.mjs';
import { readOwnerKey } from './upgrade-snapshot.mjs';

const TIMEOUT_MS = 120_000;

// Runs inside the candidate's own node process: open the copy with the candidate's Store (which migrates it), then check it.
const CHILD = `
import { pathToFileURL } from 'node:url';
const { Store } = await import(pathToFileURL(process.argv[1]).href);
const [copy, config, witness] = process.argv.slice(2);
const store = new Store(copy, { upgradeSnapshot: { configDir: config, witnessDir: witness } });
const check = store.db.prepare('PRAGMA integrity_check').get().integrity_check;
const schema = store.db.prepare('PRAGMA user_version').get().user_version;
store.db.close();
process.stdout.write(JSON.stringify({ schema_to: schema, integrity: check }));
process.exit(0);
`;

const userVersion = file => { const db = new DatabaseSync(file, { readOnly: true }); try { return db.prepare('PRAGMA user_version').get().user_version; } finally { db.close(); } };

// The candidate must never read or write the owner's real home: its home is the rehearsal folder, so os.homedir() and XDG paths
// resolve inside it. The copy sits outside the default database location, so the default-home migration guard does not apply.
const privateHome = dir => ({ HOME: dir, XDG_CONFIG_HOME: path.join(dir, 'config'), XDG_DATA_HOME: path.join(dir, 'data'), XDG_STATE_HOME: path.join(dir, 'state'), XDG_CACHE_HOME: path.join(dir, 'cache') });

// What the owner needs from the child's stderr is the error line (which table, which step), not the tail of a stack trace that starts after it:
// keep everything before the first stack frame, and fall back to the tail of the output when there is no frame.
function childFailure(stderr) {
  const text = String(stderr).trim();
  const frame = text.search(/\n\s+at /);
  return (frame > 0 ? text.slice(0, frame).trim() : text).slice(-600);
}

function runChild(node, args, timeout, dir) {
  return new Promise((resolve, reject) => {
    execFile(node, ['--input-type=module', '-e', CHILD, ...args], { timeout, killSignal: 'SIGKILL', maxBuffer: 1 << 20, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', NODE_ENV: 'production', ...privateHome(dir) } },
      (error, stdout, stderr) => error ? reject(new Error(`the candidate could not open a copy of your database: ${childFailure(stderr || error.message)}`)) : resolve(stdout));
  });
}

// What the candidate's open of a database (its migrations and anything its Store writes when it opens) does to the rows the rollback guard
// compares (M-506). `before` is historyState of the copy before the candidate opened it, `after` historyState of the same copy afterwards, taken
// over before.fact_shape. rewritten_tables names every fact table whose rows the open changed, so a later rollback does not read those changes as
// owner facts; history_changed says the version-1 history digest moved (a migration rewrote a value it covers), and counts_changed that the row
// counts it keeps moved as well.
export function migrationEffect(before, after) {
  const rewritten_tables = Object.keys(before.fact_shape).filter(table => before.fact_tables[table] !== after.fact_tables[table]).sort();
  const counts = state => Object.entries(state.high_water).filter(([, n]) => typeof n === 'number');
  const counts_changed = counts(before).some(([table, n]) => after.high_water[table] !== n);
  return { history_changed: before.history_digest !== after.history_digest, counts_changed, rewritten_tables };
}

// Offline migration rehearsal. Copies the live database with VACUUM INTO into a private folder under the home's update-backup/,
// has the candidate package migrate and check that copy, then deletes it. The live database and its folder are only read.
// Returns null when there is no database to rehearse on; otherwise { schema_from, schema_to, ok: true, migration_ms, migrated }, or throws.
// `migrated` is the migrationEffect of the candidate's open on the copy, so a rollback can compare the live database with the saved copy taken
// after the old service stopped without counting the migration's own rewrites as new owner facts (M-506). It is best effort: without it the
// rollback keeps its version-1 decision. The copy itself is never the reference: it is taken before the drain and the stop, so the old service
// may still commit rows after it.
export async function rehearseMigration({ home, candidate, node = process.execPath, timeout = TIMEOUT_MS }) {
  const dataDir = defaultPath(home, '.local/share/dot-bridge');
  const live = path.join(dataDir, 'bridge.db');
  if (!fs.existsSync(live)) return null;
  if (!fs.existsSync(path.join(candidate, 'src/store.mjs'))) throw new Error('the candidate package has no database migration entry (src/store.mjs), so its migration cannot be rehearsed');
  const sourceVersion=userVersion(live);
  const liveKey=sourceVersion>=52||fs.existsSync(`${live}.secrets/storage.key`)?readOwnerKey(live):null;
  const backup = path.join(home, 'update-backup');
  fs.mkdirSync(backup, { recursive: true, mode: 0o700 });
  const dir = path.join(backup, `rehearsal-${randomBytes(6).toString('hex')}`);
  fs.mkdirSync(dir, { mode: 0o700 });
  try {
    const copy = path.join(dir, 'bridge.db');
    const source = new DatabaseSync(live, { readOnly: true });
    try { source.exec('PRAGMA busy_timeout=30000'); source.prepare('VACUUM INTO ?').run(copy); } finally { source.close(); }
    fs.chmodSync(copy, 0o600);
    // The Store reads the storage key from <db>.secrets; the copy gets its own private copy of that key.
    const copySecrets=`${copy}.secrets`;
    if(liveKey){
      fs.mkdirSync(copySecrets,{mode:0o700});
      fs.writeFileSync(path.join(copySecrets,'storage.key'),liveKey,{mode:0o600,flag:'wx'});
    }
    for (const sub of ['config', 'witness']) fs.mkdirSync(path.join(dir, sub), { mode: 0o700 });
    const schema_from = userVersion(copy);
    if(schema_from!==sourceVersion)throw new Error('the Store schema changed during rehearsal; no update was selected');
    let premigration;
    try { premigration = historyState(copy); } catch { /* version-1 fallback */ }
    // The time the candidate took to open and migrate the copy: the switch gives the live start at least this long (MIGRATION_HEALTH_FACTOR).
    const started = performance.now();
    const out = JSON.parse(await runChild(node, [path.join(candidate, 'src/store.mjs'), copy, path.join(dir, 'config'), path.join(dir, 'witness')], timeout, dir));
    const migration_ms = Math.max(0, Math.round(performance.now() - started));
    if (out.integrity !== 'ok') throw new Error(`the migrated copy failed its integrity check (${String(out.integrity).slice(0, 200)})`);
    if (!Number.isInteger(out.schema_to)) throw new Error('the candidate did not report a schema version');
    let migrated;
    try { if (premigration) migrated = migrationEffect(premigration, historyState(copy, { shape: premigration.fact_shape })); } catch { /* version-1 fallback */ }
    return { schema_from, schema_to: out.schema_to, ok: true, migration_ms, ...(migrated ? { migrated } : {}) };
  } finally { liveKey?.fill(0);fs.rmSync(dir, { recursive: true, force: true }); }
}

// A crash during a rehearsal leaves its copy of the database and storage key behind. The caller holds the update lock,
// so no rehearsal is running: every rehearsal-* folder under update-backup/ is stale. The saved copy (snapshot) is left alone.
export function removeStaleRehearsals(home) {
  const backup = path.join(home, 'update-backup');
  let names;
  try { names = fs.readdirSync(backup); } catch { return 0; }
  let removed = 0;
  for (const name of names) {
    if (!/^rehearsal-[0-9a-f]+$/.test(name)) continue;
    try { fs.rmSync(path.join(backup, name), { recursive: true, force: true }); removed++; } catch { /* retried at the next update */ }
  }
  return removed;
}

// What the old bridge already holds as unresolved, which stays fenced across the cutover: notifications whose delivery is uncertain.
// Read-only and best effort; an unreadable database gives null and never blocks an update.
export function carriedUncertain(home) {
  const live = path.join(defaultPath(home, '.local/share/dot-bridge'), 'bridge.db');
  if (!fs.existsSync(live)) return null;
  let db;
  try {
    db = new DatabaseSync(live, { readOnly: true });
    db.exec('PRAGMA busy_timeout=5000');
    const count = state => db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE state = ?').get(state).n;
    return { uncertain_deliveries: count('uncertain'), uncertain_deliveries_terminal: count('uncertain_terminal') };
  } catch { return null; } finally { try { db?.close(); } catch { /* nothing to close */ } }
}
