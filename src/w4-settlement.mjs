// W4.1 on the running bridge: every admitted job gets one settlement envelope in the transaction that admits it, and
// the envelope reaches exactly one typed end. A normal end (finish, cancel, expiry) settles it in the same transaction
// through a trigger; otherwise the deadline drain settles it at its original hard deadline. One bad job record is
// fault-isolated without stopping the drain. Claims, refills and launches check the drain's health (w4-service-health)
// and the job's envelope before granting a new right.
//
// Single tenant (v3 W4.1 amendment): one owner per bridge, so the tenant is the constant LOCAL_TENANT and its capacity
// N_i is the bridge's settlement capacity. Relationship caps N_i,r apply per worker relationship.
import { createHash, randomUUID } from 'node:crypto';
import { createW4ServiceReference } from './w4-service-health.mjs';
import { refusalText } from './requester-advice.mjs';

export const LOCAL_TENANT = 'local';
const ELAPSED = 'store-elapsed';
const ENVELOPE_VERSION = 1;
const DAY = 86_400_000;
// Illustrative, unmeasured values (v3 W4.4 P3-2). The horizon is the longest lease or run cap Dalan allows (7 days)
// plus one day; the longest job the live bridge has ever run took 8.6 hours from submit to report.
export const SETTLEMENT_DEFAULTS = Object.freeze({
  capacity: 1024, horizonMs: 8 * DAY, budget: 16, intervalMs: 5_000,
  maxDrainAgeMs: 60_000, maxOldestDueAgeMs: 60_000, clockUncertaintyMs: 2_000,
});
const TERMINAL = "('finished','cancelled')";

const schema = `
CREATE TABLE IF NOT EXISTS settlement_service(
  id INTEGER PRIMARY KEY CHECK(id=1), incarnation TEXT NOT NULL, opportunity_seq INTEGER NOT NULL,
  cutoff_ms INTEGER NOT NULL, removed INTEGER NOT NULL, empty INTEGER NOT NULL, at TEXT
);
CREATE TABLE IF NOT EXISTS settlement_envelopes(
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  request_id TEXT NOT NULL UNIQUE REFERENCES assignments(request_id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK(kind='job'), tenant TEXT NOT NULL, owner_hash TEXT NOT NULL, relationship TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK(generation>=1), due_ms INTEGER NOT NULL,
  due_source TEXT NOT NULL CHECK(due_source IN ('admission','backfill','claim')),
  incarnation TEXT NOT NULL, fence_ref TEXT, version INTEGER NOT NULL, integrity TEXT NOT NULL, admitted_at TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('open','settled','isolated')),
  outcome TEXT CHECK(outcome IN ('completed','failed','blocked','finished','cancelled','expired',
    'capacity_timeout','execution_unknown','settlement_fault')),
  settled_at TEXT
);
CREATE INDEX IF NOT EXISTS settlement_due ON settlement_envelopes(tenant,state,due_ms,seq);
CREATE INDEX IF NOT EXISTS settlement_relationship ON settlement_envelopes(tenant,relationship,state);
CREATE TABLE IF NOT EXISTS settlement_faults(
  request_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, incident_id TEXT NOT NULL UNIQUE,
  repair_class TEXT NOT NULL CHECK(repair_class IN ('job_record_unreadable','disposition_refused')),
  at TEXT NOT NULL, alerted_at TEXT
);
CREATE TRIGGER IF NOT EXISTS settlement_terminal AFTER UPDATE OF status ON assignments
WHEN NEW.status IN ${TERMINAL} AND OLD.status NOT IN ${TERMINAL}
BEGIN
  UPDATE settlement_envelopes SET state='settled', settled_at=strftime('%Y-%m-%dT%H:%M:%fZ','now'),
    outcome=CASE WHEN NEW.status='cancelled' THEN CASE WHEN NEW.cancelled_reason='expired' THEN 'expired' ELSE 'cancelled' END
      ELSE COALESCE((SELECT outcome FROM reports WHERE request_id=NEW.request_id AND late=0
        AND outcome IN ('completed','failed','blocked') ORDER BY created_at DESC LIMIT 1),'finished') END
  WHERE request_id=NEW.request_id AND state='open';
END;
CREATE TRIGGER IF NOT EXISTS settlement_fence_insert AFTER INSERT ON claims BEGIN
  UPDATE settlement_envelopes SET fence_ref=NEW.claim_id||':'||NEW.epoch WHERE request_id=NEW.request_id;
END;
CREATE TRIGGER IF NOT EXISTS settlement_fence_update AFTER UPDATE OF claim_id,epoch ON claims BEGIN
  UPDATE settlement_envelopes SET fence_ref=NEW.claim_id||':'||NEW.epoch WHERE request_id=NEW.request_id;
END;`;

