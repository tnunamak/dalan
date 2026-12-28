// A consumption receipt: the named consumer of a job took in its result. One row per job and consumer, so a replay changes
// nothing. It is not delivery evidence. Delivery (a destination's acknowledgment, the notification state) says a result
// reached a route; this says the consumer read it. Nothing here writes or reads those records.
import { isConsumerName, UNNAMED_LEGACY } from './consumer.mjs';
import { correctedSql } from './open-results.mjs';

// The read paths that can be a receipt. Anything else is a listing or a notice and records nothing.
export const RECEIPT_PATHS = Object.freeze(['get', 'wait', 'recover', 'steward-pass']);

// Returns true only on the open that adds the consumer column, so a one-time backfill can run then and never again.
export function migrateConsumption(db) {
  let added = false;
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignments'").get() &&
      !db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='consumer'").get()) {
    db.exec(`ALTER TABLE assignments ADD COLUMN consumer TEXT NOT NULL DEFAULT '${UNNAMED_LEGACY}'`); added = true;
  }
  // What the consumer will do with the result; null for a job admitted without one (contract version 1, or before actions).
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assignments'").get() &&
      !db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='action'").get()) db.exec('ALTER TABLE assignments ADD COLUMN action TEXT');
  db.exec(`CREATE TABLE IF NOT EXISTS consumption_receipts(
    request_id TEXT NOT NULL REFERENCES assignments(request_id), consumer TEXT NOT NULL, at TEXT NOT NULL,
    result_digest TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(request_id, consumer)) WITHOUT ROWID`);
  return added;
}

export const consumptionOf = (db, id) => db.prepare('SELECT consumer,at,result_digest,path FROM consumption_receipts WHERE request_id=? ORDER BY at').all(id);

const sentFrom = (db, id, thread) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='thread_returns'").get() &&
  !!db.prepare('SELECT 1 FROM thread_returns WHERE request_id=? AND thread_id=?').get(id, thread);

// Records the receipt when `readers` (the names the caller speaks as) include the job's stored consumer and the job has a
// result. Returns the receipt row that was newly recorded, or null.
export function recordReceipt(db, { id, readers, path, at, digest }) {
  if (!RECEIPT_PATHS.includes(path)) throw new Error(`unknown consumption path ${path}`);
  const row = db.prepare('SELECT consumer,status FROM assignments WHERE request_id=?').get(id);
  if (!row || row.status !== 'finished' || !isConsumerName(row.consumer)) return null;
  // The T3 thread that sent the job reads for it too: after a change of account the same thread is another agent session. The caller
  // has already proved the job's owner key, so this widens who counts as the reader, never who may read.
  if (!readers.includes(row.consumer) && !readers.some(name => name.startsWith('t3:') && sentFrom(db, id, name.slice(3)))) return null;
  const result_digest = digest();
  if (!result_digest) return null;
  const done = db.prepare('INSERT OR IGNORE INTO consumption_receipts(request_id,consumer,at,result_digest,path) VALUES(?,?,?,?,?)').run(id, row.consumer, at, result_digest, path);
  return done.changes === 1 ? { consumer: row.consumer, at, result_digest, path } : null;
}

// A result its consumer took in no longer owes its waiting notice. For a job that names a consumer only that consumer's
// receipt counts, so a read by anyone else (a `get`, a listing) leaves the notice owed. A job from before consumers existed
// (unnamed-legacy) keeps its old rule: the first owner read settles it (v3: legacy callers keep their negotiated behavior).
// The same statement runs at each receipt and, once, as a migration over notices left pending before this existed.
export const CONSUMED_REASON = 'result consumed';
const TAKEN_IN = `(EXISTS(SELECT 1 FROM consumption_receipts c JOIN assignments a ON a.request_id=c.request_id
    WHERE c.request_id=notifications.request_id AND c.consumer=a.consumer)
  OR (EXISTS(SELECT 1 FROM assignments a WHERE a.request_id=notifications.request_id AND a.consumer='${UNNAMED_LEGACY}')
    AND EXISTS(SELECT 1 FROM lifecycle_events l WHERE l.request_id=notifications.request_id AND l.type='consumed')))`;
export function settleConsumedWaitNotices(db, at, id = null) {
  return db.prepare(`UPDATE notifications SET state='delivered',last_error='',terminal_at=?,terminal_reason=?
    WHERE kind='wait' AND body IS NULL AND state IN ('pending','failed') AND ${TAKEN_IN}${id === null ? '' : ' AND request_id=?'}`)
    .run(...[at, CONSUMED_REASON, ...(id === null ? [] : [id])]).changes;
}

