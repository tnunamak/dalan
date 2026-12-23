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
//   (due_ms, seq) of the job's settlement envelope, within the scan budget P. When the bounded search cannot reach
//   the remaining keys, the next poll starts after the last visited key. A held claim is offered for resume only
//   while its deadline is more than P plus the clock uncertainty away; the claim that follows is still gated by the
//   settlement envelope (U < d) and by the same tuple check at commit.
// - A poll never learns about another tuple's held claims: no IDs, counts or reasons. The authorized original
//   requester reads the typed state (blocked_binding_changed, eligibility_unverified) on the owner read of the job.
// - A poll whose principal has no stable identity is refused as principal_unverified.
import { performance } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { refusalText } from './requester-advice.mjs';
import { governing } from './same-job-attempts.mjs';

// v3 W4.2 illustrative values (R=16, K=4, P=2s), unmeasured: "to be measured with drain reservation".
export const RETURNING_POLL_LIMITS = Object.freeze({ tuplesPerPoll: 4, membersPerTuple: 16, scanBudgetMs: 2_000, candidatesPerPoll: 128 });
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

// Transactional discovery projection only. Decisions always re-read the claim, assignment and envelope;
// this key merely avoids sorting or walking the held population to find the next deadline.
const seekTable = 'returning_poll_deadline';
const isBuiltin = 'c.connection_id IS NOT NULL';
const generationExpr = `CASE WHEN c.connection_id IS NOT NULL THEN
    CASE WHEN c.connection_id<>'' THEN 'connection:'||c.connection_id END
    ELSE COALESCE(NULLIF(c.credential_generation,''), 'subject:'||NULLIF(c.subject,'')) END`;
const project = id => `INSERT INTO ${seekTable}
  SELECT c.request_id,c.worker,${isBuiltin},${generationExpr},
    e.due_ms IS NOT NULL,COALESCE(e.due_ms,0),COALESCE(e.seq,0)
  FROM claims c LEFT JOIN assignments a ON a.request_id=c.request_id
    LEFT JOIN settlement_envelopes e ON e.kind='job' AND e.request_id=c.request_id AND e.state='open' AND a.request_id IS NOT NULL
  WHERE c.state='active' AND ${generationExpr} IS NOT NULL
    AND (a.request_id IS NULL OR (a.status='claimed' AND a.cancelled_at IS NULL))${id ? ' AND c.request_id='+id : ''};`;
const refresh = id => `DELETE FROM ${seekTable} WHERE request_id=${id}; ${project(id)}`;
const migrateDeadlineSeek = db => {
  const backfill = !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(seekTable);
  db.exec(`CREATE TABLE IF NOT EXISTS ${seekTable} (
    request_id TEXT PRIMARY KEY,worker TEXT NOT NULL,builtin INTEGER NOT NULL,generation TEXT NOT NULL,
    has_due INTEGER NOT NULL,due INTEGER NOT NULL,settlement_seq INTEGER NOT NULL
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS returning_poll_deadline_seek
    ON ${seekTable}(worker,builtin,generation,has_due,due,settlement_seq,request_id);
  CREATE INDEX IF NOT EXISTS returning_poll_parks_claim ON question_parks(claim_id);
  CREATE INDEX IF NOT EXISTS returning_poll_running_checks ON check_jobs(request_id) WHERE status='running';
  CREATE INDEX IF NOT EXISTS returning_poll_live_relationship ON relationships(counterpart_ref) WHERE ended_at IS NULL;

  CREATE TRIGGER IF NOT EXISTS returning_seek_claim_insert AFTER INSERT ON claims BEGIN ${refresh('NEW.request_id')} END;
  CREATE TRIGGER IF NOT EXISTS returning_seek_claim_update
    AFTER UPDATE OF worker,state,connection_id,subject,credential_generation,request_id ON claims BEGIN
    DELETE FROM ${seekTable} WHERE request_id=OLD.request_id; ${refresh('NEW.request_id')} END;
  CREATE TRIGGER IF NOT EXISTS returning_seek_claim_delete AFTER DELETE ON claims BEGIN
    DELETE FROM ${seekTable} WHERE request_id=OLD.request_id; END;
  CREATE TRIGGER IF NOT EXISTS returning_seek_envelope_insert AFTER INSERT ON settlement_envelopes
    WHEN NEW.kind='job' BEGIN ${refresh('NEW.request_id')} END;
  CREATE TRIGGER IF NOT EXISTS returning_seek_envelope_update
    AFTER UPDATE OF request_id,kind,state,due_ms,seq ON settlement_envelopes
    WHEN OLD.kind='job' OR NEW.kind='job' BEGIN ${refresh('OLD.request_id')} ${refresh('NEW.request_id')} END;
  CREATE TRIGGER IF NOT EXISTS returning_seek_envelope_delete AFTER DELETE ON settlement_envelopes
    WHEN OLD.kind='job' BEGIN ${refresh('OLD.request_id')} END;
  CREATE TRIGGER IF NOT EXISTS returning_seek_assignment_insert AFTER INSERT ON assignments BEGIN ${refresh('NEW.request_id')} END;
  CREATE TRIGGER IF NOT EXISTS returning_seek_assignment_delete AFTER DELETE ON assignments BEGIN ${refresh('OLD.request_id')} END;
  CREATE TRIGGER IF NOT EXISTS returning_seek_assignment_move AFTER UPDATE OF request_id ON assignments
    WHEN OLD.request_id<>NEW.request_id BEGIN ${refresh('OLD.request_id')} ${refresh('NEW.request_id')} END;
  CREATE TRIGGER IF NOT EXISTS returning_seek_assignment_status AFTER UPDATE OF status,cancelled_at ON assignments
    WHEN OLD.status IS NOT NEW.status OR OLD.cancelled_at IS NOT NEW.cancelled_at BEGIN ${refresh('NEW.request_id')} END;`);
  if (backfill) db.exec(project());
};