// Additive and idempotent, like the other unnumbered tables: an older binary opens the database and ignores them,
// and its terminal writes still settle envelopes through the trigger.
export function migrateSettlement(db) {
  db.exec(schema);
  db.prepare('INSERT OR IGNORE INTO settlement_service VALUES(1,?,0,0,0,1,NULL)').run(`inc_${randomUUID()}`);
}

const integrityOf = e => createHash('sha256').update(JSON.stringify([e.version, e.request_id, e.kind, e.tenant,
  e.owner_hash, e.relationship, e.generation, e.due_ms, e.incarnation])).digest('hex');

// SQLite primary result codes that mean the Store itself failed, not one job's record (v3 W4.1: a storage failure
// is not a corrupt business row). BUSY, LOCKED, NOMEM, READONLY, INTERRUPT, IOERR, CORRUPT, FULL, CANTOPEN, NOTADB.
const STORAGE_CODES = new Set([5, 6, 7, 8, 9, 10, 11, 13, 14, 26]);
const storageFailure = e => e?.code === 'ERR_SQLITE_ERROR' && STORAGE_CODES.has((e.errcode ?? 0) & 0xff);
const unverified = detail => Object.assign(new Error(detail), { settlementStorage: true });

const typed = (code, detail, extra = {}) =>
  Object.assign(new Error(refusalText(code, detail)), { code, ...extra });