// Somebody decided this result. Until 0.9.142 Dalan filed a result as stale when nobody had; that filing settles nothing.
export const decidedSql = id => `EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=${id} AND NOT (d.decision='stale' AND d.via='sweep'))`;
// The same for counts, notices and storage. A job from before jobs named a reader (`a` is its row) keeps its filing: nobody waits for it.
export const settledSql = a => `EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=${a}.request_id AND (${a}.consumer='${UNNAMED_LEGACY}' OR NOT (d.decision='stale' AND d.via='sweep')))`;

// A recorded decision settles any held notice for that result, without fabricating a read or delivery receipt.
// Same terminal disposition as Store.retireHeld: retain the row and its reason. The startup pass is idempotent.
export function settleDecidedHeldNotices(db,id=null) {
  return db.prepare(`UPDATE notifications SET held_kind=NULL,state='suppressed',last_error='decision recorded'
    WHERE held_kind IS NOT NULL AND state IN ('pending','quiet')
      AND ${decidedSql('notifications.request_id')}${id===null?'':' AND request_id=?'}`)
    .run(...(id===null?[]:[id])).changes;
}

const consumerKind = name => name === UNNAMED_LEGACY ? 'unnamed-legacy' : name.split(':')[0];
// Finished results nobody has taken in, per consumer kind, with the oldest result's age. A count only, so a consumer that never
// reads shows up. A deleted job is left out whether or not it was read: its bytes are gone, so no reader can take it in. A corrected result is closed: the correction counts. `now` is epoch ms.
const unreceiptedRows = db => db.prepare(`SELECT a.consumer consumer, count(*) n, min(r.created_at) oldest FROM assignments a INDEXED BY assignments_status_consumer
    JOIN reports r INDEXED BY reports_when ON r.request_id=a.request_id
    WHERE a.status='finished' AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=a.request_id)
    AND NOT ${settledSql('a')}
    AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)
    AND NOT ${correctedSql('a.request_id')}
    GROUP BY a.consumer`).all();
const ageSeconds = (now, oldest) => { const age = Math.round((now - Date.parse(oldest)) / 1000); return Number.isFinite(age) ? Math.max(0, age) : 0; };
const perKind = (rows, now) => {
  const out = {};
  for (const row of rows) {
    const kind = consumerKind(row.consumer), age = ageSeconds(now, row.oldest);
    const have = out[kind] ??= { count: 0, oldest_age_seconds: 0 };
    have.count += row.n; have.oldest_age_seconds = Math.max(have.oldest_age_seconds, age);
  }
  return out;
};
export const unreceiptedResults = (db, now) => perKind(unreceiptedRows(db), now);

// The same unread results per named reader, so an owner can see whose results pile up and not only which kind. The readers with
// the most unread results come first; past UNREAD_BY_READER_LIMIT (a default chosen where v3 is silent) the rest are one total.
export const UNREAD_BY_READER_LIMIT = 10;
const byReader = (rows, now, limit) => {
  if (!Number.isInteger(limit) || limit < 0) throw new TypeError(`reader limit must be a whole number, not ${limit}`);
  const all = rows.map(row => ({ consumer: row.consumer, kind: consumerKind(row.consumer), count: row.n, oldest_age_seconds: ageSeconds(now, row.oldest) }))
    .sort((a, b) => b.count - a.count || b.oldest_age_seconds - a.oldest_age_seconds || a.consumer.localeCompare(b.consumer));
  const rest = all.slice(limit);
  return { readers: all.slice(0, limit), other: { readers: rest.length, count: rest.reduce((n, row) => n + row.count, 0) } };
};
export const unreceiptedByReader = (db, now, limit = UNREAD_BY_READER_LIMIT) => byReader(unreceiptedRows(db), now, limit);
// Results from before jobs named a reader, which Dalan filed when nobody decided them. Nobody waits for one, so they are a number apart.
const unreadWithoutReader = db => db.prepare(`SELECT count(*) n FROM decisions f CROSS JOIN assignments a ON a.request_id=f.request_id
    WHERE f.decision='stale' AND f.via='sweep' AND a.consumer='${UNNAMED_LEGACY}' AND a.status='finished'
      AND NOT EXISTS(SELECT 1 FROM decisions d WHERE d.request_id=f.request_id AND d.id>f.id)
      AND NOT EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=f.request_id AND e.type='consumed')
      AND NOT EXISTS(SELECT 1 FROM job_deletions j WHERE j.request_id=f.request_id)`).get().n;
// Both views from one scan of the finished results, for /status.
export function unreadStatus(db, now) {
  const rows = unreceiptedRows(db);
  return { unconsumed_results: perKind(rows, now), unconsumed_by_reader: byReader(rows, now, UNREAD_BY_READER_LIMIT), unread_without_reader: unreadWithoutReader(db) };
}
