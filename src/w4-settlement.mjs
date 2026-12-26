import { terminalBatchSlotOutcomeSql } from './w4-batch-slot.mjs';
// W4.1 on the running bridge: every admitted job gets one settlement envelope in the transaction that admits it, and
// the envelope reaches exactly one typed end. A normal end (finish, cancel, expiry) settles it in the same transaction
// through a trigger; otherwise the deadline drain settles it at its original hard deadline. One bad job record is
// fault-isolated without stopping the drain. Claims, refills and launches check the drain's health (w4-service-health)
// and the job's envelope before granting a new right.
//
// Single tenant (v3 Amendment 2): one owner per bridge, so the tenant is the constant LOCAL_TENANT and its capacity
// N_i is the bridge's settlement capacity. Relationship caps N_i,r apply per worker relationship.
import { createHash, randomUUID } from 'node:crypto';
import { createW4ServiceReference } from './w4-service-health.mjs';
import { createSettlementClock, W4_CLOCK_MAX_GROWTH_MS, W4_QUIET_SAVE_MS } from './w4-clock.mjs';
import { createDrainMeter } from './w4-drain-meter.mjs';
import { refusalText } from './requester-advice.mjs';
import { createRecoveryCatchup, RECOVERY_REASON } from './w4-restore.mjs';

// A live waiter is already scoped to its exact owner read. Only a durable per-row
// marker can wake it after an incomplete round; this never starts an outbound notice.
export function answerSettledDeadlineWaiters({waiters,lookup,summary,clear,send,onError=()=>{}},ids=waiters.keys()) {
  for(const id of [...new Set(ids)]) {
    const waiter=waiters.get(id);
    if(!waiter)continue;
    try {
      if(!lookup(id))continue;
      const reply=summary(id);
      // A projection failure leaves the exact waiter attached for retry. Once
      // writing starts it is not safe to ever try that HTTP response again.
      waiters.delete(id);clear(waiter.timer);send(waiter,reply);
    } catch(error) {onError(id,error);}
  }
}

export const LOCAL_TENANT = 'local';
const ELAPSED = 'store-elapsed';
const ENVELOPE_VERSION = 1;
const DAY = 86_400_000;
// Illustrative, unmeasured values (v3 W4.4 P3-2). The horizon is the longest lease or run cap Dalan allows (7 days)
// plus one day; the longest job the live bridge has ever run took 8.6 hours from submit to report.
export const SETTLEMENT_DEFAULTS = Object.freeze({
  capacity: 1024, horizonMs: 8 * DAY, budget: 16, intervalMs: 5_000,
  maxDrainAgeMs: 60_000, maxOldestDueAgeMs: 60_000, clockUncertaintyMs: 2_000, retryLimit: 5,
});
const TERMINAL = "('finished','cancelled')";
// v3 W4.1 "one indexed deadline row for each open job, pre-admission clarification, proposal, uncertain-effect reconcile
// or undecided batch slot". 'job' is settled here; each other kind is settled by the handler its owner registers
// (registerKind). A due row of a kind with no handler is fault-isolated as kind_unsupported, never guessed at.
export const SETTLEMENT_KINDS = Object.freeze(['job', 'clarification', 'proposal', 'effect_reconcile', 'batch_slot']);
// M-514 (v3:327): each admitted job reserves room for its possible blocked transitions (one clarification and one
// uncertain-effect reconcile) against the same capacity bound, so admission is refused instead of a later transition.
export const RESERVED_TRANSITIONS_PER_JOB = 2;
// A batch slot for an admitted job is that job's claim, which its base unit already pays for: it
// takes neither new occupancy nor any of the two reserved units, so the reserve still guarantees
// both transitions. A slot for a job not yet admitted follows normal admission and counts whole.
const RESERVED_TRANSITION_KINDS = "('clarification','effect_reconcile')";
// Typed ends named by v3 W4 (lines 224, 237) plus the normal job ends.
export const SETTLEMENT_OUTCOMES = Object.freeze(['completed', 'failed', 'blocked', 'finished', 'cancelled', 'expired',
  'capacity_timeout', 'budget_exhausted', 'no_eligible_executor', 'execution_unknown', 'effect_uncertain_terminal',
  'batch_slot_unreconciled', 'settlement_fault']);
const sqlList = xs => `(${xs.map(x => `'${x}'`).join(',')})`;

const schema = `
CREATE TABLE IF NOT EXISTS settlement_service(
  id INTEGER PRIMARY KEY CHECK(id=1), incarnation TEXT NOT NULL, opportunity_seq INTEGER NOT NULL,
  cutoff_ms INTEGER NOT NULL, removed INTEGER NOT NULL, empty INTEGER NOT NULL, at TEXT
);
CREATE TABLE IF NOT EXISTS settlement_envelopes(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL CHECK(kind IN ${sqlList(SETTLEMENT_KINDS)}), obligation_id TEXT NOT NULL,
  request_id TEXT,
  tenant TEXT NOT NULL, owner_hash TEXT NOT NULL, relationship TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>=1), due_ms INTEGER NOT NULL,
  due_source TEXT NOT NULL CHECK(due_source IN ('admission','backfill','claim')),
  incarnation TEXT NOT NULL, fence_ref TEXT, version INTEGER NOT NULL, integrity TEXT NOT NULL, admitted_at TEXT NOT NULL,
  payload_digest TEXT,
  state TEXT NOT NULL CHECK(state IN ('open','settled','isolated')),
  outcome TEXT CHECK(outcome IN ${sqlList(SETTLEMENT_OUTCOMES)}),
  settled_at TEXT, UNIQUE(kind, obligation_id),
  CHECK(kind<>'job' OR (request_id IS NOT NULL AND obligation_id=request_id))
);
-- One durable marker per ended original; no payload and no outbound route.
CREATE TABLE IF NOT EXISTS settlement_terminal_notices(
  request_id TEXT PRIMARY KEY REFERENCES assignments(request_id) ON DELETE CASCADE,
  seq INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS settlement_job ON settlement_envelopes(request_id) WHERE kind='job';
CREATE INDEX IF NOT EXISTS settlement_request ON settlement_envelopes(request_id);
CREATE INDEX IF NOT EXISTS settlement_due ON settlement_envelopes(tenant,state,due_ms,seq);
CREATE INDEX IF NOT EXISTS settlement_relationship ON settlement_envelopes(tenant,relationship,state);
CREATE INDEX IF NOT EXISTS settlement_batch_admitted ON settlement_envelopes(due_source,admitted_at) WHERE kind='batch_slot';
CREATE TABLE IF NOT EXISTS settlement_faults(
  seq INTEGER PRIMARY KEY, kind TEXT NOT NULL, obligation_id TEXT NOT NULL, request_id TEXT, incident_id TEXT NOT NULL UNIQUE,
  repair_class TEXT NOT NULL CHECK(repair_class IN ('job_record_unreadable','disposition_refused','kind_unsupported')),
  at TEXT NOT NULL, alerted_at TEXT, ordinal INTEGER
);
-- One repair receipt per fault and action: the operator reconciled the exact original, or attested that the tenant
-- remains unable to admit. The unique pair is the dedup: an exact replay returns the same receipt, never a second.
CREATE TABLE IF NOT EXISTS settlement_repair_receipts(
  seq INTEGER NOT NULL, action TEXT NOT NULL CHECK(action IN ('reconcile','attest-unable')),
  request_id TEXT NOT NULL, operator TEXT NOT NULL, at TEXT NOT NULL, disposition TEXT, proof TEXT,
  UNIQUE(seq, action)
);
-- A due row whose end met a transient refusal waits here, still open and charged, until its next attempt. The drain
-- retries it with doubling backoff and isolates it only after retryLimit attempts, so one blip never costs a lane.
CREATE TABLE IF NOT EXISTS settlement_retries(
  seq INTEGER PRIMARY KEY, attempts INTEGER NOT NULL CHECK(attempts>=1), next_ms INTEGER NOT NULL, last_error TEXT
);
CREATE TRIGGER IF NOT EXISTS settlement_terminal AFTER UPDATE OF status ON assignments
WHEN NEW.status IN ${TERMINAL} AND OLD.status NOT IN ${TERMINAL}
BEGIN
  UPDATE settlement_envelopes SET state='settled', settled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    outcome=CASE WHEN NEW.status='cancelled' THEN CASE WHEN NEW.cancelled_reason='expired' THEN 'expired' ELSE 'cancelled' END
      ELSE COALESCE((SELECT outcome FROM reports WHERE request_id=NEW.request_id AND late=0
        AND outcome IN ('completed','failed','blocked') ORDER BY created_at DESC LIMIT 1),'finished') END
  WHERE kind='job' AND request_id=NEW.request_id AND state='open';
  -- Settle the slot before it can escape the job's base-unit accounting.
  -- Use the durable grant-plan receipt, even after the job was regranted.
  UPDATE settlement_envelopes SET state='settled', settled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    outcome=${terminalBatchSlotOutcomeSql('settlement_envelopes.obligation_id','NEW.request_id')}
  WHERE kind='batch_slot' AND request_id=NEW.request_id AND state IN ('open','isolated');
END;
-- No foreign key: with foreign_keys=ON, a table-rebuild migration's DROP TABLE assignments would cascade-delete every
-- envelope. A purged job (retention) removes its envelopes through this trigger instead.
CREATE TRIGGER IF NOT EXISTS settlement_job_deleted AFTER DELETE ON assignments BEGIN
  DELETE FROM settlement_envelopes WHERE request_id=OLD.request_id;
END;
CREATE TRIGGER IF NOT EXISTS settlement_fence_insert AFTER INSERT ON claims BEGIN
  UPDATE settlement_envelopes SET fence_ref=NEW.claim_id||':'||NEW.epoch WHERE kind='job' AND request_id=NEW.request_id;
END;
CREATE TRIGGER IF NOT EXISTS settlement_fence_update AFTER UPDATE OF claim_id,epoch ON claims BEGIN
  UPDATE settlement_envelopes SET fence_ref=NEW.claim_id||':'||NEW.epoch WHERE kind='job' AND request_id=NEW.request_id;
END;`;