export function limitsSettlement(limits = {}) {
  const out = {};
  if (limits.settlementCapacity !== undefined) out.capacity = limits.settlementCapacity;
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
  // The gate arms at the first drain attempt. The bridge starts its drain at boot (server maintain), so a running bridge
  // is always gated; a Store used as a library with no drain has no settlement service to check.
  let armed = false, lastAttemptTick = null, lastError = null, lastDrainTick = null;
  const row = id => db.prepare('SELECT * FROM settlement_envelopes WHERE request_id=?').get(id);
  const meta = () => db.prepare('SELECT * FROM settlement_service WHERE id=1').get();
  const occupancy = (relationship = null) => relationship === null
    ? db.prepare("SELECT count(*) n, sum(state='isolated') isolated FROM settlement_envelopes WHERE tenant=? AND state IN ('open','isolated')").get(LOCAL_TENANT)
    : db.prepare("SELECT count(*) n FROM settlement_envelopes WHERE tenant=? AND relationship=? AND state IN ('open','isolated')").get(LOCAL_TENANT, relationship);

  function insertEnvelope(assignment, dueSource) {
    const e = {
      version: ENVELOPE_VERSION, request_id: assignment.request_id, kind: 'job', tenant: LOCAL_TENANT,
      owner_hash: assignment.owner_hash ?? '', relationship: assignment.relationship_id ?? 'direct', generation: 1,
      due_ms: Date.parse(assignment.created_at) + cfg.horizonMs, incarnation: meta().incarnation,
    };
    if (!Number.isSafeInteger(e.due_ms)) throw new Error(`settlement: unreadable created_at for ${e.request_id}`);
    db.prepare(`INSERT INTO settlement_envelopes(request_id,kind,tenant,owner_hash,relationship,generation,due_ms,due_source,
      incarnation,version,integrity,admitted_at,state) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,'open')`)
      .run(e.request_id, e.kind, e.tenant, e.owner_hash, e.relationship, e.generation, e.due_ms, dueSource,
        e.incarnation, e.version, integrityOf(e), store.stamp());
    return row(e.request_id);
  }

  // The observed health of the drain: qualified, unarmed, or held with a reason.
  function gate() {
    if (!armed) return { status: 'unarmed' };
    const o = observer();
    const oldest = db.prepare("SELECT min(due_ms) due FROM settlement_envelopes WHERE tenant=? AND state='open' AND due_ms<=?")
      .get(LOCAL_TENANT, store.nowMs()).due;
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
  }

  return {
    config: cfg,
    gate,
    // Called inside the admitting transaction, after the assignment row exists and before any receipt.
    reserveInTransaction(requestId) {
      if (!db.isTransaction) throw new Error('transaction_required');
      assertServiceOpen('admits no new job until it is');
      const a = db.prepare('SELECT request_id,owner_hash,relationship_id,created_at FROM assignments WHERE request_id=?').get(requestId);
      const own = occupancy();
      if (own.n + 1 > cfg.capacity) {
        const held = own.isolated ?? 0;
        throw typed('settlement_capacity_full', `This bridge already holds ${own.n} of ${cfg.capacity} open jobs${held ? `, ${held} of them held for repair after a settlement fault` : ''}.`,
          { subreason: held ? 'repair_held_capacity' : null });
      }
      const relationship = a.relationship_id ?? 'direct';
      const capR = Math.min(cfg.relationshipCapacity ?? cfg.capacity, cfg.capacity);
      if (occupancy(relationship).n + 1 > capR) throw typed('settlement_capacity_full', `This worker relationship already holds ${capR} open jobs.`, { scope: 'relationship' });
      return insertEnvelope(a, 'admission');
    },
    // Open jobs with no envelope (made by an older binary, or before this table existed) get one from their original
    // submit time. Existing obligations are never refused or moved by a capacity check.
    backfillInTransaction() {
      const rows = db.prepare(`SELECT request_id,owner_hash,relationship_id,created_at FROM assignments a
        WHERE status IN ('queued','claimed') AND NOT EXISTS(SELECT 1 FROM settlement_envelopes e WHERE e.request_id=a.request_id)`).all();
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
        e = insertEnvelope(a, 'claim');
      }
      if (e.state === 'isolated') throw typed('settlement_fault', `Job ${requestId} is held for repair after a settlement fault; it cannot be started.`);
      if (e.state === 'settled') return;
      // The early refusal keeps a start from racing the drain that will end the job. With no drain running (a Store
      // used as a library) nothing would end it, so refusing would only strand the job.
      if (armed && store.nowMs() + cfg.clockUncertaintyMs >= e.due_ms) {
        throw typed('deadline_unverified', `Job ${requestId} is too close to its settlement deadline ${new Date(e.due_ms).toISOString()} for a new start. This is an early refusal, not expiry.`);
      }
    },
    // One drain opportunity: settle up to `budget` due envelopes, oldest (due_ms, seq) first, then prove the due index
    // empty or full-budget. Returns the request ids that this round ended by deadline.
    drain() {
      if (lastDrainTick !== null && tick() - lastDrainTick < cfg.intervalMs) return { status: 'not_due', ended: [] };
      armed = true;
      lastAttemptTick = tick();
      const o = observer();
      const ended = [];
      let receipt;
      try {
        receipt = store.transaction(() => {
          const m = meta();
          const step = m.opportunity_seq + 1;
          const cutoff = Math.max(store.nowMs() - cfg.clockUncertaintyMs, m.cutoff_ms);
          const due = db.prepare("SELECT * FROM settlement_envelopes WHERE tenant=? AND state='open' AND due_ms<=? ORDER BY due_ms,seq LIMIT ?")
            .all(LOCAL_TENANT, cutoff, cfg.budget);
          const removed = [];
          for (const e of due) {
            if (e.version !== ENVELOPE_VERSION || integrityOf(e) !== e.integrity) throw unverified(`envelope ${e.seq} failed its integrity check`);
            db.exec('SAVEPOINT settlement_row');
            let fault = null;
            try {
              const a = db.prepare('SELECT status,payload,cancelled_reason FROM assignments WHERE request_id=?').get(e.request_id);
              if (!a) throw new Error('job record missing');
              JSON.parse(a.payload);
              if (a.status === 'queued' || a.status === 'claimed') {
                // Mark the typed end first; the cancel's own terminal trigger then finds nothing open to overwrite.
                db.prepare("UPDATE settlement_envelopes SET state='settled',outcome=?,settled_at=? WHERE seq=? AND state='open'")
                  .run(a.status === 'queued' ? 'capacity_timeout' : 'execution_unknown', store.stamp(), e.seq);
                store.cancelInTransaction(e.request_id, 'settlement_deadline', 'system');
                ended.push(e.request_id);
              } else if (a.status === 'finished' || a.status === 'cancelled') {
                // Already ended under another path: a reread, not a fault.
                db.prepare("UPDATE settlement_envelopes SET state='settled',outcome=?,settled_at=? WHERE seq=? AND state='open'")
                  .run(a.status === 'cancelled' ? (a.cancelled_reason === 'expired' ? 'expired' : 'cancelled') : 'finished', store.stamp(), e.seq);
              } else throw new Error(`unknown job state ${a.status}`);
              db.exec('RELEASE settlement_row');
            } catch (error) {
              db.exec('ROLLBACK TO settlement_row');
              db.exec('RELEASE settlement_row');
              if (storageFailure(error) || error?.settlementStorage) throw error;
              fault = error;
            }
            if (fault) {
              const isolated = db.prepare("UPDATE settlement_envelopes SET state='isolated',outcome='settlement_fault',settled_at=? WHERE seq=? AND state='open'")
                .run(store.stamp(), e.seq);
              if (isolated.changes !== 1) throw unverified(`envelope ${e.seq} changed during its fault transition`);
              db.prepare('INSERT INTO settlement_faults(request_id,seq,incident_id,repair_class,at) VALUES(?,?,?,?,?)')
                .run(e.request_id, e.seq, `inc_${randomUUID()}`,
                  /job record|JSON|unknown job state/.test(String(fault?.message)) ? 'job_record_unreadable' : 'disposition_refused', store.stamp());
            }
            removed.push(`e${e.seq}`);
          }
          const empty = !db.prepare("SELECT 1 FROM settlement_envelopes WHERE tenant=? AND state='open' AND due_ms<=? LIMIT 1").get(LOCAL_TENANT, cutoff);
          db.prepare('UPDATE settlement_service SET opportunity_seq=?,cutoff_ms=?,removed=?,empty=?,at=? WHERE id=1')
            .run(step, cutoff, removed.length, empty ? 1 : 0, store.stamp());
          return { status: 'committed', tenant: LOCAL_TENANT, step, cutoff, removed, empty };
        });
      } catch (error) {
        lastError = String(error?.message ?? error).slice(0, 200);
        return { status: 'unverified', reason: lastError, ended: [] };
      }
      // An independent read of the due index after commit is the witness for the round.
      const seqs = receipt.removed.map(id => Number(id.slice(1)));
      const stillOpen = new Set(seqs.length ? db.prepare(`SELECT seq FROM settlement_envelopes WHERE state='open' AND seq IN (${seqs.map(() => '?').join(',')})`).all(...seqs).map(r => r.seq) : []);
      const oldest = db.prepare("SELECT min(due_ms) due FROM settlement_envelopes WHERE tenant=? AND state='open' AND due_ms<=?").get(LOCAL_TENANT, receipt.cutoff).due;
      const witness = { source: 'independent-index', tenant: LOCAL_TENANT, tick: o.tick, step: receipt.step, cutoff: receipt.cutoff,
        removed: receipt.removed.filter((_, i) => !stillOpen.has(seqs[i])),
        oldestDueSince: oldest == null ? null : Math.max(0, o.tick - (store.nowMs() - oldest)) };
      service.heartbeat(o, receipt.step);
      const verdict = service.observeRound(o, receipt, witness);
      if (verdict.status !== 'verified') {
        lastError = 'drain round not verified by the due index';
        return { status: 'unverified', reason: lastError, ended };
      }
      lastError = null;
      lastDrainTick = o.tick;
      return { status: 'verified', step: receipt.step, removed: receipt.removed.length, empty: receipt.empty, ended };
    },
    view(requestId) {
      const e = row(requestId);
      if (!e) return null;
      return { state: e.state, outcome: e.outcome, due_at: new Date(e.due_ms).toISOString(), settled_at: e.settled_at };
    },
    status() {
      const own = occupancy();
      const m = meta();
      const oldest = db.prepare("SELECT min(due_ms) due FROM settlement_envelopes WHERE tenant=? AND state='open'").get(LOCAL_TENANT).due;
      const g = gate();
      return { capacity: cfg.capacity, open: own.n - (own.isolated ?? 0), isolated: own.isolated ?? 0,
        next_due_at: oldest == null ? null : new Date(oldest).toISOString(), opportunity: m.opportunity_seq,
        service: g.status === 'held' ? `held:${g.reason}` : g.status, ...(lastError ? { last_error: lastError } : {}),
        ...(lastAttemptTick === null ? {} : { last_attempt_ms_ago: tick() - lastAttemptTick }) };
    },
    unalertedFaults() {
      return db.prepare('SELECT request_id,incident_id,repair_class,at FROM settlement_faults WHERE alerted_at IS NULL ORDER BY seq LIMIT 20').all();
    },
    markFaultsAlerted(ids) {
      const mark = db.prepare('UPDATE settlement_faults SET alerted_at=? WHERE request_id=? AND alerted_at IS NULL');
      for (const id of ids) mark.run(store.stamp(), id);
    },
  };
}
