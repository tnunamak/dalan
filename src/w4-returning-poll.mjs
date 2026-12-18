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
  // The returning scan seeks one worker's held claims of one credential generation through this index and
  // returns at most K tuples and R members per tuple; it never loads the held population to bound it.
  db.exec('CREATE INDEX IF NOT EXISTS returning_poll_claims ON claims(worker,state,connection_id,subject,credential_generation,request_id)');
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
  // The bounded selection, by indexed query before any ID is built: the first K tuples (relationship, class)
  // in deadline order of their earliest member, then the first R eligible members of each in deadline order.
  // The population predicate is Store.idleClaims' SQL half plus this credential's generation, sought through
  // returning_poll_claims; each returned row (at most K tuple rows and R members per tuple per batch) is then
  // re-checked with idleClaims' JS half (isIdleClaim + fenceReleases), refilling a tuple past ineligible rows
  // in bounded batches, so no fence is weakened and the held population is never loaded or window-bound.
  // LEFT JOIN assignments: a held claim whose assignment row is missing still gets a row (execution and,
  // since the envelope joins only with the assignment, envelope both NULL), evaluated as deadline_unknown
  // instead of being dropped into excess with no finding.
  const generationSql = generation => {
    if (generation.startsWith('connection:')) {
      const id = generation.slice('connection:'.length);
      return id ? ['c.connection_id=?', [id]] : ['0', []];
    }
    return [`c.connection_id IS NULL AND ((c.credential_generation IS NOT NULL AND c.credential_generation<>'' AND c.credential_generation=?)
      OR ((c.credential_generation IS NULL OR c.credential_generation='') AND 'subject:'||c.subject=?))`, [generation, generation]];
  };
  const population = (worker, generation, now) => {
    const [genSql, genParams] = generationSql(generation);
    const idleMs = typeof store.resumeIdleMs === 'function' ? store.resumeIdleMs() : 0;
    return {
      idleMs,
      from: `FROM claims c LEFT JOIN assignments a ON a.request_id=c.request_id
        LEFT JOIN settlement_envelopes e ON e.kind='job' AND e.request_id=c.request_id AND e.state='open' AND a.request_id IS NOT NULL`,
      where: `c.worker=? AND c.state='active' AND ${genSql}
        AND (a.request_id IS NULL OR (a.status='claimed' AND a.cancelled_at IS NULL
          AND NOT (a.valid_until IS NOT NULL AND a.valid_until<=? AND COALESCE(a.valid_until_source,'')<>'queue_p90')))
        AND NOT EXISTS(SELECT 1 FROM question_parks qp WHERE qp.claim_id=c.claim_id)
        AND NOT EXISTS(SELECT 1 FROM check_jobs j WHERE j.request_id=c.request_id AND j.status='running')
        AND NOT EXISTS(SELECT 1 FROM pending_handoff_starts h WHERE h.request_id=c.request_id AND h.claim_id=c.claim_id AND h.epoch=c.epoch)
        AND COALESCE(c.last_claim_activity_at,c.claimed_at)<=?`,
      params: [worker, ...genParams, new Date(now).toISOString(), new Date(now - idleMs).toISOString()],
    };
  };
  const eligible = c => typeof store.isIdleClaim !== 'function' || (store.isIdleClaim(c) && store.fenceReleases(c));
  // scan_bound as of each worker's last poll: worker -> { generation, excess, evaluated } where evaluated is
  // the bounded set of request_ids that poll evaluated (at most K*R) and excess is the indexed count past
  // them. No excess IDs are built or cached; requesterView re-checks eligibility for the one job it reads.
  // One entry per worker, replaced wholesale on its next poll.
  const scanBoundByWorker = new Map();

  return {
    config: cfg,
    // The scan of one poll. heldClaims are the worker's held claims (Store.idleClaims) for an internal caller
    // that is not answering a poll (generation undefined: returned unchanged). A poll (generation defined)
    // does not read heldClaims at all: the bounded indexed query above selects from the held population, so
    // the caller need not load it. false (hintGeneration) offers none.
    scan(heldClaims, { worker, generation }) {
      if (generation === undefined) return { offered: heldClaims, findings: [], excess: 0 };
      if (generation === false) return { offered: [], findings: [], excess: 0 };
      if (generation === null) throw typed('principal_unverified', 'This poll does not name one verified worker credential, so the bridge cannot scope work to it.');
      const started = elapsed();
      const lead = store.settlement.config.clockUncertaintyMs + cfg.scanBudgetMs;
      const now = store.nowMs();
      const pop = population(worker, generation, now);
      if (pop.idleMs <= 0) return { offered: [], findings: [], excess: 0 };
      // Only this credential's own tuples are scanned. Another credential's held claim is not part of this
      // poll: no IDs, counts or reasons. The claims past the bound are neither read nor written; they are
      // one indexed count (`excess`). Only the claims evaluated here get a finding.
      const tuples = db.prepare(`SELECT e.relationship AS relationship, a.execution AS execution,
          min(e.due_ms) AS first_due, min(e.seq) AS first_seq, sum(e.due_ms IS NULL)>0 AS has_undated
        ${pop.from} WHERE ${pop.where} GROUP BY e.relationship, a.execution
        ORDER BY has_undated DESC, first_due IS NOT NULL, first_due, first_seq, relationship, execution LIMIT ?`)
        .all(...pop.params, cfg.tuplesPerPoll);
      const picked = [];
      for (const tuple of tuples) {
        let accepted = 0;
        for (let offset = 0; accepted < cfg.membersPerTuple; offset += cfg.membersPerTuple) {
          const rows = db.prepare(`SELECT c.*, a.execution AS __execution, e.seq AS __seq,
              e.relationship AS __relationship, e.due_ms AS __due_ms
            ${pop.from} WHERE ${pop.where} AND e.relationship IS ? AND a.execution IS ?
            ORDER BY e.due_ms IS NOT NULL, e.due_ms, e.seq, c.request_id LIMIT ? OFFSET ?`)
            .all(...pop.params, tuple.relationship, tuple.execution, cfg.membersPerTuple, offset);
          for (const row of rows) {
            const { __execution, __seq, __relationship, __due_ms, ...c } = row;
            if (!eligible(c)) continue;
            picked.push({ c, e: __due_ms === null && __seq === null ? null : { seq: __seq, relationship: __relationship, due_ms: __due_ms } });
            if (++accepted >= cfg.membersPerTuple) break;
          }
          if (rows.length < cfg.membersPerTuple) break;
        }
      }
      // Deadline order across tuples, as the windowed selection returned: undated first, then due, then seq.
      picked.sort((x, y) => (x.e?.due_ms ?? -Infinity) - (y.e?.due_ms ?? -Infinity) || (x.e?.seq ?? 0) - (y.e?.seq ?? 0));
      const offered = [], findings = [], evaluated = [];
      const hold = (c, code, reason) => findings.push({ request_id: c.request_id, claim_id: c.claim_id, code, reason });
      for (const { c, e } of picked) {
        evaluated.push(c);
        if (relationshipChanged(e, worker)) hold(c, 'blocked_binding_changed', 'relationship_changed');
        else if (!e) hold(c, 'eligibility_unverified', 'deadline_unknown');
        else if (e.due_ms - now <= lead) hold(c, 'eligibility_unverified', 'insufficient_lead_time');
        else offered.push(c);
      }
      const total = db.prepare(`SELECT count(*) AS n FROM claims c LEFT JOIN assignments a ON a.request_id=c.request_id
        WHERE ${pop.where}`).get(...pop.params).n;
      const excess = Math.max(0, total - evaluated.length);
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
      scanBoundByWorker.set(worker, { generation, excess, evaluated: new Set(evaluated.map(c => c.request_id)) });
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
      // from the last poll's bounded cache (excess count + evaluated IDs) rather than re-scanning every held
      // claim on each owner read. Eligibility is re-checked for this one claim, so a claim the poll could not
      // have offered anyway never reads as scan_bound.
      // Checked before the stored finding so a code stored by an earlier in-bound poll cannot mask scan_bound
      // once the claim has fallen past the bound; the live binding findings above still win. A claim no poll
      // has covered yet, or whose credential generation has moved on since the cached poll, gets no
      // scan_bound until the next poll caches it.
      if (!finding) {
        const cached = scanBoundByWorker.get(c.worker);
        if (cached && cached.generation === claimGeneration(c) && cached.excess > 0 && !cached.evaluated.has(requestId) && eligible(c))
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
