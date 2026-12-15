// The witness checkpoint (docs/design/target-architecture-v3.md, W6.4 "Deprovision and disaster recovery"). A checkpoint is a small signed record of
// what the bridge database held when a copy was made: the issuer key generation, the schema, and a digest of the committed history. It is kept in a
// folder outside the bridge home (DALAN_WITNESS_DIR), signed with a key that lives only there, and chained to the checkpoint before it.
// A restore is allowed only when the copy matches the newest checkpoint exactly, so a stale copy, a copy from another issuer, or a copy made
// before newer history was committed is refused ("archive only") instead of becoming the current database.
//
// What the digest covers: assignments (id, payload hash, creation time, whether cancelled), claims and reports (the result receipts), and the W4
// settlement decisions: every settled or fault-isolated obligation and every admitted one (v3 W4.2 "Restore cannot replay settled decisions",
// Amendment 2 `RestoreResurrectsSettledRow`). An open envelope the bridge derived for an existing job (backfill, claim) is not history of its own.
// It does not cover grants and revocations kept in as.sqlite, owner receipts or artifacts; the docs say so.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readEnv } from './env.mjs';

const KEEP = 200;
// Where checkpoints live: DALAN_WITNESS_DIR, which should be on another disk or under another account to be a separate custody. The default is a
// folder beside the Dalan folders, outside every one of them, and is enough to refuse a stale or foreign copy but not to survive losing the disk.
export const witnessRootFor = home => readEnv('DALAN_WITNESS_DIR') || path.join(home, '.local/share/dalan-witness');
const TABLES = [
  ['assignments', ['request_id', 'payload_hash', 'created_at', 'cancelled_at IS NOT NULL'], 'request_id'],
  ['claims', ['claim_id', 'request_id'], 'claim_id'],
  ['reports', ['receipt_id', 'request_id', 'outcome'], 'receipt_id'],
  ['settlement_envelopes', ['seq', 'kind', 'obligation_id', 'state', 'outcome'], 'seq', "state<>'open' OR due_source='admission'"],
];
const refuse = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
// Every way a copy fails to prove it is the latest state is one refusal, `restore_unverified` (v3 Amendment 2: an in-place restore needs a valid
// witness that the copy is the latest state; otherwise it is refused or archived). `reason` names which proof was missing.
const unverifiedRestore = (reason, message) => Object.assign(new Error(`restore_unverified: ${reason}: ${message}`), { code: 'restore_unverified', reason });

// What a database file holds, read without changing it. `digest` changes if any covered row is added, removed or changed.
export function historyState(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const hash = createHash('sha256'), counts = {};
    let newest = null;
    for (const [table, columns, order, where] of TABLES) {
      counts[table] = 0;
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      for (const row of db.prepare(`SELECT ${columns.map((c, i) => `${c} AS c${i}`).join(',')} FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY ${order}`).iterate()) {
        hash.update(`${table}\x1f${columns.map((_, i) => String(row[`c${i}`])).join('\x1f')}\n`);
        counts[table] += 1;
        if (table === 'assignments' && (newest === null || row.c2 > newest)) newest = row.c2;
      }
    }
    return { schema: db.prepare('PRAGMA user_version').get().user_version, high_water: { ...counts, newest_created_at: newest }, history_digest: hash.digest('hex') };
  } finally { db.close(); }
}

// The issuer key generation: the id of the signing key the built-in authorization server uses now. Null when there is none to name.
export function issuerGeneration(configRoot) {
  if (!configRoot) return null;
  try { const kid = JSON.parse(fs.readFileSync(path.join(configRoot, 'as-jwks.json'), 'utf8')).signing_kid; return typeof kid === 'string' ? kid : null; } catch { return null; }
}

export const defaultWitnessRoot = dbFile => `${path.dirname(path.resolve(dbFile))}-witness`;
export const homeIdOf = dbFile => createHash('sha256').update(path.join(fs.realpathSync(path.dirname(path.resolve(dbFile))), path.basename(dbFile))).digest('hex').slice(0, 16);

const sha = text => createHash('sha256').update(text).digest('hex');
const sign = (key, record) => createHmac('sha256', key).update(JSON.stringify(record)).digest('base64');
const nameOf = generation => `checkpoint-${String(generation).padStart(10, '0')}.json`;
const listNames = dir => { try { return fs.readdirSync(dir).filter(name => /^checkpoint-\d{10}\.json$/.test(name)).sort(); } catch { return []; } };

