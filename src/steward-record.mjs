// The steward's durable record: one row per action, written as an intent before the external effect and settled after it.
// A pass that dies between the two finds the intent and reads the remote state before it acts again. Nothing here talks to
// GitHub or the bridge.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { writeAtomic } from './as-files.mjs';
import { acquirePrivateLock } from './service-update-lock.mjs';
import { defaultPath } from './paths.mjs';
import { OWNER_DENIAL_CLASSIFICATION } from './owner-http-problems.mjs';

export const PASS_PERIOD_SECONDS = 300;
export const stewardDir = home => defaultPath(home, '.local/share/dot-bridge', 'steward');
export const sha256 = value => createHash('sha256').update(value).digest('hex');

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const info = fs.lstatSync(dir);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error(`steward directory ${dir} must be a real directory`);
  fs.chmodSync(dir, 0o700);
}

// Two passes never overlap: the lock is held by the kernel for the life of the process.
export function acquirePassLock(dir) {
  privateDir(dir);
  return acquirePrivateLock(path.join(dir, 'pass.lock'), 'another steward pass is running');
}

const SCHEMA = `CREATE TABLE IF NOT EXISTS actions(key TEXT PRIMARY KEY, object TEXT, action TEXT, input_sha TEXT,
  state TEXT CHECK(state IN ('intent','done','retry','terminal')), detail TEXT, payload TEXT, attempts INTEGER, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS pushed(repo TEXT, pr INTEGER, sha TEXT, PRIMARY KEY(repo,pr,sha));`;
const lstatOrNull = target => { try { return fs.lstatSync(target); } catch (error) { if (error.code === 'ENOENT') return null; throw error; } };

