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
import { AsyncLocalStorage } from 'node:async_hooks';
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

// Additive and idempotent; an older binary ignores the table and the column.
export function migrateReturningPoll(db) {
  db.exec(schema);
  // The credential generation an external (non-built-in) grant was admitted under, so the returning poll and the
  // claim path name one generation. NULL for a built-in connection (claims.connection_id says it) and older grants.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='credential_generation'").get())
    db.exec('ALTER TABLE claims ADD COLUMN credential_generation TEXT');
}

// The credential generation of the request being dispatched (pollGeneration of its principal). Claim writes read it,
// the way they read the transport session, so no claim path has to be passed a credential it did not verify itself.
export const grantCredential = new AsyncLocalStorage();
export const currentCredentialGeneration = () => grantCredential.getStore() ?? null;

const typed = (code, detail) => Object.assign(new Error(refusalText(code, detail)), { code });
const generationOf = (connectionId, subject, credentialGeneration = null) =>
  connectionId === '' ? null
    : typeof connectionId === 'string' ? `connection:${connectionId}`
      : typeof credentialGeneration === 'string' && credentialGeneration ? credentialGeneration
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
// Explicit polls and owner-note attention cannot silently fall back to another credential.
export function requirePollGeneration(generation) {
  if (typeof generation !== 'string' || !generation.trim())
    throw typed('principal_unverified', 'This poll does not name one verified worker credential, so the bridge cannot scope work or owner-note attention to it.');
  return generation;
}
// For a reply that follows a committed call (a claim or finish hint), never a refusal: an unattributed caller is
// offered no held claim (false) rather than refused after its call already committed.
export const hintGeneration = principal => pollGeneration(principal) ?? false;
// The generation a claim was granted under, from the claim row.
export const claimGeneration = claim => generationOf(claim.connection_id ?? null, claim.subject, claim.credential_generation);
// The generation of a claim call: Store claim paths take (subject, connectionId), connectionId null when not built-in.
// An external principal's generation is the one admitted for this request (the same normalizer as the poll).
export const commitGeneration = (subject, connectionId) => generationOf(connectionId ?? null, subject, connectionId == null ? currentCredentialGeneration() : null);
// What a new claim row records: only an external grant carries a credential generation.
export const grantedCredentialGeneration = connectionId => connectionId == null ? currentCredentialGeneration() : null;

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
  // The bounded selection: the first R members (deadline order) of each of the first K tuples, among the given claims.
  // A tuple is (relationship, class); its place is the deadline order of its earliest member. At most K*R rows.
  // One row per request_id before windowing: duplicate own entries are deduped and only the lowest-seq open
  // 'job' envelope per job joins, so neither can consume member/tuple slots or inflate the excess count.
  // LEFT JOIN assignments: a held claim whose assignment row is missing still gets a row (execution and, since
  // the envelope joins via the assignment, envelope both NULL), so scan() evaluates it as deadline_unknown
  // instead of the inner JOIN dropping it into excess with no finding.
  const boundedRows = own => db.prepare(`WITH ids AS (SELECT DISTINCT value AS request_id FROM json_each(?)),
    envelopes AS (
      SELECT e.request_id, e.seq, e.relationship, e.due_ms,
        ROW_NUMBER() OVER (PARTITION BY e.request_id ORDER BY e.seq, e.relationship, e.due_ms) AS pick
      FROM ids JOIN settlement_envelopes e ON e.kind='job' AND e.request_id=ids.request_id AND e.state='open'),
    own AS (
      SELECT j.request_id, a.execution, e.seq, e.relationship, e.due_ms,
        ROW_NUMBER() OVER (PARTITION BY e.relationship, a.execution ORDER BY e.due_ms IS NOT NULL, e.due_ms, e.seq) AS member
      FROM ids j LEFT JOIN assignments a ON a.request_id=j.request_id
      LEFT JOIN envelopes e ON e.request_id=a.request_id AND e.pick=1),
    tuples AS (SELECT relationship, execution, ROW_NUMBER() OVER (ORDER BY due_ms IS NOT NULL, due_ms, seq) AS place FROM own WHERE member=1)
    SELECT o.request_id, o.execution, o.seq, o.relationship, o.due_ms FROM own o
      JOIN tuples t ON t.relationship IS o.relationship AND t.execution IS o.execution
      WHERE t.place<=? AND o.member<=? ORDER BY o.due_ms IS NOT NULL, o.due_ms, o.seq`)
    .all(JSON.stringify(own.map(c => c.request_id)), cfg.tuplesPerPoll, cfg.membersPerTuple);
  const byDeadline = (a, b) => (a.e?.due_ms ?? -Infinity) - (b.e?.due_ms ?? -Infinity) || (a.e?.seq ?? 0) - (b.e?.seq ?? 0);
  // scan_bound as of each worker's last poll: worker -> { generation, excess } where excess is the set of
  // request_ids past the K*R bound in that poll. Cached by scan() so the owner read never re-runs the
  // unbounded idleClaims + boundedRows scan R-067 removed from the poll. One entry per worker, replaced
  // wholesale on its next poll.
  const scanBoundByWorker = new Map();

  return {
    config: cfg,
    // The scan of one poll. heldClaims are the worker's held claims (Store.idleClaims). generation undefined means an
    // internal caller that is not answering a poll: the input is returned unchanged. false (hintGeneration) offers none.
    scan(heldClaims, { worker, generation }) {
      if (generation === undefined) return { offered: heldClaims, findings: [], excess: 0 };
      if (generation === false) return { offered: [], findings: [], excess: 0 };
      requirePollGeneration(generation);
      const started = elapsed();
      const lead = store.settlement.config.clockUncertaintyMs + cfg.scanBudgetMs;
      const now = store.nowMs();
      // Only this credential's own tuples are scanned. Another credential's held claim is not part of this poll.
      // R-067: the work is bounded by K*R, not by how many claims the worker holds. One windowed query returns only
      // the first R members of each of the first K tuples in deadline order, so the claims past the bound are neither
      // read nor written: they are reported as one count (`excess`). Only the claims evaluated here get a finding.
      // Duplicate held entries for one job count once (the last, as byId below already took), so excess is per job.
      const own = [...new Map(heldClaims.filter(c => c.worker === worker && claimGeneration(c) === generation)
        .map(c => [c.request_id, c])).values()];
      const offered = [], findings = [], evaluated = [];
      const hold = (c, code, reason) => findings.push({ request_id: c.request_id, claim_id: c.claim_id, code, reason });
      if (own.length) {
        const byId = new Map(own.map(c => [c.request_id, c]));
        for (const row of boundedRows(own)) {
          const c = byId.get(row.request_id); if (!c || evaluated.includes(c)) continue; evaluated.push(c);
          const e = row.due_ms === null && row.seq === null ? null : row;
          if (relationshipChanged(e, worker)) hold(c, 'blocked_binding_changed', 'relationship_changed');
          else if (!e) hold(c, 'eligibility_unverified', 'deadline_unknown');
          else if (e.due_ms - now <= lead) hold(c, 'eligibility_unverified', 'insufficient_lead_time');
          else offered.push(c);
        }
      }
      const excess = own.length - evaluated.length;
      // A scan that ran past its budget cannot show its offers are still timely: offer nothing this poll.
      if (offered.length && elapsed() - started > cfg.scanBudgetMs) {
        for (const c of offered.splice(0)) hold(c, 'eligibility_unverified', 'scan_over_budget');
      }
      const at = store.stamp();
      // Reconcile the findings of exactly the claims evaluated, in at most two statements however many there are: a
      // stored finding that this scan no longer makes is removed so the owner read never shows a superseded code.
      // Foreign tuples and claims past the bound are untouched. A poll with nothing stale to clear writes nothing
      // (the W1-off returning poll stays read-only).
      if (evaluated.length) {
        const current = new Set(findings.map(f => `${f.request_id}\u0000${f.claim_id}\u0000${f.code}\u0000${f.reason}`));
        const stale = db.prepare(`SELECT request_id,claim_id,code,reason FROM returning_poll_findings
          WHERE (request_id,claim_id) IN (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))`)
          .all(JSON.stringify(evaluated.map(c => [c.request_id, c.claim_id])))
          .filter(r => !current.has(`${r.request_id}\u0000${r.claim_id}\u0000${r.code}\u0000${r.reason}`));
        if (stale.length) db.prepare(`DELETE FROM returning_poll_findings WHERE (request_id,claim_id,code) IN
          (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]'),json_extract(value,'$[2]') FROM json_each(?))`)
          .run(JSON.stringify(stale.map(r => [r.request_id, r.claim_id, r.code])));
      }
      for (const f of findings) record.run(f.request_id, f.claim_id, f.code, f.reason, at);
      // Cache the excess ids for requesterView. Ids only, taken from the claims already handed to this poll,
      // so no claim past the bound is read or written here either.
      const evaluatedIds = new Set(evaluated.map(c => c.request_id));
      scanBoundByWorker.set(worker, { generation, excess: new Set(own.filter(c => !evaluatedIds.has(c.request_id)).map(c => c.request_id)) });
      return { offered, findings, excess };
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
      }
      // A claim past the K*R bound has no stored finding (a poll writes none for it); say why it is not offered,
      // from the last poll's cached excess set rather than re-scanning every held claim on each owner read.
      // Checked before the stored finding so a code stored by an earlier in-bound poll cannot mask scan_bound
      // once the claim has fallen past the bound; the live binding findings above still win. A claim no poll
      // has covered yet, or whose credential generation has moved on since the cached poll, gets no
      // scan_bound until the next poll caches it.
      if (!finding) {
        const cached = scanBoundByWorker.get(c.worker);
        if (cached && cached.generation === claimGeneration(c) && cached.excess.has(requestId))
          finding = { code: 'eligibility_unverified', reason: 'scan_bound', at: null };
      }
      if (!finding)
        finding = db.prepare("SELECT code,reason,at FROM returning_poll_findings WHERE request_id=? AND claim_id=? ORDER BY code='blocked_binding_changed' DESC LIMIT 1").get(requestId, c.claim_id) ?? null;
      if (!finding) return {};
      return { returning_worker: { code: finding.code, reason: finding.reason, ...(finding.at ? { observed_at: finding.at } : {}),
        ...(e ? { deadline_at: new Date(e.due_ms).toISOString() } : {}), advice: refusalText(finding.code) } };
    },
  };
}