function witnessKey(dir, create) {
  const file = path.join(dir, 'witness.key');
  if (!fs.existsSync(file)) {
    if (!create) return null;
    fs.writeFileSync(file, randomBytes(32), { flag: 'wx', mode: 0o600 });
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || fs.statSync(file).size !== 32) return null;
  return fs.readFileSync(file);
}

function readRecord(dir, name, key) {
  let text, parsed;
  try { text = fs.readFileSync(path.join(dir, name), 'utf8'); parsed = JSON.parse(text); } catch { return null; }
  const { mac, ...record } = parsed;
  if (typeof mac !== 'string') return null;
  const want = Buffer.from(sign(key, record)), have = Buffer.from(mac);
  if (want.length !== have.length || !timingSafeEqual(want, have) || nameOf(record.witness_generation) !== name) return null;
  return { record, text };
}

// The signed head: which checkpoint is the latest. The chain alone proves linkage, not that the tail is complete: deleting the newest
// checkpoint would leave the previous one looking newest. A separate signed record naming the latest generation and that checkpoint's
// sha survives deleting one checkpoint file. Written after the checkpoint (atomically, by rename): a crash between the two writes leaves
// the head naming the previous generation while a newer valid checkpoint exists, which latestWitness accepts (the checkpoint chains from
// the head's), so a crash never locks the owner out. No head at all is accepted only for a folder written before heads existed (0.9.83):
// every checkpoint written since carries the signed flag `head_required: true`, so a head-less folder holding any such checkpoint is
// refused (deleting the head and the newest checkpoint together cannot make an older one look latest), while a pure 0.9.83 folder
// restores as before and gains a head, and the flag, on the next writeWitness.
const HEAD = 'head.json';
function readHead(dir, key) {
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(path.join(dir, HEAD), 'utf8')); } catch (error) { return error.code === 'ENOENT' ? null : 'invalid'; }
  const { mac, ...record } = parsed ?? {};
  if (typeof mac !== 'string' || record.v !== 1 || !Number.isInteger(record.witness_generation) || typeof record.checkpoint_sha !== 'string') return 'invalid';
  const want = Buffer.from(sign(key, record)), have = Buffer.from(mac);
  return want.length === have.length && timingSafeEqual(want, have) ? record : 'invalid';
}
function writeHead(dir, key, record, checkpointText) {
  const head = { v: 1, home_id: record.home_id, witness_generation: record.witness_generation, checkpoint_sha: sha(checkpointText) };
  const file = path.join(dir, HEAD), temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, JSON.stringify({ ...head, mac: sign(key, head) }), { flag: 'wx', mode: 0o600 });
  const fd = fs.openSync(temp, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(temp, file);
  const dirFd = fs.openSync(dir, 'r'); try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
}
const repairHint = 'A fresh `dalan backup` while the live database is healthy writes a new checkpoint chained from the newest valid one; in the disaster case use `--archive`.';

// Write the next checkpoint for the home. `state` is `historyState` of the copy that was just made. Throws `witness_unavailable` when the
// folder cannot be used; the caller must then discard the copy, because a copy without a checkpoint could never be restored.
export function writeWitness(witnessRoot, homeId, { kind, state, issuer, copy }) {
  const dir = path.join(witnessRoot, homeId), temps = [];
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = witnessKey(dir, true);
    if (!key) throw new Error('the witness key is damaged or not mode 0600');
    const names = listNames(dir), last = names.length ? readRecord(dir, names.at(-1), key) : null;
    if (names.length && !last) throw new Error(`the newest checkpoint ${names.at(-1)} does not verify`);
    if (last && last.record.home_id !== homeId) throw new Error(`the newest checkpoint ${names.at(-1)} belongs to another home`);
    // The signed head names generations that no longer exist when the tail was deleted. A new checkpoint never reuses such a generation:
    // it continues after the head's and records `lost_through`, so the gap stays visible and two signed checkpoints never share a number.
    // A damaged head names nothing, so it is ignored here (and rewritten below).
    const head = readHead(dir, key), headGeneration = head && head !== 'invalid' && head.home_id === homeId ? head.witness_generation : 0;
    const lastGeneration = last?.record.witness_generation ?? 0;
    // Heal a head that lags the newest checkpoint (a crash between the two writes) before writing on, so two crashes in a row can never leave it two behind.
    temps.push(path.join(dir, `${HEAD}.tmp-${process.pid}`)); // removed in the catch, also when the heal below fails after creating it
    if (last && headGeneration && headGeneration < lastGeneration) writeHead(dir, key, last.record, last.text);
    const record = { v: 1, head_required: true, home_id: homeId, witness_generation: Math.max(lastGeneration, headGeneration) + 1, prev: last ? sha(last.text) : null, at: new Date().toISOString(), kind,
      schema: state.schema, issuer_generation: issuer, high_water: state.high_water, history_digest: state.history_digest, copy,
      ...(headGeneration > lastGeneration ? { lost_through: headGeneration } : {}) };
    const file = path.join(dir, nameOf(record.witness_generation)), temp = `${file}.tmp-${process.pid}`;
    temps.push(temp);
    fs.writeFileSync(temp, JSON.stringify({ ...record, mac: sign(key, record) }), { flag: 'wx', mode: 0o600 });
    const fd = fs.openSync(temp, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // link, not rename: a second writer that picked the same generation fails here instead of replacing the first one's checkpoint.
    fs.linkSync(temp, file);
    fs.unlinkSync(temp);
    const dirFd = fs.openSync(dir, 'r'); try { fs.fsyncSync(dirFd); } finally { fs.closeSync(dirFd); }
    writeHead(dir, key, record, fs.readFileSync(file, 'utf8'));
    for (const old of listNames(dir).slice(0, -KEEP)) fs.unlinkSync(path.join(dir, old));
    return record;
  } catch (error) {
    for (const leftover of temps) fs.rmSync(leftover, { force: true });
    throw refuse('witness_unavailable', `could not record the witness checkpoint in ${dir}: ${error.message}. Make ${witnessRoot} writable (set DALAN_WITNESS_DIR to move it), then try again.`);
  }
}