// A preview (`dryRun`) or a read (`readOnly`) of a home with no record yet reads an empty one in memory and creates no file. With a
// record, `readOnly` opens the file read-only: nothing can be written, not even by mistake. A dry run has its own in-memory copy.
// A read-only open refuses a symlinked directory or record, as the write path does, and treats a record with no tables as empty.
export function openRecord(dir, { now = () => new Date(), dryRun = false, readOnly = false } = {}) {
  const file = path.join(dir, 'steward.sqlite');
  let exists;
  if (readOnly) {
    const folder = lstatOrNull(dir);
    if (folder && (!folder.isDirectory() || folder.isSymbolicLink())) throw new Error(`steward directory ${dir} must be a real directory`);
    const record = folder ? lstatOrNull(file) : null;
    if (record && (!record.isFile() || record.isSymbolicLink())) throw new Error(`steward record ${file} must be a regular file`);
    exists = !!record;
  } else exists = fs.existsSync(file);
  let volatile = (dryRun || readOnly) && !exists;
  if (!volatile && !readOnly) privateDir(dir);
  let db = new DatabaseSync(volatile ? ':memory:' : file, readOnly && exists ? { readOnly: true } : {});
  if (readOnly && exists && db.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table' AND name IN ('actions','pushed')").get().n < 2) {
    db.close();
    db = new DatabaseSync(':memory:');
    volatile = true;
  }
  if (!volatile && !readOnly) fs.chmodSync(file, 0o600);
  if (readOnly && !volatile) db.exec('PRAGMA busy_timeout=5000;');
  else db.exec(`PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;${volatile ? '' : ' PRAGMA journal_mode=WAL;'} ${SCHEMA}`);
  if (!volatile && !readOnly) for (const suffix of ['-wal', '-shm']) try { fs.chmodSync(file + suffix, 0o600); } catch { /* not created yet */ }
  const stamp = () => now().toISOString();
  const get = key => db.prepare('SELECT * FROM actions WHERE key=?').get(key) ?? null;
  return {
    get,
    // Write the intent before the effect. A payload, once stored, is kept as first written: a retry resends those bytes. A row in
    // `retry` becomes an intent again and counts the attempt. So does a row still in `intent`: its earlier attempt never settled
    // (the pass died), and a loop of such deaths must reach the same caps as a loop of errors. A settled row stays as it is.
    // Carry the legacy scope charge time into the intent atomically, before changing its only timestamp.
    begin({ key, object, action, input, payload = null }) {
      const at = stamp();
      db.prepare(`INSERT INTO actions(key,object,action,input_sha,state,detail,payload,attempts,created_at,updated_at) VALUES(?,?,?,?,'intent',NULL,?,1,?,?)
        ON CONFLICT(key) DO UPDATE SET state='intent', attempts=attempts+1, payload=COALESCE(actions.payload, excluded.payload),
          detail=CASE WHEN actions.action='apply_fix' AND actions.state='retry' AND json_valid(actions.detail) THEN
            CASE WHEN json_extract(actions.detail,'$.reason')='steward_fix_scope_retry'
              AND json_type(actions.detail,'$.scope_retries')='integer' AND json_extract(actions.detail,'$.scope_retries')>0
              AND COALESCE(json_type(actions.detail,'$.scope_retry_at'),'null') NOT IN ('integer','real')
              THEN json_set(actions.detail,'$.scope_retry_at',CAST(round(unixepoch(actions.updated_at,'subsec')*1000) AS INTEGER))
              ELSE actions.detail END ELSE actions.detail END,
          updated_at=excluded.updated_at WHERE state IN ('retry','intent')`)
        .run(key, object, action, input === undefined ? null : sha256(input), payload, at, at);
      return get(key);
    },
    settle(key, state, detail = null, { resetAttempts = false } = {}) {
      // One statement: a stopped pass cannot leave a retry row carrying attempts its reason should not spend.
      const reset = resetAttempts ? ', attempts=0' : '';
      db.prepare(`UPDATE actions SET state=?, detail=?, updated_at=?${reset} WHERE key=?`).run(state, detail === null ? null : String(detail), stamp(), key);
    },
    // Observations the steward makes without an effect (a pull request's current state). Not an intent.
    note(key, object, action, detail) {
      const at = stamp();
      db.prepare(`INSERT INTO actions(key,object,action,state,detail,attempts,created_at,updated_at) VALUES(?,?,?,'done',?,0,?,?)
        ON CONFLICT(key) DO UPDATE SET detail=excluded.detail, updated_at=excluded.updated_at`).run(key, object, action, String(detail), at, at);
    },
    forget(key) { db.prepare('DELETE FROM actions WHERE key=?').run(key); },
    all: () => db.prepare('SELECT * FROM actions ORDER BY created_at, key').all(),
    byAction: (action, object) => object === undefined
      ? db.prepare('SELECT * FROM actions WHERE action=? ORDER BY created_at, key').all(action)
      : db.prepare('SELECT * FROM actions WHERE action=? AND object=? ORDER BY created_at, key').all(action, object),
    addPushed: (repo, pr, sha) => { db.prepare('INSERT OR IGNORE INTO pushed(repo,pr,sha) VALUES(?,?,?)').run(repo.toLowerCase(), pr, sha); },
    isPushed: (repo, pr, sha) => !!db.prepare('SELECT 1 FROM pushed WHERE repo=? AND pr=? AND sha=?').get(repo.toLowerCase(), pr, sha),
    pushedFor: (repo, pr) => db.prepare('SELECT sha FROM pushed WHERE repo=? AND pr=?').all(repo.toLowerCase(), pr).map(row => row.sha),
    // Jobs the steward never needs to fetch again: published or refused for good, or found unable to ever publish. An
    // `ineligible` note that depends on the policy (the repository was not published) counts only under the policy it was made under.
    settledPublishIds: (policySha, { legacyOwnerDenials, evidenceStillApplies = () => false } = {}) => {
      const ids = new Set();
      for (const row of db.prepare("SELECT key FROM actions WHERE key LIKE 'publish:%' AND state IN ('done','terminal')").all()) ids.add(row.key.slice('publish:'.length));
      const rows = db.prepare(`SELECT key, detail, json_extract(detail,'$.reason') reason, json_extract(detail,'$.policy') policy,
        json_extract(detail,'$.classification') classification FROM actions WHERE key LIKE 'ineligible:%'`).all();
      for (const { key, reason, policy, classification, detail } of rows) {
        const id = key.slice('ineligible:'.length);
        if (reason === 'owner_state_error: not_owned') {
          if (classification === OWNER_DENIAL_CLASSIFICATION) ids.add(id);
          else if (legacyOwnerDenials && !ids.has(id)) legacyOwnerDenials.add(id);
          else if (!legacyOwnerDenials && (policy == null || policy === policySha)) ids.add(id);
        } else if (!String(reason ?? '').startsWith('owner_state_error:') && (policy == null || policy === policySha || evidenceStillApplies(JSON.parse(detail)))) ids.add(id);
      }
      return ids;
    },
    stateCounts: () => Object.fromEntries(db.prepare("SELECT state, count(*) n FROM actions WHERE action NOT IN ('pr_state','no_pull_request') GROUP BY state").all().map(row => [row.state, row.n])),
    close() { db.close(); },
  };
}

// The summary the bridge and `dalan steward status` read. Written whole or not at all; a dry run never calls it.
export function writeLastPass(dir, summary) {
  privateDir(dir);
  const counts = { published: 0, fix_submitted: 0, fix_applied: 0, decided: 0, needs_owner: 0, waiting: 0, ...summary.counts };
  const body = { schema_version: 1, started_at: summary.started_at, finished_at: summary.finished_at, version: summary.version,
    policy_sha256: summary.policy_sha256, ok: summary.ok, period_seconds: PASS_PERIOD_SECONDS, counts, errors: summary.errors ?? [], refused: summary.refused ?? [] };
  writeAtomic(path.join(dir, 'last-pass.json'), JSON.stringify(body, null, 2) + '\n');
  return body;
}

export function readLastPass(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, 'last-pass.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
