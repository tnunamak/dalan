// W4.2 on the running bridge: the returning poll-only worker (v3 W4.2 "Returning poll-only worker" and "Do not expose
// blocked metadata", with Amendment 2 for v1).
//
// A worker that ran a job, went silent and polls again finds its own held claims (the resume entries of a listing).
// That listing is a poll reply, so it is scoped and bounded here:
// - The logical tuple is (tenant, relationship, class, credential generation). The generation is what the claim was
//   granted under and the Store already records it: the built-in connection (claims.connection_id), or the subject
//   when there is no built-in connection. v1 has no W6 continuity attestation, so a credential renewal (a new grant
//   or a re-pairing, which is a new connection) starts a fresh tuple: the renewed credential never sees, resumes or
//   takes over the old tuple's held claim, and the job's original deadline stays in the settlement drain.
// - One poll scans only its own tuples: at most K tuples (classes) and R held claims per tuple, each in deadline order
//   (due_ms, seq) of the job's settlement envelope, within the scan budget P. A held claim is offered for resume only
//   while its deadline is more than P plus the clock uncertainty away; the claim that follows is still gated by the
//   settlement envelope (U < d) and by the same tuple check at commit.
// - A poll never learns about another tuple's held claims: no IDs, counts or reasons. The authorized original
//   requester reads the typed state (blocked_binding_changed, eligibility_unverified) on the owner read of the job.
// - A poll whose principal has no stable identity is refused as principal_unverified.
import { performance } from 'node:perf_hooks';
import { LOCAL_TENANT } from './w4-settlement.mjs';
import { refusalText } from './requester-advice.mjs';

// v3 W4.2 illustrative values (R=16, K=4, P=2s), unmeasured: "to be measured with drain reservation".
export const RETURNING_POLL_LIMITS = Object.freeze({ tuplesPerPoll: 4, membersPerTuple: 16, scanBudgetMs: 2_000 });
export const RETURNING_POLL_FINDINGS = Object.freeze(['blocked_binding_changed', 'eligibility_unverified']);
// A job submitted with no worker relationship carries this envelope relationship; it is bound to no relationship.
const UNBOUND_RELATIONSHIP = 'direct';

const schema = `
CREATE TABLE IF NOT EXISTS returning_poll_findings(
  request_id TEXT NOT NULL, claim_id TEXT NOT NULL,
  code TEXT NOT NULL CHECK(code IN ('blocked_binding_changed','eligibility_unverified')),
  reason TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(request_id, claim_id, code)
);
CREATE TRIGGER IF NOT EXISTS returning_poll_findings_job_deleted AFTER DELETE ON assignments BEGIN
  DELETE FROM returning_poll_findings WHERE request_id=OLD.request_id;
END;`;

// Additive and idempotent; an older binary ignores the table.
export function migrateReturningPoll(db) { db.exec(schema); }

const typed = (code, detail) => Object.assign(new Error(refusalText(code, detail)), { code });
const generationOf = (connectionId, subject) =>
  connectionId === '' ? null
    : typeof connectionId === 'string' ? `connection:${connectionId}`
      : typeof subject === 'string' && subject ? `subject:${subject}` : null;

// The credential generation of a poll. A built-in principal is identified by its connection only.
export function pollGeneration(principal) {
  if (!principal || typeof principal !== 'object') return null;
  if (principal.builtin) return typeof principal.connection_id === 'string' && principal.connection_id.trim() ? `connection:${principal.connection_id}` : null;
  // M-383: a non-built-in tuple is keyed on the credential generation as well as the subject, so a re-pairing
  // (a new client/connection credential) under the same subject starts a fresh tuple and never sees the old
  // tuple's held claim. A principal naming no credential keeps the subject-only generation.
  const credential = [principal.connection_id, principal.client_id].find(v => typeof v === 'string' && v.trim());
  if (credential) return typeof principal.subject === 'string' && principal.subject ? `subject:${principal.subject}:credential:${credential}` : `credential:${credential}`;
  return generationOf(null, principal.subject);
}
// For a reply that follows a committed call (a claim or finish hint), never a refusal: an unattributed caller is
// offered no held claim (false) rather than refused after its call already committed.
export const hintGeneration = principal => pollGeneration(principal) ?? false;
// The generation a claim was granted under, from the claim row.
export const claimGeneration = claim => generationOf(claim.connection_id || null, claim.subject);
// The generation of a claim call: Store claim paths take (subject, connectionId), connectionId null when not built-in.
export const commitGeneration = (subject, connectionId) => generationOf(connectionId ?? null, subject);