// Additive and idempotent, like the other unnumbered tables: an older binary opens the database and ignores them,
// and its terminal writes still settle envelopes through the trigger.
export function migrateSettlement(db) {
  db.exec(schema);
  // CREATE TRIGGER IF NOT EXISTS retains an installed trigger. Replace the
  // old form once, atomically, so an upgrade uses the durable slot plan too.
  const terminal = db.prepare("SELECT sql FROM sqlite_master WHERE type='trigger' AND name='settlement_terminal'").get();
  if (terminal && !terminal.sql.includes('claim_batch_v1_')) {
    db.exec('SAVEPOINT migrate_settlement_terminal');
    try {
      db.exec('DROP TRIGGER settlement_terminal');
      db.exec(schema.match(/CREATE TRIGGER IF NOT EXISTS settlement_terminal[\s\S]*?\nEND;/)[0]);
      db.exec('RELEASE migrate_settlement_terminal');
    } catch (err) {
      db.exec('ROLLBACK TO migrate_settlement_terminal');
      db.exec('RELEASE migrate_settlement_terminal');
      throw err;
    }
  }
  // Columns added after the first release. Envelopes and receipts written before them keep NULL here.
  for (const [table, column] of [['settlement_envelopes', 'payload_digest'], ['settlement_repair_receipts', 'proof']])
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
  // M-184: settlement_faults.seq is the envelope's seq; ordinal is the order in which faults were recorded, which the
  // version-skew burst counts by. A fault recorded before the column existed keeps its seq as its ordinal, so a stored
  // reconcile point (the max seq at that time) still splits those faults exactly as before; later faults sort after.
  if (!db.prepare('PRAGMA table_info(settlement_faults)').all().some(c => c.name === 'ordinal')) {
    db.exec('ALTER TABLE settlement_faults ADD COLUMN ordinal INTEGER');
    db.exec('UPDATE settlement_faults SET ordinal=seq');
  }
  // A fault an older binary recorded after that has no ordinal: it is newer than every ordered fault.
  for (const { seq } of db.prepare('SELECT seq FROM settlement_faults WHERE ordinal IS NULL ORDER BY at,seq').all())
    db.prepare('UPDATE settlement_faults SET ordinal=(SELECT coalesce(max(ordinal),0)+1 FROM settlement_faults) WHERE seq=?').run(seq);
  db.prepare('INSERT OR IGNORE INTO settlement_service VALUES(1,?,0,0,0,1,NULL)').run(`inc_${randomUUID()}`);
}

// The digest of the stored job record joins the sealed fields only when present, so an envelope written before it
// existed verifies exactly as it always did.
const integrityOf = e => createHash('sha256').update(JSON.stringify([e.version, e.kind, e.obligation_id, e.request_id ?? null, e.tenant,
  e.owner_hash, e.relationship, e.generation, e.due_ms, e.incarnation, ...(e.payload_digest ? [e.payload_digest] : [])])).digest('hex');
const digestOf = text => createHash('sha256').update(String(text)).digest('hex');

// SQLite primary result codes that mean the Store itself failed, not one job's record (v3 W4.1: a storage failure
// is not a corrupt business row). BUSY, LOCKED, NOMEM, READONLY, INTERRUPT, IOERR, CORRUPT, FULL, CANTOPEN, NOTADB.
const STORAGE_CODES = new Set([5, 6, 7, 8, 9, 10, 11, 13, 14, 26]);
const storageFailure = e => e?.code === 'ERR_SQLITE_ERROR' && STORAGE_CODES.has((e.errcode ?? 0) & 0xff);
// A refusal that a later attempt can clear: a delivery that is still being reconciled, or one marked transient by
// the code that threw it. Anything else is a fault of this one record and is isolated at once.
const transientFault = e => e?.transient === true || /uncertain_delivery/.test(String(e?.message ?? ''));
// Due rows the drain can act on now: due by the cutoff and not waiting out a retry backoff.
const READY = `tenant=? AND state='open' AND due_ms<=? AND NOT EXISTS(SELECT 1 FROM settlement_retries r WHERE r.seq=settlement_envelopes.seq AND r.next_ms>?)`;
// Due work by the deadline alone (v3:330 "empty of due work"): a row waiting out a retry backoff is due but deferred,
// never absent, so it keeps the round from proving the tenant empty and stays visible to the oldest-due watchdog.
const DUE = `tenant=? AND state='open' AND due_ms<=?`;
const unverified = detail => Object.assign(new Error(detail), { settlementStorage: true });

const typed = (code, detail, extra = {}) =>
  Object.assign(new Error(refusalText(code, detail)), { code, ...extra });

export function limitsSettlement(limits = {}) {
  const out = {};
  if (limits.settlementCapacity !== undefined) out.capacity = limits.settlementCapacity;
  if (limits.settlementRelationshipCapacity !== undefined) out.relationshipCapacity = limits.settlementRelationshipCapacity;
  if (limits.settlementHorizonMs !== undefined) out.horizonMs = limits.settlementHorizonMs;
  return out;
}

