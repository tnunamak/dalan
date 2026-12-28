// The witness checkpoint (docs/design/target-architecture-v3.md, W6.4 "Deprovision and disaster recovery"). A checkpoint is a small signed record of
// what the bridge database held when a copy was made: the issuer key generation, the schema, and digests of the committed history. It is kept in a
// folder outside the bridge home (DALAN_WITNESS_DIR, or the default beside the home, see witnessRootFor), signed with a key that lives only there, and
// chained to the checkpoint before it. A restore is allowed only when the copy matches the newest checkpoint exactly and the live database holds no
// accepted fact the copy lacks, so a stale copy, a copy from another issuer, or a copy made before newer history was committed is refused ("archive
// only") instead of becoming the current database.
//
// Two digests, versioned in the checkpoint (`digest_version`; a checkpoint without it is version 1):
// - `history_digest` (version 1, written since 0.9.83): assignments (id, payload hash, creation time, whether cancelled), claims and reports (receipt id,
//   outcome), and the W4 settlement decisions: every settled or fault-isolated obligation and every admitted one (v3 W4.2, Amendment 2
//   `RestoreResurrectsSettledRow`). It stays because its columns survive schema upgrades and older checkpoints and `dalan service update` use it.
// - `fact_digest` (versioned; v4 covers durable bridge_state rows): the full rows of every table in bridge.db except the named caches and counters in NOT_FACTS, so a revocation, a
//   decision, a deletion tombstone, an effect or publication record, an owner receipt or a report's text committed after the copy is seen (Amendment 2
//   item 5, Amendment 11 item 3). checkRestore compares the live database with the copy over it whatever the checkpoint's version.
// Neither covers as.sqlite (grants and revocations of the built-in authorization server) or files outside bridge.db; the docs say so.
import {witnessWriteOutcome} from './witness-write-outcome.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { readEnv } from './env.mjs';

const KEEP = 200;
// Where checkpoints live: DALAN_WITNESS_DIR, which should be on another disk or under another account to be a separate custody. The default is the
// folder `dalan-witness` beside the bridge home, never inside it (v3 line 797: "retained outside the candidate home"), so moving the home aside, a
// file-level copy of it, or an update rollback that puts back the home's saved `.local` never carries or rewinds the checkpoints. For the default
// service home (~/.local/share/dalan-service) that is the owner's ~/.local/share/dalan-witness; each home keeps its own subfolder (homeIdOf).
// Only a bridge whose home is the account's own home (an old hand-run setup) keeps it at ~/.local/share/dalan-witness, beside the data folder.
// It is enough to refuse a stale or foreign copy but not to survive losing the disk.
const IN_HOME = '.local/share/dalan-witness';
const passwdHome = () => { try { return path.resolve(os.userInfo().homedir); } catch { return null; } };
// Only a writer asks for `adopt`: reading a witness (a refusal message, a restore plan) never moves, copies or renames checkpoint folders, so a
// dry run changes nothing and two processes never race on the move. A reader finds checkpoints that are not adopted yet where they still are.
export function witnessRootFor(home, { adopt = false, dbFile = null } = {}) {
  const chosen = readEnv('DALAN_WITNESS_DIR');
  if (chosen) return chosen;
  const resolved = path.resolve(home), inHome = path.join(resolved, IN_HOME);
  if (resolved === passwdHome() || path.dirname(resolved) === resolved) return inHome;
  const parent = path.dirname(resolved), root = path.join(parent, 'dalan-witness');
  // A folder beside a home the owner cannot write to, or in a folder every account can write to (homes straight under /tmp would all share one),
  // is no custody: such a home keeps the in-home folder, which `witnessInsideHome` reports.
  if (!usableWitnessParent(parent, root)) return inHome;
  if (adopt) { adoptInHomeCheckpoints(resolved, root); return root; }
  if (dbFile !== null) {
    let id;
    try { id = homeIdOf(dbFile); }
    catch (error) {
      if (error.code === 'ENOENT') return root;
      throw error;
    }
    // Prefer the canonical entry whenever it exists, even if it later fails
    // witness validation. Only an absent entry can fall back to its legacy path.
    try { fs.lstatSync(path.join(root, id)); return root; }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    return fs.existsSync(path.join(inHome, id)) ? inHome : root;
  }
  return hasUnadoptedCheckpoints(inHome, root) ? inHome : root;
}
function usableWitnessParent(parent, root) {
  try {
    if (fs.statSync(parent).mode & 0o002) return false;
    fs.accessSync(fs.existsSync(root) ? root : parent, fs.constants.W_OK);
    return true;
  } catch { return false; }
}
function hasUnadoptedCheckpoints(old, root) {
  try { return fs.readdirSync(old).some(id => /^[0-9a-f]{16}$/.test(id) && !fs.existsSync(path.join(root, id))); } catch { return false; }
}
// Checkpoints that an earlier Dalan wrote inside the home move to the default folder the first time it is used, so an existing backup stays restorable.
// A home whose subfolder already exists there keeps that one; a move that fails leaves the old folder in place (its copies are then archive-only).
function adoptInHomeCheckpoints(home, root) {
  const old = path.join(home, IN_HOME);
  let ids;
  try { ids = fs.readdirSync(old); } catch { return; }
  for (const id of ids) {
    const from = path.join(old, id), to = path.join(root, id);
    try {
      if (!/^[0-9a-f]{16}$/.test(id) || fs.existsSync(to) || !fs.lstatSync(from).isDirectory()) continue;
      fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      try { fs.renameSync(from, to); }
      catch (error) { if (error.code !== 'EXDEV') throw error; fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true }); fs.rmSync(from, { recursive: true }); }
    } catch { /* left in place */ }
  }
}
// True when `root` is `home` or inside it: a witness there shares the home's custody (v3 line 797).
export const witnessInsideHome = (root, home) => { const rel = path.relative(path.resolve(home), path.resolve(root)); return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel)); };