// The newest checkpoint, after checking its signature and its link to the one before it.
export function latestWitness(witnessRoot, homeId) {
  const dir = path.join(witnessRoot, homeId), names = listNames(dir);
  if (!names.length) throw unverifiedRestore('restore_witness_missing', `there is no witness checkpoint for this home in ${dir}. Without one Dalan cannot show that this copy is the latest state, so it is archive-only: nothing was changed. Open it read-only with \`dalan restore FILE --archive OUT\`, or take a new checkpoint with \`dalan backup\` while the database is healthy.`);
  const key = witnessKey(dir, false);
  const newest = key ? readRecord(dir, names.at(-1), key) : null;
  if (!newest) throw unverifiedRestore('restore_witness_invalid', `the newest witness checkpoint in ${dir} is missing its signing key, damaged or not signed by it; it is not trusted. Nothing was changed. ${repairHint}`);
  const generation = newest.record.witness_generation, lostThrough = newest.record.lost_through;
  if (newest.record.home_id !== homeId) throw unverifiedRestore('restore_witness_invalid', `the newest witness checkpoint in ${dir} belongs to another home; it is not trusted. Nothing was changed. ${repairHint}`);
  const head = readHead(dir, key);
  if (head === 'invalid' || (head && head.home_id !== homeId)) throw unverifiedRestore('restore_witness_invalid', `the signed head record in ${dir} is damaged or not signed by the witness key; which checkpoint is latest cannot be shown. Nothing was changed. ${repairHint}`);
  if (!head) {
    // No head: only a pure 0.9.83 folder is accepted. Any present checkpoint that verifies and carries `head_required` proves a head
    // existed, so its absence is a deletion, not an upgrade. A checkpoint that does not verify is damaged, not legacy.
    for (const name of names) {
      const present = readRecord(dir, name, key);
      if (!present) throw unverifiedRestore('restore_witness_invalid', `the witness checkpoint ${name} in ${dir} is damaged or not signed by the witness key, and there is no signed head record; which checkpoint is latest cannot be shown. Nothing was changed. ${repairHint}`);
      if (present.record.head_required) throw unverifiedRestore('restore_witness_invalid', `the signed head record is missing from ${dir}, though checkpoints written since the head was introduced exist there; which checkpoint is latest cannot be shown, so an older copy cannot be shown to be the latest state. Nothing was changed. ${repairHint}`);
    }
  }
  if (head && head.witness_generation > generation) throw unverifiedRestore('restore_witness_tail_missing', `the signed head in ${dir} names checkpoint generation ${head.witness_generation} as the latest, but the newest checkpoint present is generation ${generation}: the newest checkpoint has been removed or hidden, so an older copy cannot be shown to be the latest state. Nothing was changed. Open the copy read-only with \`dalan restore FILE --archive OUT\`, or take a fresh \`dalan backup\` while the database is healthy.`);
  if (head && head.witness_generation === generation && head.checkpoint_sha !== sha(newest.text)) throw unverifiedRestore('restore_witness_invalid', `the newest witness checkpoint in ${dir} is not the one the signed head names for generation ${head.witness_generation}; it is not trusted. Nothing was changed. ${repairHint}`);
  // A head BEHIND the newest checkpoint is accepted only for the one crash that explains it: the checkpoint was written and the head was not yet.
  // Then the head is exactly one generation behind and the checkpoint chains from it. Any other distance is an old head put back (or a rolled-back folder).
  if (head && head.witness_generation < generation && !((head.witness_generation === generation - 1 && head.checkpoint_sha === newest.record.prev) || (lostThrough === head.witness_generation && generation === head.witness_generation + 1))) {
    throw unverifiedRestore('restore_witness_invalid', `the signed head in ${dir} is older than the newest checkpoint by more than a crash can explain; which checkpoint is latest cannot be shown. Nothing was changed. ${repairHint}`);
  }
  // A checkpoint with a predecessor is trusted only with that predecessor present, because writing keeps far more than two. Only the first one has none,
  // and a checkpoint written after a deleted tail has none present either: it says so with `lost_through`.
  if (newest.record.prev === null) {
    if (generation !== 1 && lostThrough !== generation - 1) throw unverifiedRestore('restore_witness_invalid', `the witness checkpoints in ${dir} do not chain (the first one present is generation ${generation}); the newest is not trusted. Nothing was changed. ${repairHint}`);
  } else {
    const before = names.length > 1 ? readRecord(dir, names.at(-2), key) : null;
    const joined = before && sha(before.text) === newest.record.prev && (before.record.witness_generation + 1 === generation || (Number.isInteger(lostThrough) && lostThrough === generation - 1 && before.record.witness_generation <= lostThrough));
    if (!joined) throw unverifiedRestore('restore_witness_invalid', `the witness checkpoints in ${dir} do not chain (one is missing or changed); the newest is not trusted. Nothing was changed. ${repairHint}`);
  }
  return newest.record;
}

