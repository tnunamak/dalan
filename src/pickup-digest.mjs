// Retired pickup digest receipts and notice evidence. Kept for migration and status, not a delivery path.

const DAY_MS = 86_400_000;
const AUDIENCE='owner', FAMILY='pickup';

export function migratePickupDigest(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS pickup_digest (
      worker TEXT NOT NULL,
      stage TEXT NOT NULL,
      last_paged_at TEXT,
      PRIMARY KEY(worker,stage)
    );
    CREATE TABLE IF NOT EXISTS pickup_digest_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      worker TEXT NOT NULL,
      stage TEXT NOT NULL,
      created_at TEXT NOT NULL,
      members TEXT NOT NULL,
      text TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('pending','sent','uncertain','abandoned')),
      disposition TEXT,
      settled_at TEXT
    );
    CREATE INDEX IF NOT EXISTS pickup_digest_attempts_pending ON pickup_digest_attempts(worker,stage) WHERE state='pending';
    CREATE INDEX IF NOT EXISTS pickup_notice_unsent ON pickup_notice_episodes(stage,pickup_id) WHERE alerted_at IS NULL AND closed_at IS NULL;`);
}

// What a settled owner-attention result means for one attempt key.
//   sent       the page was accepted (a replay of an accepted key included).
//   uncertain  the page may have been delivered: mark, never resend that key. A replayed `reserved` row (crash between
//              reserve and markSending) also lands here, so such a page's jobs are marked though it may never have been sent.
//   retry      definite non-send: the same key may be tried again.
//   abandon    this key can never send: drop it unmarked; a fresh attempt pages the still-open rows.
export function classifyDisposition({ok,disposition}) {
  if(ok) return 'sent';
  // Owner attention reports a ledger refusal as `${state}:${reason}`; a cap reason already starts with its state
  // ('suppressed:suppressed:attention_cap_owner'), so fold the repeated state once.
  const d=String(disposition??'').replace(/^([a-z_]+):\1:/,'$1:');
  if(['uncertain','sending','reserved','not_sending'].includes(d)||/^(uncertain|sending|reserved):/.test(d)) return 'uncertain';
  if(['no_channel','delivery_paused','rejected_before_accept','suppressed','unconfirmed','refused:retry_backoff'].includes(d)||
    d.startsWith('suppressed:attention_cap')||d.startsWith('inbox_only:')) return 'retry';
  return 'abandon';
}

// W1-38: an episode stays open on a row that closed as not_eligible until the job is woken again (PickupEvidence.resume
// moves it to the new row), so only rows still open are paged.
const OPEN_UNSENT=`FROM pickup_notice_episodes e JOIN pickup_deadlines p ON p.id=e.pickup_id AND p.closed_at IS NULL
  WHERE e.audience='${AUDIENCE}' AND e.family='${FAMILY}' AND e.closed_at IS NULL AND e.alerted_at IS NULL`;
const keyOf=m=>[m.pickup_id,m.audience,m.family,m.stage,m.episode];
const bytes=text=>Buffer.byteLength(text);

function scanCapped(db) {
  try { return JSON.parse(db.prepare("SELECT value FROM bridge_state WHERE key='pickup_scan'").get()?.value??'null')?.capped===true; }
  catch { return false; }
}

// Historical-only: the previous sender is retired; keep existing receipts, notice facts and status projections.
export function pickupDigestView(db,worker,nowMs) {
  const since=new Date(nowMs-DAY_MS).toISOString();
  const out={};
  const stages=new Set(db.prepare('SELECT stage FROM pickup_digest WHERE worker=?').all(worker).map(r=>r.stage));
  for(const {stage} of db.prepare('SELECT DISTINCT stage FROM pickup_digest_attempts WHERE worker=?').all(worker)) stages.add(stage);
  for(const {stage} of db.prepare(`SELECT DISTINCT e.stage ${OPEN_UNSENT} AND p.worker=?`).all(worker)) stages.add(stage);
  const capped=scanCapped(db), orphans=orphanUnsent(db);
  if(orphans&&!stages.size) for(const stage of ['180s','360s']) stages.add(stage);
  for(const stage of [...stages].sort()) {
    const pending=db.prepare("SELECT id,disposition FROM pickup_digest_attempts WHERE worker=? AND stage=? AND state='pending' ORDER BY id LIMIT 1").get(worker,stage);
    out[stage]={
      last_paged_at:db.prepare('SELECT last_paged_at FROM pickup_digest WHERE worker=? AND stage=?').get(worker,stage)?.last_paged_at??null,
      open_unsent:db.prepare(`SELECT count(DISTINCT e.request_id) n ${OPEN_UNSENT} AND p.worker=? AND e.stage=?`).get(worker,stage).n,
      pending_attempt:pending?{id:pending.id,disposition:pending.disposition,retired:true}:null,
      uncertain_attempts_24h:db.prepare("SELECT count(*) n FROM pickup_digest_attempts WHERE worker=? AND stage=? AND state='uncertain' AND settled_at>=?").get(worker,stage,since).n,
      unpaged_closed_24h:db.prepare(`SELECT count(*) n FROM pickup_notice_episodes e JOIN pickup_deadlines p ON p.id=e.pickup_id
        WHERE p.worker=? AND e.stage=? AND e.audience=? AND e.family=? AND e.alerted_at IS NULL AND e.closed_at>=?`).get(worker,stage,AUDIENCE,FAMILY,since).n,
      scan_capped:capped,orphan_unsent:orphans};
  }
  return out;
}
// Historical open notice episodes of open pickup rows, not marked by the retired sender.
export function openUnsentEpisodes(db) {
  return db.prepare(`SELECT e.* ${OPEN_UNSENT} ORDER BY e.opened_at,e.pickup_id,e.stage`).all();
}
// Notices whose pickup row is gone are never silently dropped from the readback.
export function orphanUnsent(db) {
  return db.prepare(`SELECT count(*) n FROM pickup_notice_episodes e WHERE e.audience=? AND e.family=? AND e.closed_at IS NULL AND e.alerted_at IS NULL
    AND NOT EXISTS(SELECT 1 FROM pickup_deadlines p WHERE p.id=e.pickup_id)`).get(AUDIENCE,FAMILY).n;
}