const TABLES = [
  ['assignments', ['request_id', 'payload_hash', 'created_at', 'cancelled_at IS NOT NULL'], 'request_id'],
  ['claims', ['claim_id', 'request_id'], 'claim_id'],
  ['reports', ['receipt_id', 'request_id', 'outcome'], 'receipt_id'],
  ['settlement_envelopes', ['seq', 'kind', 'obligation_id', 'state', 'outcome'], 'seq', "state<>'open' OR due_source='admission'"],
];
export const DIGEST_VERSION = 4;
// Preserve historical v3 checkpoint verification. The current digest must also cover exact batch plans and settlements.
const NOT_FACTS_V3 = new Set(['bridge_state']);
// Exclude only known observation/retry bookkeeping; unknown keys are durable by default.
const VOLATILE_BRIDGE_STATE_PREFIXES = ['legacy_stranded_alert_retry:', 'dispatch_deadline_round_observations:', 'worker_declared_idle_v1:'];
const volatileBridgeState = key => typeof key === 'string' && (key === 'pickup_scan' || key.endsWith(':page_count') || VOLATILE_BRIDGE_STATE_PREFIXES.some(prefix => key.startsWith(prefix)));
// Version 2 leaves out only tables that hold no accepted fact: SQLite's own tables, virtual tables and their shadow tables (derived indexes), and the
// caches, counters, cursors, heartbeats and leases below, which the bridge rewrites while it runs or opens without anyone deciding anything. Changing
// this list changes what version 2 means: add a new version instead.
// Caches that came after version 4 was in use. A release from before them counts them as facts, so after a step back its checkpoints
// hold a digest with them (`fact_digest_earlier`: one for each group, with the tables of that group and of the later ones). It covers more, never less.
const LATER_CACHE_GROUPS = [['worker_pauses', 'worker_watch'], ['unread_counts', 'unread_turns']]; // since 0.9.128, since 0.9.142
const LATER_CACHES = LATER_CACHE_GROUPS.flat();
const NOT_FACTS = new Set([
  ...LATER_CACHES,
  'schema_migrations', 'subscription_storage_meta', 'tool_registry_meta', // schema and storage bookkeeping
  'settlement_service', 'settlement_clock', // the Store incarnation and clock anchors; a restore carries the live ones (w4-restore.mjs)
  'w1_service_counter', 'w1_scan', 'alert_cursors', 'w2_inbox_positions', // counters and read cursors
  'worker_calls', 'worker_response_meters', 'worker_activity', 'worker_modes', 'worker_sessions', 'transport_sessions', 'worker_starvation_intervals', // observed worker calls and connections
  'ordinary_rewake_capacity', 'w2_owner_presence', 'learned_limits', 'lifecycle_daily', // observed capacity and presence, learned limits, daily counts
]);
const refuse = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });
// Every way a copy fails to prove it is the latest state is one refusal, `restore_unverified` (v3 Amendment 2: an in-place restore needs a valid
// witness that the copy is the latest state; otherwise it is refused or archived). `reason` names which proof was missing.
const unverifiedRestore = (reason, message) => Object.assign(new Error(`restore_unverified: ${reason}: ${message}`), { code: 'restore_unverified', reason });