// Decide whether `candidate` (a `historyState`) may replace the live database. `live` is the live database's state, or null when it is gone
// or unreadable. Returns the checkpoint used, or throws `restore_unverified`; the files are never touched here.
// A checkpoint is taken only when a copy is made, so it cannot show that nothing was committed after it. Only the live database can: the copy is
// the latest state exactly when the live history equals it. With no readable live database nothing proves that, and v1 has no external witness
// that records every commit (deferred to W6 by v3 Amendment 2), so the copy is archive-only (v3 W6.4: verify against the exact retained Store).
export function checkRestore({ witnessRoot, homeId, candidate, issuer, live }) {
  const witness = latestWitness(witnessRoot, homeId);
  if (witness.issuer_generation !== issuer) throw unverifiedRestore('restore_issuer_mismatch', `this home's issuer key generation is ${issuer ?? 'none'}, but the checkpoint was taken at ${witness.issuer_generation ?? 'none'}. A copy from another issuer generation cannot carry the old authority forward. Nothing was changed.`);
  if (candidate.history_digest !== witness.history_digest) {
    throw unverifiedRestore('restore_witness_mismatch', `this copy is not the state the newest checkpoint (generation ${witness.witness_generation}, ${witness.at}) recorded: it holds ${candidate.high_water.assignments} jobs and the checkpoint ${witness.high_water.assignments}. A stale or foreign copy is archive-only, never the current database. Nothing was changed. Open it read-only with \`dalan restore FILE --archive OUT\`.`);
  }
  if (!live) {
    throw unverifiedRestore('live_state_unreadable', `the live database is missing or cannot be read, so nothing shows that no work was committed after this copy was made. Restoring it could bring back jobs or decisions that were already settled, which Dalan never does. Nothing was changed. Read the copy with \`dalan restore FILE --archive OUT\`, or repair the live database and keep working from it.`);
  }
  if (live.history_digest !== witness.history_digest) {
    throw unverifiedRestore('rollback_past_new_commit', `the live database holds history newer than this copy (${live.high_water.assignments} jobs, ${live.high_water.claims} claims, ${live.high_water.reports} reports, ${live.high_water.settlement_envelopes ?? 0} settlement records now; ${witness.high_water.assignments}, ${witness.high_water.claims}, ${witness.high_water.reports}, ${witness.high_water.settlement_envelopes ?? 0} in the copy). Going back would discard accepted rows or bring back settled ones, which Dalan never does. Nothing was changed. Keep the new version and repair forward, or read the old copy with \`dalan restore FILE --archive OUT\`.`);
  }
  return witness;
}
