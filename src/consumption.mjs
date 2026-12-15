// A consumption receipt: the named consumer of a job took in its result. One row per job and consumer, so a replay changes
// nothing. It is not delivery evidence. Delivery (a destination's acknowledgment, the notification state) says a result
// reached a route; this says the consumer read it. Nothing here writes or reads those records.
import { isConsumerName, UNNAMED_LEGACY } from './consumer.mjs';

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

// Records the receipt when `readers` (the names the caller speaks as) include the job's stored consumer and the job has a
// result. Returns the receipt row that was newly recorded, or null.
export function recordReceipt(db, { id, readers, path, at, digest }) {
  if (!RECEIPT_PATHS.includes(path)) throw new Error(`unknown consumption path ${path}`);
  const row = db.prepare('SELECT consumer,status FROM assignments WHERE request_id=?').get(id);
  if (!row || row.status !== 'finished' || !isConsumerName(row.consumer) || !readers.includes(row.consumer)) return null;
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

const consumerKind = name => name === UNNAMED_LEGACY ? 'unnamed-legacy' : name.split(':')[0];
// Finished results nobody has taken in, per consumer kind, with the oldest result's age. A count only, so a consumer that never
// reads shows up. `now` is epoch ms.
export function unreceiptedResults(db, now) {
  const rows = db.prepare(`SELECT a.consumer consumer, count(*) n, min(r.created_at) oldest FROM assignments a JOIN reports r USING(request_id)
    WHERE a.status='finished' AND NOT EXISTS(SELECT 1 FROM consumption_receipts c WHERE c.request_id=a.request_id AND c.consumer=a.consumer)
    GROUP BY a.consumer`).all();
  const out = {};
  for (const row of rows) {
    const kind = consumerKind(row.consumer), age = Math.max(0, Math.round((now - Date.parse(row.oldest)) / 1000));
    const have = out[kind] ??= { count: 0, oldest_age_seconds: 0 };
    have.count += row.n; have.oldest_age_seconds = Math.max(have.oldest_age_seconds, Number.isFinite(age) ? age : 0);
  }
  return out;
}