// A sha256 that takes many short pieces: it collects their bytes and passes them on in blocks. The digest is over the same bytes as one
// `update` for each piece, but a call for each value of each row is most of the time a digest over a long history takes.
const FEED_BLOCK = 64 * 1024;
class RowHash {
  #hash = createHash('sha256'); #block = Buffer.allocUnsafe(FEED_BLOCK); #used = 0;
  #flush() { if (this.#used) { this.#hash.update(this.#block.subarray(0, this.#used)); this.#used = 0; } }
  bytes(value) {
    if (value.length > FEED_BLOCK - this.#used) this.#flush();
    if (value.length > FEED_BLOCK) this.#hash.update(value);
    else { this.#block.set(value, this.#used); this.#used += value.length; }
    return this;
  }
  text(value) {
    const size = Buffer.byteLength(value);
    if (size > FEED_BLOCK - this.#used) this.#flush();
    if (size > FEED_BLOCK) this.#hash.update(value, 'utf8');
    else this.#used += this.#block.write(value, this.#used, 'utf8');
    return this;
  }
  hex() { this.#flush(); return this.#hash.digest('hex'); }
}
// One row: each value typed and length-prefixed, so no two different rows hash alike.
function feedRow(hashes, values) {
  let text = '';
  for (const value of values) {
    if (value === null || value === undefined) text += 'N;';
    else if (typeof value === 'string') text += `s${Buffer.byteLength(value)}:${value}`;
    else if (value instanceof Uint8Array) { for (const hash of hashes) hash.text(`${text}b${value.length}:`).bytes(value); text = ''; }
    else text += `${typeof value === 'bigint' ? 'i' : 'n'}${String(value)};`;
  }
  text += '\n';
  for (const hash of hashes) hash.text(text);
}
const quote = name => `"${name.replaceAll('"', '""')}"`;
// The tables of `db` that version 2 covers, each with its columns, sorted by name.
function factShape(db) {
  const shape = {};
  const tables = db.prepare("PRAGMA table_list").all().filter(row => row.schema === 'main' && row.type === 'table' && !row.name.startsWith('sqlite_') && !NOT_FACTS.has(row.name)).map(row => row.name).sort();
  for (const table of tables) shape[table] = db.prepare(`PRAGMA table_info(${quote(table)})`).all().map(column => column.name);
  return shape;
}
// The shortest order that gives the same rows in the same order as all columns: when the first columns are a unique key without NULL, the others
// never decide. SQLite then walks the key's index. An order over all columns writes every row of a big table to a temporary file first.
function rowOrder(db, table, columns, have) {
  const whole = { by: columns.map((_, i) => i + 1).join(','), from: quote(table) };
  if (columns.some(column => !have.has(column))) return whole;
  // A column with its own sort rule orders by that rule here, not by the index's.
  if (/\bcollate\b/i.test(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table)?.sql ?? '')) return whole;
  for (const index of db.prepare(`PRAGMA index_list(${quote(table)})`).all()) {
    if (!index.unique || index.partial) continue;
    const key = db.prepare(`PRAGMA index_xinfo(${quote(index.name)})`).all().filter(column => column.key);
    if (key.some((column, i) => column.name !== columns[i] || column.desc || column.coll !== 'BINARY')) continue;
    if (db.prepare(`SELECT 1 FROM ${quote(table)} WHERE ${key.map(column => `${quote(column.name)} IS NULL`).join(' OR ')} LIMIT 1`).get()) continue;
    return { by: key.map((_, i) => i + 1).join(','), from: `${quote(table)} INDEXED BY ${quote(index.name)}` };
  }
  return whole;
}
// The version 2 digest of `db` over `shape`: per table, its rows in full-row order. `shape` is the database's own, or the copy's when the live database
// is compared with a copy at another schema: a table or column the live database lacks reads as empty or NULL, and what only the live database has is not
// compared, because an upgrade adds tables and columns (see checkRestore).
function factDigest(db, shape) {
  const present = new Set(db.prepare("PRAGMA table_list").all().filter(row => row.schema === 'main' && row.type === 'table').map(row => row.name));
  const hash = createHash('sha256'), hashV2 = createHash('sha256'), hashV3 = createHash('sha256'), hashesEarlier = LATER_CACHE_GROUPS.map(() => createHash('sha256')), tables = {};
  const later = LATER_CACHES.filter(table => present.has(table) && !Object.hasOwn(shape, table))
    .map(table => [table, db.prepare(`PRAGMA table_info(${quote(table)})`).all().map(column => column.name)]);
  for (const [table, columns] of [...Object.entries(shape), ...later].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const prefix = `${table}\x1e${columns.join('\x1f')}\x1e`;
    const one = new RowHash().text(prefix);
    const keyIndex = table === 'bridge_state' ? columns.indexOf('key') : -1;
    const durable = keyIndex >= 0 ? new RowHash().text(prefix) : null;
    if (present.has(table) && columns.length) {
      const have = new Set(db.prepare(`PRAGMA table_info(${quote(table)})`).all().map(column => column.name));
      const select = columns.map(column => have.has(column) ? quote(column) : 'NULL').join(',');
      const order = rowOrder(db, table, columns, have);
      const statement = db.prepare(`SELECT ${select} FROM ${order.from} ORDER BY ${order.by}`);
      statement.setReturnArrays?.(true);
      for (const row of statement.iterate()) {
        const values = Array.isArray(row) ? row : Object.values(row);
        feedRow(durable && !volatileBridgeState(values[keyIndex]) ? [one, durable] : [one], values);
      }
    }
    const full = one.hex();
    const current = durable ? durable.hex() : full;
    const group = LATER_CACHE_GROUPS.findIndex(names => names.includes(table));
    hashesEarlier.forEach((earlier, since) => { if (group < 0 || group >= since) earlier.update(`${table}:${current}\n`); });
    if (later.some(([name]) => name === table)) continue;
    tables[table] = current;
    hash.update(`${table}:${tables[table]}\n`);
    hashV2.update(`${table}:${full}\n`);
    if (!NOT_FACTS_V3.has(table)) hashV3.update(`${table}:${full}\n`);
  }
  return { digest: hash.digest('hex'), digestV2: hashV2.digest('hex'), digestV3: hashV3.digest('hex'), digestEarlier: hashesEarlier.map(earlier => earlier.digest('hex')), tables };
}

// Local ledgers that can hold the only durable observation of an external
// effect. Empty/absent tables carry no evidence; a nonempty table is compared
// in its actual format, never projected into the older schema or exempted as
// a migration rewrite. This does not establish what a remote never reported.
const RETAINED_EFFECT_TABLES=['claim_command_receipts','outbound_a2a_bindings','outbound_a2a_cancellations','outbound_a2a_operations',
  'publication_observations','publication_operations','w2_effects','w2_host_acceptances','w2_host_receipts'];
function retainedEffectEvidence(db,shape) {
  const included=Object.fromEntries(RETAINED_EFFECT_TABLES.filter(table=>Object.hasOwn(shape,table)).map(table=>[table,shape[table]]));
  const {tables}=factDigest(db,included);
  return Object.fromEntries(Object.entries(included).map(([table,columns])=>[table,{
    nonempty:!!db.prepare(`SELECT 1 FROM ${quote(table)} LIMIT 1`).get(),
    shape:createHash('sha256').update(JSON.stringify(columns)).digest('hex'),facts:tables[table],
  }]));
}
// Null when the retained ledgers agree; otherwise the refusal code and the differing table names, so an operator
// stranded on the new release can judge which ledger moved instead of seeing only the code.
export function compareRetainedEffects(before,current) {
  const old=before?.retained_effects??{}, live=current?.retained_effects??{};
  const names=[...new Set([...Object.keys(old),...Object.keys(live)])].sort();
  const nonempty=table=>old[table]?.nonempty||live[table]?.nonempty;
  const incomparable=names.filter(table=>nonempty(table)&&(!old[table]||!live[table]||old[table].shape!==live[table].shape));
  if(incomparable.length)return {code:'retained_effect_evidence_incomparable',tables:incomparable};
  const changed=names.filter(table=>nonempty(table)&&old[table]?.facts!==live[table]?.facts);
  return changed.length?{code:'rollback_past_new_commit',tables:changed}:null;
}

// What a database file holds, read without changing it. `history_digest` (version 1) changes if any row it covers is added, removed or changed;
// `fact_digest` (version 2) if any row of a covered table is. With `shape` (another state's `fact_shape`) the version 2 digest is taken over that shape.
export function historyState(file, { shape = null } = {}) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const hash = new RowHash(), counts = {};
    let newest = null;
    for (const [table, columns, order, where] of TABLES) {
      counts[table] = 0;
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
      for (const row of db.prepare(`SELECT ${columns.map((c, i) => `${c} AS c${i}`).join(',')} FROM ${table}${where ? ` WHERE ${where}` : ''} ORDER BY ${order}`).iterate()) {
        hash.text(`${table}\x1f${columns.map((_, i) => String(row[`c${i}`])).join('\x1f')}\n`);
        counts[table] += 1;
        if (table === 'assignments' && (newest === null || row.c2 > newest)) newest = row.c2;
      }
    }
    const actualShape=factShape(db), factShapeUsed=shape??actualShape, facts=factDigest(db,factShapeUsed);
    return { schema: db.prepare('PRAGMA user_version').get().user_version, high_water: { ...counts, newest_created_at: newest }, history_digest: hash.hex(),
      digest_version: DIGEST_VERSION, fact_digest: facts.digest, fact_digest_v2: facts.digestV2, fact_digest_v3: facts.digestV3, fact_digest_earlier: facts.digestEarlier, fact_tables: facts.tables, fact_shape: factShapeUsed, retained_effects:retainedEffectEvidence(db,actualShape) };
  } finally { db.close(); }
}

// The issuer key generation: the id of the signing key the built-in authorization server uses now. Null when there is none to name.
export function issuerGeneration(configRoot) {
  if (!configRoot) return null;
  try { const kid = JSON.parse(fs.readFileSync(path.join(configRoot, 'as-jwks.json'), 'utf8')).signing_kid; return typeof kid === 'string' ? kid : null; } catch { return null; }
}

// The witness root for a database file opened without one (a Store with no `upgradeSnapshot`, a backup or restore called without `witnessRoot`):
// the same root as witnessRootFor for the bridge home that holds it, so every writer and `dalan restore` use one folder. A database in a home's data
// folder (<home>/.local/share/dalan or dot-bridge) belongs to that home; any other database file's folder counts as its home.
export function defaultWitnessRoot(dbFile, options) {
  const dir = path.dirname(path.resolve(dbFile)), share = path.dirname(dir);
  const inHome = ['dalan', 'dot-bridge'].includes(path.basename(dir)) && path.basename(share) === 'share' && path.basename(path.dirname(share)) === '.local';
  return witnessRootFor(inHome ? path.dirname(path.dirname(share)) : dir, { ...options, dbFile });
}
export const homeIdOf = dbFile => createHash('sha256').update(path.join(fs.realpathSync(path.dirname(path.resolve(dbFile))), path.basename(dbFile))).digest('hex').slice(0, 16);

const sha = text => createHash('sha256').update(text).digest('hex');
const sign = (key, record) => createHmac('sha256', key).update(JSON.stringify(record)).digest('base64');
const nameOf = generation => `checkpoint-${String(generation).padStart(10, '0')}.json`;
function listNames(dir,{allowMissing=false}={}) {
  try {
    return fs.readdirSync(dir).filter(name => /^checkpoint-\d{10}\.json$/.test(name)).sort();
  } catch(error) {
    if(allowMissing&&error.code==='ENOENT') {
      // Readdir can also say ENOENT for an existing but dangling directory
      // entry or a concurrent change. Only a missing entry is absence.
      try { fs.lstatSync(dir); }
      catch(missing) { if(missing.code==='ENOENT')return []; }
    }
    throw error;
  }
}

function witnessKey(dir, create) {
  const file = path.join(dir, 'witness.key');
  if (!fs.existsSync(file)) {
    if (!create) return null;
    // Published whole: a stop while it is written must not leave a short key, which no later backup could use or replace.
    const temp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      fs.writeFileSync(temp, randomBytes(32), { flag: 'wx', mode: 0o600 });
      const fd = fs.openSync(temp, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
      fs.linkSync(temp, file);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error; // another backup published its key first: use that one
    } finally { fs.rmSync(temp, { force: true }); }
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
// folder cannot be used before a link, or witness_checkpoint_unconfirmed when its exact copy must be kept for reconciliation.
export function writeWitness(witnessRoot, homeId, { kind, state, issuer, copy }) {
  const dir = path.join(witnessRoot, homeId), temps = [];
  let names,key,file,temp;
  return witnessWriteOutcome({where:dir,root:witnessRoot,prepare:()=>{
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Enumerate before creating a key, repairing the head or writing any checkpoint.
    names = listNames(dir);
    key = witnessKey(dir, true);
    if (!key) throw new Error('the witness key is damaged or not mode 0600');
    const last = names.length ? readRecord(dir, names.at(-1), key) : null;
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
      schema: state.schema, issuer_generation: issuer, high_water: state.high_water, history_digest: state.history_digest, digest_version: state.digest_version, fact_digest: state.fact_digest, copy,
      ...(headGeneration > lastGeneration ? { lost_through: headGeneration } : {}) };
    file=path.join(dir,nameOf(record.witness_generation));
    temp=`${file}.tmp-${process.pid}`;
    temps.push(temp);
    fs.writeFileSync(temp, JSON.stringify({ ...record, mac: sign(key, record) }), { flag: 'wx', mode: 0o600 });
    const fd = fs.openSync(temp, 'r'); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    return record;
  },link:()=>fs.linkSync(temp,file),secure:record=>{
    fs.unlinkSync(temp);
    const dirFd=fs.openSync(dir,'r');try{fs.fsyncSync(dirFd);}finally{fs.closeSync(dirFd);}
    writeHead(dir,key,record,fs.readFileSync(file,'utf8'));
  },prune:()=>{
    for(const old of names.slice(0,Math.max(0,names.length+1-KEEP)))fs.unlinkSync(path.join(dir,old));
  },cleanup:()=>{
    const failures=[];
    for(const leftover of temps)try{fs.rmSync(leftover,{force:true});}catch(error){failures.push(error);}
    if(failures.length)throw new AggregateError(failures);
  }});
}

// The newest checkpoint, after checking its signature and its link to the one before it.
export function latestWitness(witnessRoot, homeId) {
  const dir = path.join(witnessRoot, homeId);
  let names;
  try { names=listNames(dir,{allowMissing:true}); }
  catch { throw unverifiedRestore('restore_witness_unavailable',
    `the witness checkpoints in ${dir} cannot be enumerated; which state is latest cannot be shown. Nothing was changed. Check access to the witness directory and try again.`); }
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
      if (present.record.head_required) throw Object.assign(unverifiedRestore('restore_witness_invalid', `the signed head record is missing from ${dir}, though checkpoints written since the head was introduced exist there; which checkpoint is latest cannot be shown, so an older copy cannot be shown to be the latest state. Nothing was changed. ${repairHint}`),
        // Either a stop before the first head was written, or later records deleted with the head. Never enough to restore from;
        // the next backup continues from the newest record and writes a head.
        { headMissing: true });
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

// Names and digests signed for this home. Retention never assumes that a
// string which looks like a backup name was written by Dalan.
export function witnessedBackupCopies(witnessRoot,homeId) {
  latestWitness(witnessRoot,homeId);
  const dir=path.join(witnessRoot,homeId),key=witnessKey(dir,false);
  const copies=new Map();
  for(const name of listNames(dir)) {
    const row=key&&readRecord(dir,name,key)?.record;
    if(row?.home_id===homeId&&typeof row.copy==='string'&&(row.kind==='backup'||row.kind==='pre-upgrade'))
      copies.set(row.copy,row);
  }
  return copies;
}

// Reconcile a possibly-linked exact basename before managed staging discards
// it. An incomplete/unreadable checkpoint inventory is not proof of absence.
export function backupCheckpointPresence(witnessRoot,homeId,copy) {
  const dir=path.join(witnessRoot,homeId);
  try {
    const names=listNames(dir,{allowMissing:true});
    if(names.length===0)return fs.lstatSync(path.join(dir,HEAD),{throwIfNoEntry:false})?'unknown':'absent';
    latestWitness(witnessRoot,homeId);
    const key=witnessKey(dir,false);
    if(!key)return 'unknown';
    let found=false;
    for(const name of names) {
      const row=readRecord(dir,name,key)?.record;
      if(!row||row.home_id!==homeId)return 'unknown';
      if(row.copy===copy)found=true;
    }
    return found?'present':'absent';
  } catch {return 'unknown';}
}

// The freshness monitor measures the last witnessed backup, not the last
// pre-upgrade copy. Start at the existing verified head and follow only
// exact signed links in the retained window; a missing link proves nothing.
export function latestBackupWitness(witnessRoot, homeId) {
  let record = latestWitness(witnessRoot, homeId);
  if (record.kind === 'backup') return record;
  const dir = path.join(witnessRoot, homeId), key = witnessKey(dir, false);
  if (!key) return null;
  for (let depth = 1; depth < KEEP && record.prev !== null && record.witness_generation > 1; depth++) {
    const prior = readRecord(dir, nameOf(record.witness_generation - 1), key);
    if (!prior || prior.record.home_id !== homeId || sha(prior.text) !== record.prev) return null;
    record = prior.record;
    if (record.kind === 'backup') return record;
  }
  return null;
}

// Does a version 4 checkpoint name exactly the facts of this copy, by today's list or by one from before a group of LATER_CACHES?
const sameFacts=(witness,candidate)=>typeof witness.fact_digest==='string'&&(witness.fact_digest===candidate.fact_digest||candidate.fact_digest_earlier?.includes(witness.fact_digest));

// Admission certifies a retained recovery point, never permission to replace
// the live Store. Its authenticated checkpoint records the newer-work boundary.
export function checkAdmissionSnapshot({witnessRoot,homeId,candidate,issuer,live,now,createdAt}) {
  const witness=latestBackupWitness(witnessRoot,homeId);
  const maximumAge=24*60*60*1000, sealedAt=Date.parse(createdAt), witnessedAt=Date.parse(witness?.at);
  const fresh=at=>Number.isFinite(at)&&Number.isFinite(now)&&at<=now&&now-at<=maximumAge;
  const boundary=candidate.high_water, later=live?.high_water;
  if(!witness||!fresh(sealedAt)||!fresh(witnessedAt)||witness.issuer_generation!==issuer||
     candidate.schema!==live?.schema||candidate.schema!==witness.schema||
     witness.digest_version!==candidate.digest_version||witness.history_digest!==candidate.history_digest||
     !sameFacts(witness,candidate)||!later)
    throw unverifiedRestore('admission_snapshot_unverified','No current-schema, recent, exact recovery point matches its recorded checkpoint.');
  for(const table of ['assignments','claims','reports']) {
    if(!Number.isSafeInteger(boundary?.[table])||!Number.isSafeInteger(later[table])||
       boundary[table]!==witness.high_water?.[table]||later[table]<boundary[table])
      throw unverifiedRestore('admission_boundary_unverified','The saved Store boundary could not be matched to the serving Store.');
  }
  if(boundary.newest_created_at!==witness.high_water?.newest_created_at||
     (boundary.newest_created_at!==null&&(!later.newest_created_at||later.newest_created_at<boundary.newest_created_at)))
    throw unverifiedRestore('admission_boundary_unverified','The saved Store boundary could not be matched to the serving Store.');
  return witness;
}

// Decide whether `candidate` (a `historyState`) may replace the live database. `live` is the live database's state taken over the candidate's
// `fact_shape` (historyState(file, { shape })), or null when it is gone or unreadable. Returns the checkpoint used, or throws `restore_unverified`;
// the files are never touched here.
// A checkpoint is taken only when a copy is made, so it cannot show that nothing was committed after it. Only the live database can: the copy is
// the latest state exactly when the live history equals it. With no readable live database nothing proves that, and v1 has no external witness
// that records every commit (deferred to W6 by v3 Amendment 2), so the copy is archive-only (v3 W6.4: verify against the exact retained Store).
// The live database is compared with the copy over every covered table (version 2) whatever version the checkpoint has, so an old checkpoint
// still cannot let a restore bring back a revoked relationship or a deleted result, or drop a decision, effect or publication record.
// The retained effect ledgers are compared separately in their actual shape, not the older copy's projection.
export function checkRestore({ witnessRoot, homeId, candidate, issuer, live }) {
  const witness = latestWitness(witnessRoot, homeId);
  const version = witness.digest_version ?? 1;
  if (witness.issuer_generation !== issuer) throw unverifiedRestore('restore_issuer_mismatch', `this home's issuer key generation is ${issuer ?? 'none'}, but the checkpoint was taken at ${witness.issuer_generation ?? 'none'}. A copy from another issuer generation cannot carry the old authority forward. Nothing was changed.`);
  if (![1,2,3,DIGEST_VERSION].includes(version)) throw unverifiedRestore('restore_witness_invalid', 'the checkpoint uses an unsupported digest version. Nothing was changed.');
  const factsMatch = version === 2 ? candidate.fact_digest_v2 === witness.fact_digest : version === 3 ? candidate.fact_digest_v3 === witness.fact_digest : sameFacts(witness, candidate);
  if (candidate.history_digest !== witness.history_digest || (version >= 2 && !factsMatch)) {
    throw unverifiedRestore('restore_witness_mismatch', `this copy is not the state the newest checkpoint (generation ${witness.witness_generation}, ${witness.at}) recorded: it holds ${candidate.high_water.assignments} jobs and the checkpoint ${witness.high_water.assignments}. A stale or foreign copy is archive-only, never the current database. Nothing was changed. Open it read-only with \`dalan restore FILE --archive OUT\`.`);
  }
  if (!live) {
    throw unverifiedRestore('live_state_unreadable', `the live database is missing or cannot be read, so nothing shows that no work was committed after this copy was made. Restoring it could bring back jobs or decisions that were already settled, which Dalan never does. Nothing was changed. Read the copy with \`dalan restore FILE --archive OUT\`, or repair the live database and keep working from it.`);
  }
  if (live.history_digest !== witness.history_digest) {
    throw unverifiedRestore('rollback_past_new_commit', `the live database holds history newer than this copy (${live.high_water.assignments} jobs, ${live.high_water.claims} claims, ${live.high_water.reports} reports, ${live.high_water.settlement_envelopes ?? 0} settlement records now; ${witness.high_water.assignments}, ${witness.high_water.claims}, ${witness.high_water.reports}, ${witness.high_water.settlement_envelopes ?? 0} in the copy). Going back would discard accepted rows or bring back settled ones, which Dalan never does. Nothing was changed. Keep the new version and repair forward, or read the old copy with \`dalan restore FILE --archive OUT\`.`);
  }
  const effectRefusal=compareRetainedEffects(candidate,live);
  if(effectRefusal?.code==='retained_effect_evidence_incomparable')
    throw Object.assign(unverifiedRestore(effectRefusal.code, `Local effect evidence cannot be compared to this copy (differing table(s): ${effectRefusal.tables.join(', ')}). Missing or unrecognized evidence does not prove that an effect did not happen. Nothing was changed.`), { tables: effectRefusal.tables });
  if (typeof live.fact_digest !== 'string' || live.fact_digest !== candidate.fact_digest) {
    const changed = Object.keys(candidate.fact_tables ?? {}).filter(table => live.fact_tables?.[table] !== candidate.fact_tables[table]);
    throw unverifiedRestore('rollback_past_new_commit', `the live database holds records that differ from this copy${changed.length ? ` (${changed.slice(0, 8).join(', ')}${changed.length > 8 ? `, and ${changed.length - 8} more` : ''})` : ''}: decisions, revocations, deletions, effects or results were committed after it was made. Going back would discard them or bring back what was revoked or deleted, which Dalan never does. Nothing was changed. Keep the new version and repair forward, or read the old copy with \`dalan restore FILE --archive OUT\`.`);
  }
  if(effectRefusal)
    throw Object.assign(unverifiedRestore(effectRefusal.code, `The retained local effect evidence differs from the copy (differing table(s): ${effectRefusal.tables.join(', ')}). Nothing was changed.`), { tables: effectRefusal.tables });
  return witness;
}