// Additive and idempotent; an older binary ignores the table and the column.
export function migrateReturningPoll(db) {
  db.exec(schema);
  // The credential generation an external (non-built-in) grant was admitted under, so the returning poll and the
  // claim path name one generation. NULL for a built-in connection (claims.connection_id says it) and older grants.
  if (!db.prepare("SELECT 1 FROM pragma_table_info('claims') WHERE name='credential_generation'").get())
    db.exec('ALTER TABLE claims ADD COLUMN credential_generation TEXT');
  // Keep the old index for an older binary opening this additive schema. New polls use the deadline seek.
  db.exec('CREATE INDEX IF NOT EXISTS returning_poll_claims ON claims(worker,state,connection_id,subject,credential_generation,request_id)');
  migrateDeadlineSeek(db);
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
  // The relationship the claim is under: after a hand-over, the one of the worker that has the job.
  const relationshipNow = `COALESCE(${governing('l','e.relationship')},'${UNBOUND_RELATIONSHIP}')`;
  const envelopeOf = id => db.prepare(`SELECT e.seq,${relationshipNow} AS relationship,e.due_ms FROM settlement_envelopes e
    LEFT JOIN same_job_attempt_ledgers l ON l.job=e.request_id WHERE e.kind='job' AND e.request_id=? AND e.state='open'`).get(id);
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
  const candidateCap = Number.isSafeInteger(cfg.candidatesPerPoll) && cfg.candidatesPerPoll > 0
    ? Math.min(cfg.candidatesPerPoll, RETURNING_POLL_LIMITS.candidatesPerPoll) : RETURNING_POLL_LIMITS.candidatesPerPoll;
  // All key columns are non-null. A row-value range is one indexed seek, followed by at most candidateCap
  // index entries. No join, aggregate, OFFSET, or residual eligibility predicate is allowed on this statement.
  const seek = () => db.prepare(`SELECT has_due,due,settlement_seq,request_id
    FROM ${seekTable} INDEXED BY returning_poll_deadline_seek
    WHERE worker=? AND builtin=? AND generation=? AND (has_due,due,settlement_seq,request_id)>(?,?,?,?)
    ORDER BY has_due,due,settlement_seq,request_id LIMIT ?`);
  const candidate = db.prepare(`SELECT c.*,a.execution AS __execution,e.seq AS __seq,
      ${relationshipNow} AS __relationship,e.due_ms AS __due_ms
    FROM claims c LEFT JOIN assignments a ON a.request_id=c.request_id
      LEFT JOIN settlement_envelopes e ON e.kind='job' AND e.request_id=c.request_id AND e.state='open' AND a.request_id IS NOT NULL
      LEFT JOIN same_job_attempt_ledgers l ON l.job=c.request_id
    WHERE c.request_id=? AND c.worker=? AND c.state='active'
      AND (a.request_id IS NULL OR (a.status='claimed' AND a.cancelled_at IS NULL
        AND NOT (a.valid_until IS NOT NULL AND a.valid_until<=? AND COALESCE(a.valid_until_source,'')<>'queue_p90')))
      AND NOT EXISTS(SELECT 1 FROM question_parks qp WHERE qp.claim_id=c.claim_id)
      AND NOT EXISTS(SELECT 1 FROM check_jobs j WHERE j.request_id=c.request_id AND j.status='running')
      AND NOT EXISTS(SELECT 1 FROM pending_handoff_starts h WHERE h.request_id=c.request_id AND h.claim_id=c.claim_id AND h.epoch=c.epoch)
      AND COALESCE(c.last_claim_activity_at,c.claimed_at)<=?`);
  const eligible = c => typeof store.isIdleClaim !== 'function' || (store.isIdleClaim(c) && store.fenceReleases(c));
  const scanState = new Map();
  const scopeKey = (worker,generation) => JSON.stringify([worker,generation]);
  const remember = (key,value) => {
    scanState.delete(key);
    scanState.set(key,value);
    if (scanState.size > 256) scanState.delete(scanState.keys().next().value);
  };

  return {
    config: cfg,
    // The scan of one poll. heldClaims are the worker's held claims (Store.idleClaims) for an internal caller
    // that is not answering a poll (generation undefined: returned unchanged). A poll (generation defined)
    // does not read heldClaims at all: the bounded indexed query above selects from the held population, so
    // the caller need not load it. false (hintGeneration) offers none.
    scan(heldClaims, { worker, generation }) {
      if (generation === undefined) return { offered: heldClaims, findings: [], excess: 0 };
      if (generation === false) return { offered: [], findings: [], excess: 0 };
      requirePollGeneration(generation);
      const started = elapsed();
      const lead = store.settlement.config.clockUncertaintyMs + cfg.scanBudgetMs;
      const now = store.nowMs();
      const idleMs = typeof store.resumeIdleMs === 'function' ? store.resumeIdleMs() : 0;
      if (idleMs <= 0) return { offered: [], findings: [], excess: 0 };
      const scope = scopeKey(worker,generation), start = [-1, 0, 0, ''];
      const startCursor = scanState.get(scope)?.cursor ?? null;
      const seekPosition = key => [key.has_due,key.due,key.settlement_seq,key.request_id];
      const keys = seek().all(worker, Number(generation.startsWith('connection:')), generation,
        ...(startCursor ?? start), candidateCap);
      const nowIso = new Date(now).toISOString(), cutoff = new Date(now-idleMs).toISOString();
      const picked = [], tuples = new Map();
      let processed = 0;
      for (const key of keys) {
        if (processed && elapsed() - started > cfg.scanBudgetMs) break;
        processed++;
        const row = candidate.get(key.request_id,worker,nowIso,cutoff);
        if (!row || claimGeneration(row) !== generation) continue;
        const { __execution, __seq, __relationship, __due_ms, ...c } = row;
        const e = __seq === null ? null : { seq: __seq, relationship: __relationship, due_ms: __due_ms };
        // Refuse changed/stale discovery keys rather than presenting them in the wrong deadline order.
        if (key.has_due !== Number(e !== null) || key.due !== (e?.due_ms ?? 0) || key.settlement_seq !== (e?.seq ?? 0)) continue;
        const tuple = JSON.stringify([__relationship,__execution]);
        if (!tuples.has(tuple)) {
          if (tuples.size >= cfg.tuplesPerPoll) continue;
          tuples.set(tuple,0);
        }
        const count = tuples.get(tuple);
        if (count >= cfg.membersPerTuple || !eligible(c)) continue;
        tuples.set(tuple,count+1);
        picked.push({ c, e, index: processed - 1 });
      }
      // Continue after every visited key, including rejected entries. Newly inserted earlier keys are seen
      // on wrap. Do not keep materialized claims or claim authority in the cursor.
      const last = keys[processed-1];
      const hasMore = processed < keys.length || keys.length === candidateCap;
      let cursor = hasMore && last ? seekPosition(last) : null;
      const offered = [], findings = [], evaluated = [];
      let firstOfferIndex = null;
      const hold = (c, code, reason) => findings.push({ request_id: c.request_id, claim_id: c.claim_id, code, reason });
      for (const { c, e, index } of picked) {
        evaluated.push(c);
        if (relationshipChanged(e, worker)) hold(c, 'blocked_binding_changed', 'relationship_changed');
        else if (!e) hold(c, 'eligibility_unverified', 'deadline_unknown');
        else if (e.due_ms - now <= lead) hold(c, 'eligibility_unverified', 'insufficient_lead_time');
        else { firstOfferIndex ??= index; offered.push(c); }
      }
      // Lower bound only; never count the unvisited suffix. The owner projection only needs a nonzero
      // indication that this poll may have omitted otherwise eligible work.
      const excess = Math.max(0, keys.length - evaluated.length) + Number(hasMore && processed === keys.length);
      // A scan that ran past its budget cannot show its offers are still timely: offer nothing this poll.
      if (offered.length && elapsed() - started > cfg.scanBudgetMs) {
        // Those offers never reached the worker. Resume immediately before the earliest
        // suppressed key; the next bounded scan rechecks eligibility and authority from scratch.
        cursor = firstOfferIndex === 0 ? startCursor : seekPosition(keys[firstOfferIndex - 1]);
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
      remember(scope, { cursor, excess, evaluated: new Set(evaluated.map(c => c.request_id)) });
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
      // from the last poll's bounded cache (omission flag + evaluated IDs) rather than re-scanning every held
      // claim on each owner read. Eligibility is re-checked for this one claim, so a claim the poll could not
      // have offered anyway never reads as scan_bound.
      // Checked before the stored finding so a code stored by an earlier in-bound poll cannot mask scan_bound
      // once the claim has fallen past the bound; the live binding findings above still win. A claim no poll
      // has covered yet, or whose credential generation has moved on since the cached poll, gets no
      // scan_bound until the next poll caches it.
      if (!finding) {
        const cached = scanState.get(scopeKey(c.worker,claimGeneration(c)));
        if (cached && cached.excess > 0 && !cached.evaluated.has(requestId) && eligible(c))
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