export function createReturningPoll(store, options = {}) {
  const cfg = { ...RETURNING_POLL_LIMITS, ...options };
  const elapsed = options.elapsed ?? (() => performance.now());
  const db = store.db;
  const envelopeOf = id => db.prepare("SELECT seq,relationship,due_ms FROM settlement_envelopes WHERE kind='job' AND request_id=? AND state='open'").get(id);
  const classOf = id => db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(id)?.execution ?? null;
  const currentRelationship = worker => db.prepare('SELECT relationship_id FROM relationships WHERE counterpart_ref=? AND ended_at IS NULL ORDER BY rowid DESC LIMIT 1').get(worker)?.relationship_id ?? null;
  // A job bound to a relationship stays with that relationship; an unbound job, or a worker with no relationship, has none to change.
  const relationshipChanged = (envelope, worker) => {
    if (!envelope || envelope.relationship === UNBOUND_RELATIONSHIP) return false;
    const current = currentRelationship(worker);
    return current !== null && current !== envelope.relationship;
  };
  // true / false when the bridge can tell whether the connection is still a current credential, null when it cannot.
  const connectionLive = id => {
    if (typeof store.connectionIsLive !== 'function') return null;
    try { return store.connectionIsLive(id) === true; } catch { return null; }
  };
  const record = db.prepare(`INSERT INTO returning_poll_findings(request_id,claim_id,code,reason,at) VALUES(?,?,?,?,?)
    ON CONFLICT(request_id,claim_id,code) DO UPDATE SET reason=excluded.reason,at=excluded.at WHERE reason<>excluded.reason`);
  const byDeadline = (a, b) => (a.e?.due_ms ?? -Infinity) - (b.e?.due_ms ?? -Infinity) || (a.e?.seq ?? 0) - (b.e?.seq ?? 0);

  return {
    config: cfg,
    // The scan of one poll. heldClaims are the worker's held claims (Store.idleClaims). generation undefined means an
    // internal caller that is not answering a poll: the input is returned unchanged. false (hintGeneration) offers none.
    scan(heldClaims, { worker, generation }) {
      if (generation === undefined) return { offered: heldClaims, findings: [] };
      if (generation === false) return { offered: [], findings: [] };
      if (generation === null) throw typed('principal_unverified', 'This poll does not name one verified worker credential, so the bridge cannot scope work to it.');
      const started = elapsed();
      const lead = store.settlement.config.clockUncertaintyMs + cfg.scanBudgetMs;
      const now = store.nowMs();
      // Only this credential's own tuples are scanned. Another credential's held claim is not part of this poll.
      // M-462: bound the scan. Own-tuple claims are filtered in memory, their envelopes/classes are read in
      // ONE deadline-ordered query, and per-claim relationship lookups happen only inside the K*R bound;
      // claims past the bound get scan_bound from their ids alone, with no per-claim database touch.
      const own = heldClaims.filter(c => c.worker === worker && claimGeneration(c) === generation);
      const offered = [], findings = [];
      const hold = (c, code, reason) => findings.push({ request_id: c.request_id, claim_id: c.claim_id, code, reason });
      if (own.length) {
        const byId = new Map(own.map(c => [c.request_id, c]));
        const rows = db.prepare(`SELECT a.request_id, a.execution, e.seq, e.relationship, e.due_ms
          FROM assignments a LEFT JOIN settlement_envelopes e ON e.kind='job' AND e.request_id=a.request_id AND e.state='open'
          WHERE a.request_id IN (${own.map(() => '?').join(',')})
          ORDER BY e.due_ms IS NOT NULL, e.due_ms, e.seq`).all(...byId.keys());
        const tupleIndex = new Map(), memberCount = new Map(), seen = new Set();
        for (const row of rows) {
          const c = byId.get(row.request_id); if (!c || seen.has(c.request_id)) continue; seen.add(c.request_id);
          const e = row.due_ms === null && row.seq === null ? null : row;
          const key = JSON.stringify([LOCAL_TENANT, e?.relationship ?? null, row.execution ?? null]);
          if (!tupleIndex.has(key)) tupleIndex.set(key, tupleIndex.size);
          const t = tupleIndex.get(key), i = memberCount.get(key) ?? 0; memberCount.set(key, i + 1);
          if (t >= cfg.tuplesPerPoll || i >= cfg.membersPerTuple) hold(c, 'eligibility_unverified', 'scan_bound');
          else if (relationshipChanged(e, worker)) hold(c, 'blocked_binding_changed', 'relationship_changed');
          else if (!e) hold(c, 'eligibility_unverified', 'deadline_unknown');
          else if (e.due_ms - now <= lead) hold(c, 'eligibility_unverified', 'insufficient_lead_time');
          else offered.push(c);
        }
        for (const c of own) if (!seen.has(c.request_id)) hold(c, 'eligibility_unverified', 'deadline_unknown');
      }
      // A scan that ran past its budget cannot show its offers are still timely: offer nothing this poll.
      if (offered.length && elapsed() - started > cfg.scanBudgetMs) {
        for (const c of offered.splice(0)) hold(c, 'eligibility_unverified', 'scan_over_budget');
      }
      const at = store.stamp();
      // M-462: clear stale findings for every claim this scan touched (offered or held) before recording the
      // current ones, so the owner read never shows a superseded code. Foreign tuples are untouched.
      // A poll with nothing stale to clear writes nothing (the W1-off returning poll stays read-only).
      const stale = db.prepare('SELECT 1 FROM returning_poll_findings WHERE request_id=? AND claim_id=?');
      const toClear = [...offered, ...findings].filter(c => stale.get(c.request_id, c.claim_id));
      if (toClear.length) {
        const clear = db.prepare('DELETE FROM returning_poll_findings WHERE request_id=? AND claim_id=?');
        for (const c of toClear) clear.run(c.request_id, c.claim_id);
      }
      for (const f of findings) record.run(f.request_id, f.claim_id, f.code, f.reason, at);
      const keep = new Set(offered.map(c => c.request_id));
      return { offered: heldClaims.filter(c => keep.has(c.request_id)), findings };
    },
    // Called in the claim transaction before a held claim is resumed (a new epoch of the same run). Only the tuple's
    // own credential continues it; any other credential is not a resume, so it learns nothing from this check.
    continuesTuple(old, { worker, subject, connectionId }) {
      const generation = commitGeneration(subject, connectionId);
      return generation !== null && old.worker === worker && claimGeneration(old) === generation &&
        !relationshipChanged(envelopeOf(old.request_id), worker);
    },
    // The owner's read of a held job: why its worker cannot continue it. {} when nothing applies.
    requesterView(requestId) {
      const c = db.prepare("SELECT c.* FROM claims c JOIN assignments a USING(request_id) WHERE c.request_id=? AND c.state='active' AND a.status='claimed'").get(requestId);
      if (!c) return {};
      const e = envelopeOf(requestId);
      let finding = null;
      if (typeof c.connection_id === 'string' && c.connection_id && store.leaseExpired(c) && connectionLive(c.connection_id) === false) {
        finding = { code: 'blocked_binding_changed', reason: 'credential_renewed', at: null };
      } else if (e && relationshipChanged(e, c.worker)) {
        finding = { code: 'blocked_binding_changed', reason: 'relationship_changed', at: null };
      } else {
        finding = db.prepare("SELECT code,reason,at FROM returning_poll_findings WHERE request_id=? AND claim_id=? ORDER BY code='blocked_binding_changed' DESC LIMIT 1").get(requestId, c.claim_id) ?? null;
      }
      if (!finding) return {};
      return { returning_worker: { code: finding.code, reason: finding.reason, ...(finding.at ? { observed_at: finding.at } : {}),
        ...(e ? { deadline_at: new Date(e.due_ms).toISOString() } : {}), advice: refusalText(finding.code) } };
    },
  };
}