export function createSettlement(store, options = {}) {
  const cfg = { ...SETTLEMENT_DEFAULTS, ...options };
  const db = store.db;
  const tick = () => Math.floor(store.monotonicNow());
  const observer = () => ({ verified: true, source: 'independent-elapsed', generation: ELAPSED, state: 'idle', tick: tick() });
  const service = createW4ServiceReference({
    enabled: true, tenant: LOCAL_TENANT, budget: cfg.budget, maxHeartbeatAge: cfg.maxDrainAgeMs,
    maxDrainAge: cfg.maxDrainAgeMs, maxOldestDueAge: cfg.maxOldestDueAgeMs, elapsedGeneration: ELAPSED,
  });
  // The recovery gate arms at construction (M-465), so intake is held from open until the overdue backlog drains.
  let armed = false, lastAttemptTick = null, lastError = null, lastDrainTick = null;
  // Rounds that found nothing to do and were not written down since the last receipt that was.
  let unsavedRounds = 0, receiptTick = null;
  const meter = createDrainMeter(() => store.nowMs());
  const clock = createSettlementClock(store, { uncertaintyMs: cfg.clockUncertaintyMs, elapsedWitness: cfg.elapsedWitness !== false });
  // A reopened Store must honor its prior authority even before the first scheduled drain.
  // Work accepted by a prior Store must not be re-dated from an unverified wall on reopen. The
  // explicitly injected wall-only library fixture has no witness and remains opt-out before a drain.
  if (cfg.elapsedWitness !== false && !clock.hasAnchor() && (
    db.prepare("SELECT 1 FROM settlement_envelopes WHERE state IN ('open','isolated') LIMIT 1").get() ||
    db.prepare("SELECT 1 FROM assignments WHERE status IN ('queued','claimed') LIMIT 1").get())) {
    clock.holdMissingAnchor(db.prepare('SELECT cutoff_ms FROM settlement_service WHERE id=1').get().cutoff_ms);
  }
  const reopenedAuthority = clock.hasAnchor();
  const clockRequired = () => armed || reopenedAuthority;
  const opening = reopenedAuthority ? clock.read().L : store.nowMs();
  const openingCutoff = Number.isFinite(opening) ? Math.floor(opening)
    : db.prepare('SELECT cutoff_ms FROM settlement_service WHERE id=1').get().cutoff_ms;
  const recovery = createRecoveryCatchup({ db, tenant: LOCAL_TENANT, openedMs: openingCutoff, openedTickMs: tick(), budget: cfg.budget, intervalMs: cfg.intervalMs, uncertaintyMs: cfg.clockUncertaintyMs });
  const row = id => db.prepare("SELECT * FROM settlement_envelopes WHERE kind='job' AND request_id=?").get(id);
  const kindHandlers = new Map(), jobDeadlineHooks = [];
  const meta = () => {
    const m = db.prepare('SELECT * FROM settlement_service WHERE id=1').get();
    m.opportunity_seq += unsavedRounds;
    return m;
  };
  // Whether trusted time decides anything now: an obligation, an open job or an allocator hold.
  const nothingOpen = () => !db.prepare("SELECT 1 FROM settlement_envelopes WHERE tenant=? AND state IN ('open','isolated') LIMIT 1").get(LOCAL_TENANT) &&
    !db.prepare("SELECT 1 FROM assignments WHERE status IN ('queued','claimed') LIMIT 1").get() && !store.openAllocatorHolds().length;
  // Weighted occupancy: raw open/isolated envelopes plus each open job's still-unused reserved transition room.
  // Opening a reserved-kind obligation for that job consumes room, leaving the weighted total unchanged.
  const occupancy = (relationship = null) => {
    const rel = relationship === null ? '' : ' AND relationship=?';
    // Weighted = open/isolated envelopes, minus batch slots of admitted jobs (their base unit
    // already pays for the claim), plus each open job's still-unused reserved transition room.
    const params = relationship === null ? [LOCAL_TENANT, LOCAL_TENANT, LOCAL_TENANT]
      : [LOCAL_TENANT, relationship, LOCAL_TENANT, relationship, LOCAL_TENANT, relationship];
    return db.prepare(`SELECT count(*) n, sum(state='isolated') isolated,
      count(*) - (SELECT count(*) FROM settlement_envelopes s WHERE s.tenant=? AND s.kind='batch_slot' AND s.state IN ('open','isolated')${rel.replace('relationship','s.relationship')} AND EXISTS(SELECT 1 FROM settlement_envelopes j2 WHERE j2.kind='job' AND j2.request_id=s.request_id AND j2.state IN ('open','isolated')))
      + coalesce((SELECT sum(max(0, ${RESERVED_TRANSITIONS_PER_JOB} - (SELECT count(*) FROM settlement_envelopes t
        WHERE t.request_id=j.request_id AND t.kind IN ${RESERVED_TRANSITION_KINDS} AND t.state IN ('open','isolated'))))
        FROM settlement_envelopes j WHERE j.tenant=? AND j.kind='job' AND j.state IN ('open','isolated')${rel.replace('relationship','j.relationship')}),0) weighted
      FROM settlement_envelopes WHERE tenant=? AND state IN ('open','isolated')${rel}`).get(...params);
  };

  function insert(fields, dueSource) {
    const e = { version: ENVELOPE_VERSION, tenant: LOCAL_TENANT, generation: 1, incarnation: meta().incarnation, request_id: null, ...fields };
    if (!Number.isSafeInteger(e.due_ms)) throw new Error(`settlement: unreadable deadline for ${e.kind} ${e.obligation_id}`);
    clock.saveHighWaterInTransaction();
    const { lastInsertRowid } = db.prepare(`INSERT INTO settlement_envelopes(kind,obligation_id,request_id,tenant,owner_hash,relationship,
      generation,due_ms,due_source,incarnation,version,integrity,admitted_at,state,payload_digest) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,'open',?)`)
      .run(e.kind, e.obligation_id, e.request_id, e.tenant, e.owner_hash, e.relationship, e.generation, e.due_ms, dueSource,
        e.incarnation, e.version, integrityOf(e), store.stamp(), e.payload_digest ?? null);
    return db.prepare('SELECT * FROM settlement_envelopes WHERE seq=?').get(lastInsertRowid);
  }
  const insertEnvelope = (assignment, dueSource, dueMs = Date.parse(assignment.created_at) + cfg.horizonMs) => insert({ kind: 'job', obligation_id: assignment.request_id,
    request_id: assignment.request_id, owner_hash: assignment.owner_hash ?? '', relationship: assignment.relationship_id ?? 'direct',
    due_ms: dueMs, 
    // Only an admission seals the stored record: a backfilled or claim-time envelope never saw the original, and
    // sealing whatever is stored now could seal damage.
    payload_digest: dueSource === 'admission' && assignment.payload !== undefined ? digestOf(assignment.payload) : null }, dueSource);
  // Use the same ceiling for ordinary and atomic batch admissions. A cap
  // reduction limits new work only; existing obligations don't move.
  function relationshipCapacity() {
    if (cfg.relationshipCapacity !== undefined) return Math.min(cfg.relationshipCapacity, cfg.capacity);
    const multi = db.prepare('SELECT 1 FROM relationships WHERE ended_at IS NULL LIMIT 1 OFFSET 1').get();
    const oneJob = 1 + RESERVED_TRANSITIONS_PER_JOB;
    // Small tenants cannot reserve room for two jobs; preserve their one-job path.
    return multi && cfg.capacity >= 2 * oneJob ? Math.max(oneJob, cfg.capacity - oneJob) : cfg.capacity;
  }
  // Capacity is charged for every open or isolated envelope of any kind (v3 W4.1 occupancy).
  function charge(relationship, units = 1) {
    const own = occupancy();
    if (own.weighted + units > cfg.capacity) {
      const held = own.isolated ?? 0;
      throw typed('settlement_capacity_full', `This bridge already holds ${own.weighted} of ${cfg.capacity} open obligations (including reserved blocked-transition room)${held ? `, ${held} of them held for repair after a settlement fault` : ''}.`,
        { subreason: held ? 'repair_held_capacity' : null, data: { code: 'settlement_capacity_full', subreason: held ? 'repair_held_capacity' : null } });
    }
    if (relationship === 'direct') return;
    const capR = relationshipCapacity();
    if (occupancy(relationship).weighted + units > capR) throw typed('settlement_capacity_full', `This worker relationship already holds ${capR} open obligations.`, { scope: 'relationship', data: { code: 'settlement_capacity_full', scope: 'relationship' } });
  }

  // The observed health of the drain: qualified, unarmed, or held with a reason.
  function gate() {
    if (!armed) return { status: 'unarmed' };
    const o = observer();
    // Rows backfilled at first start were never promised by this drain; it settles them oldest first at its budget, and
    // their backlog must not hold every submit and claim while it does (heartbeat and drain age still prove it runs).
    // A row in retry backoff ages from its deadline like any other due row (v3:334: the oldest-due bound).
    const now = store.nowMs();
    const oldest = db.prepare(`SELECT min(due_ms) due FROM settlement_envelopes WHERE ${DUE} AND due_source<>'backfill'`).get(LOCAL_TENANT, now).due;
    const view = { source: 'independent-index', tenant: LOCAL_TENANT, tick: o.tick,
      oldestDueSince: oldest == null ? null : Math.max(0, o.tick - (store.nowMs() - oldest)) };
    const verdict = service.admission(o, view);
    return verdict.status === 'fixture-qualified' ? { status: 'qualified' } : verdict;
  }
  function assertServiceOpen(action) {
    const verdict = gate();
    if (verdict.status === 'held') {
      throw typed('settlement_service_unverified', `The bridge cannot show that it is settling job deadlines (${verdict.reason}${lastError ? `; last drain error: ${lastError}` : ''}), so it ${action}.`,
        { reason: verdict.reason });
    }
    if (clockRequired()) clock.assertGrant(null, action);
  }
  // A new right against deadline d: U < d is required. L >= d means d is reached; L < d <= U is an early gate refusal.
  // A Store used as a library (no drain) keeps the plain wall-time check.
  function deadlineGate(d, what) {
    if (clockRequired()) return clock.assertGrant(d, what);
    const now = store.nowMs();
    return now + cfg.clockUncertaintyMs < d ? null : { reached: now - cfg.clockUncertaintyMs >= d };
  }

  // Whether deadline d is proved reached now, by the same clock the drain uses (L >= d). An unverified clock proves nothing.
  function provedReached(d) {
    if (!clockRequired()) return store.nowMs() - cfg.clockUncertaintyMs >= d;
    const v = clock.read();
    return v.status === 'verified' && v.L >= d;
  }

  // The normal transition of one due envelope. Throws to isolate it (or, for a storage failure, to abort the round).
  function settleNormally(e, ended) {
    const assignment=()=>e.request_id==null?null:db.prepare('SELECT request_id,status,payload,cancelled_reason FROM assignments WHERE request_id=?').get(e.request_id);
    const prior=assignment(), wasOpen=prior?.status==='queued'||prior?.status==='claimed';
    const noteEnded=()=>{
      if(!wasOpen)return;
      const now=assignment();
      if(now?.status!=='finished'&&now?.status!=='cancelled')return;
      // Existing lifecycle/W2 inbox records own the owner-facing event. This
      // exact index is written with that transition, not with the round receipt.
      const inserted=db.prepare('INSERT INTO settlement_terminal_notices(request_id,seq) VALUES(?,?) ON CONFLICT(request_id) DO NOTHING')
        .run(e.request_id,e.seq);
      if(inserted.changes)ended.push(e.request_id);
    };
    const settle = outcome => {
      if (!SETTLEMENT_OUTCOMES.includes(outcome)) throw new Error(`disposition refused: outcome ${outcome}`);
      // 'isolated' is reachable only through the operator's reconcile; the drain selects open rows only. A kind's own
      // handler may already have settled its row through a trigger, so zero changed rows is not an error here.
      const { changes } = db.prepare("UPDATE settlement_envelopes SET state='settled',outcome=?,settled_at=? WHERE seq=? AND state IN ('open','isolated')").run(outcome, store.stamp(), e.seq);
      if (changes === 0) {
        // Nothing to change is an end only when the row is already settled with an outcome; anything else is not settled.
        const now = db.prepare('SELECT state,outcome FROM settlement_envelopes WHERE seq=?').get(e.seq);
        if (now?.state !== 'settled' || now.outcome == null) throw new Error(`disposition refused: envelope ${e.seq} is not settled with an outcome`);
      }
    };
    if (e.kind !== 'job') {
      const handler = kindHandlers.get(e.kind);
      if (!handler) throw Object.assign(new Error(`no settlement handler for kind ${e.kind}`), { repairClass: 'kind_unsupported' });
      settle(handler(e)?.outcome);
      noteEnded(); // A clarification deadline can end the exact original job too.
      return;
    }
    const a = prior;
    if (!a) throw new Error('job record missing');
    JSON.parse(a.payload);
    // The job envelope settling ends its undecided batch slots in the same transaction (the
    // terminal trigger does this on a status change; these paths settle the envelope without
    // one, or before one). A slot paid by the job's base unit must not become a whole unit.
    const settleSlots = () => db.prepare(`UPDATE settlement_envelopes SET state='settled',settled_at=?,
      outcome=${terminalBatchSlotOutcomeSql('settlement_envelopes.obligation_id','settlement_envelopes.request_id')}
      WHERE kind='batch_slot' AND request_id=? AND state IN ('open','isolated')`).run(store.stamp(), e.request_id);
    const custom = (a.status === 'queued' || a.status === 'claimed') ? jobDeadlineHooks.map(h => h(e, a)).find(Boolean) : null;
    if (custom) {
      settle(custom.outcome);
      custom.end();
      settleSlots();
      noteEnded();
    } else if (a.status === 'queued' || a.status === 'claimed') {
      // Mark the typed end first; the cancel's own terminal trigger then finds nothing open to overwrite.
      settle(a.status === 'queued' ? 'capacity_timeout' : 'execution_unknown');
      store.cancelInTransaction(e.request_id, 'settlement_deadline', 'system');
      settleSlots();
      noteEnded();
    } else if (a.status === 'finished' || a.status === 'cancelled') {
      // Already ended under another path: a reread, not a fault.
      settle(a.status === 'cancelled' ? (a.cancelled_reason === 'expired' ? 'expired' : 'cancelled') : 'finished');
      settleSlots();
    } else throw new Error(`unknown job state ${a.status}`);
  }
  // One due envelope through its normal, retry or fault transition, in the caller's transaction. Pushes ended job ids.
  // Returns false when a transient refusal left it open and charged for a later attempt.
  function settleOne(e, ended, now) {
    const clearRetry = () => db.prepare('DELETE FROM settlement_retries WHERE seq=?').run(e.seq);
    // A row written by a newer Dalan version is a future-generation fault, not a storage failure (v3 W4.1 version skew).
    let fault = e.version > ENVELOPE_VERSION
      ? Object.assign(new Error(`envelope version ${e.version} is newer than this bridge`), { repairClass: 'kind_unsupported' }) : null;
    if (!fault) {
      if (e.version !== ENVELOPE_VERSION || integrityOf(e) !== e.integrity) throw unverified(`envelope ${e.seq} failed its integrity check`);
      db.exec('SAVEPOINT settlement_row');
      try {
        settleNormally(e, ended);
      } catch (error) {
        // SQLite may already have unwound the write transaction. Preserve its
        // actual failure instead of replacing it with a missing savepoint.
        if (storageFailure(error) || error?.settlementStorage || !db.isTransaction) throw error;
        db.exec('ROLLBACK TO settlement_row');
        db.exec('RELEASE settlement_row');
        const attempts = (db.prepare('SELECT attempts FROM settlement_retries WHERE seq=?').get(e.seq)?.attempts ?? 0) + 1;
        if (transientFault(error) && attempts < cfg.retryLimit) {
          // Still open and still charged; the next attempt comes after a doubling backoff.
          db.prepare(`INSERT INTO settlement_retries(seq,attempts,next_ms,last_error) VALUES(?,?,?,?)
            ON CONFLICT(seq) DO UPDATE SET attempts=excluded.attempts,next_ms=excluded.next_ms,last_error=excluded.last_error`)
            .run(e.seq, attempts, now + cfg.intervalMs * 2 ** (attempts - 1), String(error?.message ?? error).slice(0, 200));
          return false;
        }
        fault = error;
      }
      if (!fault) db.exec('RELEASE settlement_row');
      clearRetry();
      if (!fault) return true;
    }
    const isolated = db.prepare("UPDATE settlement_envelopes SET state='isolated',outcome='settlement_fault',settled_at=? WHERE seq=? AND state='open'")
      .run(store.stamp(), e.seq);
    if (isolated.changes !== 1) throw unverified(`envelope ${e.seq} changed during its fault transition`);
    const incidentId = `inc_${randomUUID()}`, repairClass = fault.repairClass ??
      (/job record|JSON|unknown job state/.test(String(fault?.message)) ? 'job_record_unreadable' : 'disposition_refused');
    db.prepare(`INSERT INTO settlement_faults(seq,kind,obligation_id,request_id,incident_id,repair_class,at,ordinal)
      VALUES(?,?,?,?,?,?,?,(SELECT coalesce(max(ordinal),0)+1 FROM settlement_faults))`)
      .run(e.seq, e.kind, e.obligation_id, e.request_id, incidentId, repairClass, store.stamp());
    // A committed fault arms the operator acknowledgement and backup escalation (v3 W4.1 repair ownership).
    clock.openIncidentInTransaction('fault', repairClass, incidentId);
    // v3 W4.1 version skew: the fault that reaches the burst limit pauses intake and drain, in this same transaction,
    // whether the drain or a lazy read isolated it (M-091).
    if (repairClass === 'kind_unsupported') clock.noteSkewInTransaction();
    return true;
  }

  // New intake waits until the deadlines already due at open are settled (W4-24); obligations of an existing job are not intake.
  function assertIntakeOpen(what) {
    // v3 W4.1 version skew: a version-unverified profile pauses new intake until the operator reconciles it.
    if (clock.versionPaused()) {
      throw typed('settlement_version_unverified', `The bridge found settlement records from a newer Dalan version and paused new ${what} intake until the operator reconciles them.`);
    }
    const held = recovery.held(tick());
    if (held) throw typed('settlement_service_unverified', `The bridge is settling ${held.remaining} deadlines that came due while it was stopped, oldest first, and admits no new ${what} until they are settled (expected within ${Math.ceil(held.bound_ms / 1000)} s).`,
      { reason: RECOVERY_REASON });
  }


  // Repair receipts for one job envelope, oldest first, in the shape readback shows.
  const repairReceipts = seq => db.prepare('SELECT action,request_id,operator,at,disposition,proof FROM settlement_repair_receipts WHERE seq=? ORDER BY rowid').all(seq)
    .map(r => ({ action: r.action, request_id: r.request_id, operator: r.operator, at: r.at, disposition: r.disposition, ...(r.proof ? { proof: r.proof } : {}),
      administrative_non_resolution: r.action === 'attest-unable' }));
  const receiptFor = (seq, action) => repairReceipts(seq).find(r => r.action === action) ?? null;
  // One receipt per fault and action. A concurrent writer's receipt that wins the unique pair is returned as the replay.
  function recordReceipt(seq, action, requestId, by, disposition, proof) {
    try {
      db.prepare('INSERT INTO settlement_repair_receipts(seq,action,request_id,operator,at,disposition,proof) VALUES(?,?,?,?,?,?,?)')
        .run(seq, action, requestId, String(by ?? 'operator'), store.stamp(), disposition, proof);
    } catch (error) {
      const won = (error?.errcode & 0xff) === 19 ? receiptFor(seq, action) : null;
      if (!won) throw error;
      return { receipt: won, replay: true };
    }
    return { receipt: receiptFor(seq, action), replay: false };
  }
  // The one repair-held job envelope for a request, or a typed refusal. A settled envelope with a reconcile receipt
  // is an exact replay, handled by the caller before this check.
  function heldEnvelope(requestId) {
    const e = row(requestId);
    if (!e || e.state !== 'isolated' || e.outcome !== 'settlement_fault')
      throw typed('settlement_repair_not_held', `Job ${requestId} is not held for repair, so there is nothing to reconcile or attest.`);
    const fault = db.prepare('SELECT * FROM settlement_faults WHERE seq=?').get(e.seq);
    if (!fault) throw typed('settlement_repair_not_held', `Job ${requestId} is held for repair with no fault record to link a receipt to.`);
    return { e, fault };
  }
  // Re-read the exact original under its original scope and verify the envelope exactly as the drain does. Any
  // mismatch or unreadable record is a typed refusal; the row stays isolated and keeps its charge.
  function verifyOriginal(e) {
    if (e.version !== ENVELOPE_VERSION || integrityOf(e) !== e.integrity)
      throw typed('settlement_repair_mismatch', `Job ${e.request_id} does not match its settlement envelope, so it stays held for repair.`);
    const a = db.prepare('SELECT request_id,status,payload,cancelled_reason,owner_hash,relationship_id FROM assignments WHERE request_id=?').get(e.request_id);
    if (!a) throw typed('settlement_repair_unreadable', `Job ${e.request_id} has no original record to reconcile, so it stays held for repair.`);
    let payload;
    try { payload = JSON.parse(a.payload); } catch {
      throw typed('settlement_repair_unreadable', `Job ${e.request_id} still does not decode, so it stays held for repair and keeps its charge.`);
    }
    if (payload?.request_id !== e.request_id || (a.owner_hash ?? '') !== e.owner_hash || (a.relationship_id ?? 'direct') !== e.relationship)
      throw typed('settlement_repair_mismatch', `Job ${e.request_id} does not match its settlement envelope scope, so it stays held for repair.`);
    // A sealed digest means the stored bytes must be the bytes admitted. An envelope with none predates the seal and
    // is held to the scope check alone; the receipt says which proof was used.
    if (e.payload_digest && digestOf(a.payload) !== e.payload_digest)
      throw typed('settlement_repair_mismatch', `Job ${e.request_id} is not the exact original that was admitted, so it stays held for repair.`);
    return { ...a, proof: e.payload_digest ? 'payload_digest' : 'scope' };
  }

  return {
    config: cfg,
    gate,
    // The same authority used by the drain; legacy library use before a first anchor keeps the record clock.
    admissionWall: what => clockRequired() ? clock.admissionTime(what) : store.nowMs(),
    // Called inside the admitting transaction, after the assignment row exists and before any receipt.
    reserveInTransaction(requestId) {
      if (!db.isTransaction) throw new Error('transaction_required');
      assertServiceOpen('admits no new job until it is');
      assertIntakeOpen('job');
      const a = db.prepare('SELECT request_id,owner_hash,relationship_id,created_at,payload FROM assignments WHERE request_id=?').get(requestId);
      // Record timestamps may use wall; authority deadlines follow the elapsed reference.
      const due = (clockRequired() ? clock.admissionTime('admits no new job until it is') : Date.parse(a.created_at)) + cfg.horizonMs;
      if (deadlineGate(due, 'admits no new job until it is')) throw typed('deadline_unverified', `Job ${requestId} would be due before the bridge can record it.`);
      charge(a.relationship_id ?? 'direct', 1 + RESERVED_TRANSITIONS_PER_JOB);
      return insertEnvelope(a, 'admission', due);
    },
    // A non-job obligation (v3 W4.1 kinds) reserved in its owner's admitting transaction. When it belongs to a job its
    // deadline is clamped to the job's: a new obligation never extends the job's hard bound. An obligation already due
    // is refused here (deadline_unverified) rather than inserted behind the drain cursor.
    //
    // `transition: true` records a blocked transition of an effect the bridge already admitted, for example a delivery whose
    // outcome became unknown (v3 W4.1 "reserve possible blocked transitions at admission"). Refusing it cannot undo the
    // effect, so no gate and no capacity charge refuses it, and its deadline is its own state window, not clamped to its
    // job's. One already proved due settles inline through its handler, in a savepoint; if the handler fails the row stays
    // open for the next drain round, which retries or isolates it.
    // M-514: v3 line 327 room for this transition was reserved when its job was admitted (weighted occupancy), so
    // opening it within that reserve does not push occupancy above capacity; excess transitions still record and
    // status() shows any excess as `over_capacity`.
    //
    // New intake is decided by whether the obligation's job holds an envelope, not by whether a request id was given: a
    // held scope confirmation names the id of a job that is not admitted yet, and is new intake (v3 W4.1 line 332).
    reserveObligationInTransaction({ kind, obligationId, requestId = null, dueMs, ownerHash = '', relationship = 'direct', transition = false, backfill = false }) {
      if (!db.isTransaction) throw new Error('transaction_required');
      if (kind === 'job' || !SETTLEMENT_KINDS.includes(kind)) throw new Error(`settlement: invalid obligation kind ${kind}`);
      const job = requestId == null ? null : row(requestId);
      let due = dueMs;
      if (!transition) {
        assertServiceOpen('admits no new obligation until it is');
        if (job == null) assertIntakeOpen(kind.replace('_', ' '));
        due = Math.min(dueMs, job?.due_ms ?? Infinity);
        // v3 W4.1: once d is proved reached, no new row enters ahead of the target.
        if (deadlineGate(due, 'admits no new obligation until it is')) throw typed('deadline_unverified', `The ${kind} ${obligationId} would be due before the bridge can record it.`);
        // A batch slot of an admitted job is its claim, paid by the job's base unit: it charges
        // neither new occupancy nor a reserved unit. A clarification or reconcile of an admitted
        // job uses room reserved at admission; only excess obligations charge anew. A slot for a
        // job not yet admitted (no open/isolated job envelope) charges normally.
        const admittedSlot = kind === 'batch_slot' && job && (job.state === 'open' || job.state === 'isolated');
        // One exempt slot per admitted job: a job can be claimed once, so a second open slot
        // would be an unbounded exempt envelope. Refuse it; the open slot's plan sealing or
        // drain deadline ends it, and a later batch can then reserve its own.
        if (admittedSlot && db.prepare("SELECT 1 FROM settlement_envelopes WHERE kind='batch_slot' AND request_id=? AND state IN ('open','isolated') AND obligation_id<>?").get(requestId, obligationId)) {
          throw typed('settlement_capacity_full', `Job ${requestId} already has an open batch slot, so no second slot was reserved for it.`,
            { subreason: 'batch_slot_already_open', data: { code: 'settlement_capacity_full', subreason: 'batch_slot_already_open' } });
        }
        const reservedUsed = job && (kind === 'clarification' || kind === 'effect_reconcile')
          ? db.prepare(`SELECT count(*) n FROM settlement_envelopes WHERE request_id=? AND kind IN ${RESERVED_TRANSITION_KINDS} AND state IN ('open','isolated')`).get(requestId).n : Infinity;
        if (!admittedSlot && reservedUsed >= RESERVED_TRANSITIONS_PER_JOB) charge(job?.relationship ?? relationship, 1);
      }
      const e = insert({ kind, obligation_id: obligationId, request_id: requestId, owner_hash: job?.owner_hash ?? ownerHash,
        relationship: job?.relationship ?? relationship, due_ms: due }, backfill ? 'backfill' : 'admission');
      const handler = kindHandlers.get(kind);
      if (transition && handler && !clock.versionPaused() && provedReached(due)) {
        db.exec('SAVEPOINT settlement_inline');
        try {
          const outcome = handler(e)?.outcome;
          if (!SETTLEMENT_OUTCOMES.includes(outcome)) throw new Error(`disposition refused: outcome ${outcome}`);
          db.prepare("UPDATE settlement_envelopes SET state='settled',outcome=?,settled_at=? WHERE seq=? AND state='open'").run(outcome, store.stamp(), e.seq);
          db.exec('RELEASE settlement_inline');
        } catch {
          db.exec('ROLLBACK TO settlement_inline');
          db.exec('RELEASE settlement_inline');
        }
      }
      return db.prepare('SELECT * FROM settlement_envelopes WHERE seq=?').get(e.seq);
    },
    // The normal end of a non-job obligation, in its owner's transaction. Returns false if it was not open.
    settleObligationInTransaction(kind, obligationId, outcome) {
      if (!SETTLEMENT_OUTCOMES.includes(outcome)) throw new Error(`settlement: invalid outcome ${outcome}`);
      return db.prepare("UPDATE settlement_envelopes SET state='settled',outcome=?,settled_at=? WHERE kind=? AND obligation_id=? AND state='open'")
        .run(outcome, store.stamp(), kind, obligationId).changes === 1;
    },
    // The deadline drain calls handler(envelope) inside its per-row savepoint for a due row of this kind. It ends the
    // obligation in its own domain and returns { outcome } (one of SETTLEMENT_OUTCOMES). Throwing isolates that row.
    registerKind(kind, handler) {
      if (kind === 'job' || !SETTLEMENT_KINDS.includes(kind) || typeof handler !== 'function') throw new Error(`settlement: invalid handler for ${kind}`);
      kindHandlers.set(kind, handler);
    },
    // A job-state owner (for example parked questions) may end a due job its own way: hook(envelope, assignment)
    // returns null to leave the default (queued -> capacity_timeout, claimed -> execution_unknown) or
    // { outcome, end() }, where end() writes that owner's terminal state in the same savepoint.
    onJobDeadline(hook) {
      if (typeof hook !== 'function') throw new Error('settlement: invalid job deadline hook');
      jobDeadlineHooks.push(hook);
    },
    // A job's original hard deadline (epoch ms), or null when it has no envelope.
    deadlineMs(requestId) { return row(requestId)?.due_ms ?? null; },
    // The tenant a job belongs to, the owner scope of its sealed outputs (v3 W4.3 "opaque owner-scoped ID"). Its envelope
    // names it. A job with no envelope (finished before this table existed) is in the one tenant of v1 (Amendment 2).
    // null for a job that does not exist.
    tenantOf(requestId) {
      const e = db.prepare("SELECT tenant FROM settlement_envelopes WHERE kind='job' AND request_id=? ORDER BY seq DESC LIMIT 1").get(requestId);
      if (e) return e.tenant;
      return db.prepare('SELECT 1 FROM assignments WHERE request_id=?').get(requestId) ? LOCAL_TENANT : null;
    },
    // The tenant a job admitted now is charged to (reserveInTransaction), known before its envelope is written.
    admissionTenant: () => LOCAL_TENANT,
    // Open jobs with no envelope (made by an older binary, or before this table existed) get one from their original
    // submit time. Existing obligations are never refused or moved by a capacity check.
    backfillInTransaction() {
      const rows = db.prepare(`SELECT request_id,owner_hash,relationship_id,created_at FROM assignments a
        WHERE status IN ('queued','claimed') AND NOT EXISTS(SELECT 1 FROM settlement_envelopes e WHERE e.kind='job' AND e.request_id=a.request_id)`).all();
      for (const a of rows) insertEnvelope(a, 'backfill');
      return rows.length;
    },
    // Called inside the claim transaction before a new grant (claim, finish refill, policy acquire, handoff launch).
    assertClaimableInTransaction(requestId) {
      assertServiceOpen('grants no new claim until it is');
      let e = row(requestId);
      if (!e) {
        const a = db.prepare('SELECT request_id,owner_hash,relationship_id,created_at,status,target_worker FROM assignments WHERE request_id=?').get(requestId);
        if (!a || a.target_worker === 'unknown') return;
        // A finished (or cancelled) job is not claimable: refuse it here instead of inserting an open
        // envelope for work that already ended (M-459).
        if (a.status !== 'queued' && a.status !== 'claimed') throw new Error(`assignment ${a.status}`);
        e = insertEnvelope(a, 'claim');
      }
      if (e.state === 'isolated') throw typed('settlement_fault', `Job ${requestId} is held for repair after a settlement fault; it cannot be started.`);
      if (e.state === 'settled') return;
      // The early refusal keeps a start from racing the drain that will end the job. With no drain running (a Store
      // used as a library) nothing would end it, so refusing would only strand the job.
      const near = clockRequired() ? clock.assertGrant(e.due_ms, 'grants no new claim until it is') : null;
      if (near) {
        throw typed('deadline_unverified', near.reached
          ? `Job ${requestId} reached its settlement deadline ${new Date(e.due_ms).toISOString()}; the bridge ends it and grants no new start.`
          : `Job ${requestId} is too close to its settlement deadline ${new Date(e.due_ms).toISOString()} for a new start. This is an early gate refusal, not expiry.`, { gate: near.reached ? 'deadline_reached' : 'early_refusal' });
      }
    },
    // One drain opportunity: settle up to `budget` due envelopes, oldest (due_ms, seq) first, then prove the due index
    // empty or full-budget. Returns the request ids that this round ended by deadline.
    drain() {
      if (lastDrainTick !== null && tick() - lastDrainTick < cfg.intervalMs) return { status: 'not_due', ended: [] };
      armed = true;
      recovery.arm(tick());
      lastAttemptTick = tick();
      const startTick = lastAttemptTick;
      // v3 W4.1: a version-unverified profile pauses its normal drain until the operator reconciles it.
      if (clock.versionPaused()) { lastError = 'settlement_version_unverified'; return { status: 'paused', reason: lastError, ended: [] }; }
      const o = observer();
      const ended = [];
      let receipt, witness;
      try {
        const round = store.transaction(() => {
          const m = meta();
          // Freeze both clocks and the bounded cohort. The authority cutoff
          // never expands while a round is in progress.
          const interval = clock.advanceInTransaction({ quiet: nothingOpen() });
          if (interval.reason === 'clock_sample_unreadable') return { clockUnreadable:true };
          const cutoff = Math.max(Math.floor(interval.L), m.cutoff_ms);
          const now = store.nowMs();
          const oldestDue = db.prepare("SELECT min(due_ms) due FROM settlement_envelopes WHERE tenant=? AND state='open' AND due_ms<=?").get(LOCAL_TENANT, cutoff).due;
          const due = db.prepare(`SELECT seq,integrity FROM settlement_envelopes WHERE ${READY} ORDER BY due_ms,seq LIMIT ?`)
            .all(LOCAL_TENANT, cutoff, now, cfg.budget);
          return { incarnation: m.incarnation, step: m.opportunity_seq + 1, cutoff, now, due, oldestDue };
        });
        if (round.clockUnreadable) {
          lastError = 'clock_sample_unreadable';
          return { status:'unverified', reason:lastError, ended:[] };
        }
        const { incarnation, step, cutoff, now, due, oldestDue } = round;
        const assertRound = () => {
          const m = meta();
          if (m.incarnation !== incarnation || m.opportunity_seq + 1 !== step || clock.read().L < cutoff)
            throw unverified('drain opportunity changed before it could be verified');
        };
        const removed = [], lateness = [];
        for (const selected of due) {
          const rowEnded = [];
          const settled = store.transaction(() => {
            assertRound();
            if (clock.versionPaused()) return null;
            const e = db.prepare(`SELECT * FROM settlement_envelopes WHERE seq=? AND ${READY}`)
              .get(selected.seq, LOCAL_TENANT, cutoff, now);
            // Another terminal path may have ended the row while we released
            // the writer. Never count it as our transition or replace it.
            if (!e) return false;
            if (e.integrity !== selected.integrity)
              throw unverified(`envelope ${e.seq} changed after the drain captured it`);
            return settleOne(e, rowEnded, now) ? store.nowMs() - e.due_ms : false;
          });
          if (settled === null) break;
          if (settled !== false) {
            // Claims, notices and waiter results count only after this row
            // commits, even if a subsequent row or the round proof fails.
            ended.push(...rowEnded);
            removed.push(`e${selected.seq}`);
            lateness.push(settled);
          }
        }
        receipt = store.transaction(() => {
          assertRound();
          const paused = clock.versionPaused();
          const empty = !db.prepare(`SELECT 1 FROM settlement_envelopes WHERE ${DUE} LIMIT 1`).get(LOCAL_TENANT, cutoff);
          const deferred = db.prepare(`SELECT count(*) n FROM settlement_envelopes e JOIN settlement_retries r ON r.seq=e.seq
            WHERE e.tenant=? AND e.state='open' AND e.due_ms<=? AND r.next_ms>?`).get(LOCAL_TENANT, cutoff, now).n;
          // The clock row carries every cutoff, so a round that ended nothing and again finds nothing due is only counted.
          const saved = removed.length > 0 || empty !== (meta().empty === 1) || receiptTick === null || startTick - receiptTick >= W4_QUIET_SAVE_MS;
          if (saved) db.prepare('UPDATE settlement_service SET opportunity_seq=?,cutoff_ms=?,removed=?,empty=?,at=? WHERE id=1')
            .run(step, cutoff, removed.length, empty ? 1 : 0, store.stamp());
          clock.afterRoundInTransaction({ cutoff, empty });
          return { status: 'committed', tenant: LOCAL_TENANT, step, cutoff, now, removed, empty, deferred, paused, lateness, saved,
            oldestDueAgeMs: oldestDue == null ? null : now - oldestDue };
        });
        if (receipt.saved) { unsavedRounds = 0; receiptTick = startTick; } else unsavedRounds++;
        if (receipt.paused) { lastError = 'settlement_version_unverified'; return { status: 'paused', reason: lastError, ended }; }
        // An independent read of the due index after commit is the witness for the round.
        const seqs = receipt.removed.map(id => Number(id.slice(1)));
        const stillOpen = new Set(seqs.length ? db.prepare(`SELECT seq FROM settlement_envelopes WHERE state='open' AND seq IN (${seqs.map(() => '?').join(',')})`).all(...seqs).map(r => r.seq) : []);
        const oldest = db.prepare(`SELECT min(due_ms) due FROM settlement_envelopes WHERE ${DUE}`).get(LOCAL_TENANT, receipt.cutoff).due;
        witness = { source: 'independent-index', tenant: LOCAL_TENANT, tick: o.tick, step: receipt.step, cutoff: receipt.cutoff,
          removed: receipt.removed.filter((_, i) => !stillOpen.has(seqs[i])),
          oldestDueSince: oldest == null ? null : Math.max(0, o.tick - (store.nowMs() - oldest)) };
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 200);
        return { status: 'unverified', reason: lastError, ended };
      }
      service.heartbeat(o, receipt.step);
      const verdict = service.observeRound(o, receipt, witness);
      if (verdict.status !== 'verified') {
        // A due row in retry backoff is neither removed nor absent, so the round cannot prove the tenant empty (v3:330).
        lastError = receipt.deferred && !receipt.empty
          ? `settlement_retry_deferred: ${receipt.deferred} due row(s) wait out a retry backoff after a transient refusal`
          : 'drain round not verified by the due index';
        return { status: 'unverified', reason: lastError, ended, deferred: receipt.deferred };
      }
      lastError = null;
      lastDrainTick = o.tick;
      meter.record({ start: startTick, end: tick(), removed: receipt.removed.length, empty: receipt.empty,
        oldestDueAgeMs: receipt.oldestDueAgeMs, latenessMs: receipt.lateness });
      return { status: 'verified', step: receipt.step, removed: receipt.removed.length, empty: receipt.empty, deferred: receipt.deferred, ended };
    },
    // v3 W4.1 lazy settle: an authorized read closes the exact due original through the same normal or fault transition,
    // granting nothing. 'unknown' when the clock cannot prove the deadline reached or the writer cannot commit.
    settleDueOriginal(requestId) {
      const e = row(requestId);
      if (!e) return null;
      if (e.state !== 'open') return { settlement: e.state, outcome: e.outcome };
      if (clock.versionPaused()) return { settlement: 'unknown', reason: 'settlement_version_unverified' };
      const v = clock.read();
      if (!(v.L >= e.due_ms)) return v.U < e.due_ms ? { settlement: 'open' } : { settlement: 'unknown', reason: v.status === 'verified' ? 'deadline_unverified' : 'clock_unverified' };
      const ended = [];
      try {
        store.transaction(() => {
          const now = store.nowMs();
          // A row waiting out a retry backoff is attempted again only by the drain.
          const fresh = db.prepare(`SELECT * FROM settlement_envelopes WHERE seq=? AND ${READY}`).get(e.seq, LOCAL_TENANT, Number.MAX_SAFE_INTEGER, now);
          if (fresh) settleOne(fresh, ended, now);
        });
      } catch (error) {
        return { settlement: 'unknown', reason: 'writer_unverified' };
      }
      const after = row(requestId);
      // Still open: a transient refusal is waiting for its next attempt, so the writer has not proved the end.
      if (after.state === 'open') return { settlement: 'unknown', reason: 'writer_unverified' };
      return { settlement: after.state, outcome: after.outcome, ended };
    },
    // Indexed recovery for attached waiters, even if the caller never got a round receipt.
    terminalNotice(requestId) {
      return db.prepare(`SELECT 1 FROM settlement_terminal_notices n
        JOIN settlement_envelopes e ON e.seq=n.seq AND e.request_id=n.request_id
        JOIN assignments a ON a.request_id=n.request_id
        WHERE n.request_id=? AND e.state='settled' AND a.status IN ${TERMINAL}
          AND (a.relationship_id IS NULL OR EXISTS(SELECT 1 FROM relationships r
            WHERE r.relationship_id=a.relationship_id AND r.ended_at IS NULL))
          AND NOT EXISTS (SELECT 1 FROM job_deletions d WHERE d.request_id=n.request_id)`).get(requestId)!==undefined;
    },
    // The authority interval from this one clock instance. W1 allocator holds and lease release read it too (src/allocator-holds.mjs).
    readClock: () => clock.read(),
    saveClockInTransaction: () => clock.saveHighWaterInTransaction(),
    acknowledgeIncident: (id, by) => clock.acknowledge(id, by),
    attestClock: by => clock.attest(by),
    reconcileVersion: by => clock.reconcileVersion(by),
    // The operator reconciles the exact original of one repair-held job: verify it under its original scope, apply
    // the drain's own per-row disposition in one transaction, and link one repair receipt to the fault. No
    // re-dispatch, no effect, no authority renewal; an exact replay returns the same receipt.
    reconcile(requestId, by) {
      return store.transaction(() => {
        const existing = row(requestId);
        const replay = existing ? receiptFor(existing.seq, 'reconcile') : null;
        if (replay) {
          // Heal a fault reconciled before its incident was closed: the repair receipt ends the fault.
          db.prepare('UPDATE settlement_incidents SET acked_at=coalesce(acked_at,?),acked_by=coalesce(acked_by,?),closed_at=coalesce(closed_at,?) WHERE incident_id=(SELECT incident_id FROM settlement_faults WHERE seq=?)')
            .run(store.stamp(), String(by ?? 'operator'), store.stamp(), existing.seq);
          return { ...replay, state: existing.state, outcome: existing.outcome };
        }
        const { e, fault } = heldEnvelope(requestId);
        const { proof } = verifyOriginal(e);
        const ended = [];
        try { settleNormally(e, ended); } catch (error) {
          if (storageFailure(error) || error?.settlementStorage) throw error;
          throw typed('settlement_repair_unreadable', `Job ${requestId} still cannot be settled (${String(error?.message ?? error).slice(0, 200)}), so it stays held for repair and keeps its charge.`);
        }
        const after = row(requestId);
        if (after?.state !== 'settled' || after.outcome == null)
          throw typed('settlement_repair_unreadable', `Job ${requestId} did not settle under its normal disposition, so it stays held for repair and keeps its charge.`);
        const recorded = recordReceipt(e.seq, 'reconcile', requestId, by, after.outcome, proof);
        // The repair receipt is the end of this fault: acknowledge and close its incident in the same
        // transaction, so reminders/escalation stop and status no longer lists it open.
        db.prepare('UPDATE settlement_incidents SET acked_at=coalesce(acked_at,?),acked_by=coalesce(acked_by,?),closed_at=coalesce(closed_at,?) WHERE incident_id=?')
          .run(store.stamp(), String(by ?? 'operator'), store.stamp(), fault.incident_id);
        if (recorded.replay) return { ...recorded.receipt, state: after.state, outcome: after.outcome };
        return { ...recorded.receipt, state: after.state, outcome: after.outcome, ended };
      });
    },
    // The operator attests that the tenant remains unable to admit: one receipt on the fault, shown as administrative
    // non-resolution. The row stays isolated and keeps its charge; only exact reconciliation releases it.
    attestUnable(requestId, by) {
      return store.transaction(() => {
        const existing = row(requestId);
        const replay = existing ? receiptFor(existing.seq, 'attest-unable') : null;
        // A replay after a later reconcile reports the row as it is now: no longer an open non-resolution.
        if (replay) {
          db.prepare('UPDATE settlement_incidents SET acked_at=coalesce(acked_at,?),acked_by=coalesce(acked_by,?) WHERE incident_id=(SELECT incident_id FROM settlement_faults WHERE seq=?)')
            .run(store.stamp(), String(by ?? 'operator'), existing.seq);
          return { ...replay, administrative_non_resolution: existing.state === 'isolated', state: existing.state, outcome: existing.outcome };
        }
        const { e, fault } = heldEnvelope(requestId);
        const recorded = recordReceipt(e.seq, 'attest-unable', requestId, by, null, null);
        // Attesting acknowledges the fault incident (stopping reminders/escalation) but leaves it open:
        // the row is still held for repair and keeps its charge.
        db.prepare('UPDATE settlement_incidents SET acked_at=coalesce(acked_at,?),acked_by=coalesce(acked_by,?) WHERE incident_id=?')
          .run(store.stamp(), String(by ?? 'operator'), fault.incident_id);
        const after = row(requestId);
        return { ...recorded.receipt, state: after.state, outcome: after.outcome };
      });
    },
    // After each drain attempt (server maintain): a held gate opens one service incident with its reason; a verified
    // round with the gate qualified again closes it (v3:334, v3:357). A version pause has its own incident.
    noteService(round) {
      const g = gate();
      const held = g.status === 'held' && !clock.versionPaused();
      return clock.noteService({ held, restored: round?.status === 'verified' && g.status === 'qualified',
        detail: held ? `${g.reason}${lastError ? `; last drain error: ${lastError}` : ''}`.slice(0, 300) : null });
    },
    pendingIncidentNotices: () => clock.pendingNotices(),
    markIncidentNotice: (id, stage, monitor) => clock.markNotice(id, stage, monitor),
    view(requestId) {
      const e = row(requestId);
      if (!e) return null;
      const receipts = repairReceipts(e.seq);
      return { state: e.state, outcome: e.outcome, due_at: new Date(e.due_ms).toISOString(), settled_at: e.settled_at,
        ...(receipts.length ? { repair_receipts: receipts,
          administrative_non_resolution: e.state === 'isolated' && receipts.some(r => r.action === 'attest-unable') } : {}) };
    },
    // Weighted occupancy (open envelopes plus unused reserved transition room) for callers that must pre-check a multi-slot reservation.
    weightedOccupancy: relationship => occupancy(relationship ?? null).weighted,
    relationshipCapacity,
    status() {
      const own = occupancy();
      const m = meta();
      const oldest = db.prepare("SELECT min(due_ms) due FROM settlement_envelopes WHERE tenant=? AND state='open'").get(LOCAL_TENANT).due;
      const g = gate();
      // v3 W4.1: a cap cut never discards or moves an obligation; intake stays closed until occupancy is below the cap.
      // M-514: weighted occupancy includes unused reserved transition room; excess transitions can exceed capacity.
      // M-247 (v3:334): intake is derived from the same checks a submit runs, in the same order
      // (held service gate, version pause, recovery backlog, capacity), so status never shows
      // intake open while every submit is being refused.
      const intake = g.status === 'held' ? 'settlement_service_unverified'
        : clock.versionPaused() ? 'settlement_version_unverified'
        : clockRequired() && clock.read().status !== 'verified' ? 'clock_unverified'
        : recovery.held(tick()) ? RECOVERY_REASON
        : own.weighted + 1 + RESERVED_TRANSITIONS_PER_JOB > cfg.capacity ? 'closed_until_capacity' : 'open';
      return { capacity: cfg.capacity, open: own.n - (own.isolated ?? 0), isolated: own.isolated ?? 0,
        ...(own.weighted > cfg.capacity ? { over_capacity: own.weighted - cfg.capacity } : {}),
        intake, ...clock.status(),
        next_due_at: oldest == null ? null : new Date(oldest).toISOString(), opportunity: m.opportunity_seq,
        service: g.status === 'held' ? `held:${g.reason}` : g.status, ...(lastError ? { last_error: lastError } : {}),
        ...(recovery.status(tick()) ? { recovery: recovery.status(tick()) } : {}),
        ...(lastAttemptTick === null ? {} : { last_attempt_ms_ago: tick() - lastAttemptTick }),
        // A qualified widened interval can lag true time by its whole maximum width. The meter
        // still labels this a configured/sample bound, not proof of observed on-time settlement.
        drain_bound: meter.view({ capacity: cfg.capacity, budget: cfg.budget,
          clockUncertaintyMs: cfg.elapsedWitness === false ? cfg.clockUncertaintyMs
            : 2 * (cfg.clockUncertaintyMs + W4_CLOCK_MAX_GROWTH_MS) }) };
    },
    unalertedFaults() {
      return db.prepare('SELECT kind,obligation_id,request_id,incident_id,repair_class,at FROM settlement_faults WHERE alerted_at IS NULL ORDER BY seq LIMIT 20').all();
    },
    // Marks faults by incident id once the owner alert was delivered.
    markFaultsAlerted(incidentIds) {
      const mark = db.prepare('UPDATE settlement_faults SET alerted_at=? WHERE incident_id=? AND alerted_at IS NULL');
      for (const id of incidentIds) mark.run(store.stamp(), id);
    },
  };
}
