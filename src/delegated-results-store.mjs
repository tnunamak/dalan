import { deriveResultFields, explainUnrunVerification, withCheckEvidence } from './delegated-result-fields.mjs';
import { readFrozenPlanUnavailable, readFrozenRequirements } from './delegated-frozen-requirements.mjs';
import { blockedReportReason } from './finish-result.mjs';

// A finish names an unordered set of artifact IDs. The finalized patch digest
// is already bound in delegated receipts.
export function canonicalFinishAttachments(ids) {
  return Array.isArray(ids)&&ids.every(id=>typeof id==='string'&&id.length>0)
    ? JSON.stringify([...new Set(ids)].sort()) : null;
}

// The one replay identity for a repeated finish (v3 W5.3 item 2): outcome,
// exact result bytes and the canonical attachment set. The display summary,
// runs and session are not part of it. null means the finish cannot replay.
// The typed blocked reason is a hash input; the display summary is not.
export function finishReplayIdentity({outcome,summary,result,attachmentSet}) {
  const reason=outcome==='blocked'?blockedReportReason(summary):null;
  return typeof attachmentSet==='string'?JSON.stringify([outcome,reason,result,attachmentSet]):null;
}

// Each report keeps its submitted outcome and attachment set at first
// acceptance. The field name predates ordinary finishes; stored rows keep it.
export function readPrivateFinishReplay(db,requestId,reportId) {
  const row=db.prepare(`SELECT json_extract(fields,'$._busy_finish_replay') replay
    FROM delegated_results WHERE request_id=? AND report_id=?`).get(requestId,reportId);
  return row?.replay==null?undefined:JSON.parse(row.replay);
}

export function migrateDelegatedResults(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delegated_results (
      report_id TEXT PRIMARY KEY REFERENCES reports(receipt_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      fields TEXT NOT NULL CHECK(json_valid(fields))
    );
    CREATE TABLE IF NOT EXISTS delegated_result_obligations (
      report_id TEXT NOT NULL REFERENCES delegated_results(report_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('verification','landing','delivery')),
      state TEXT NOT NULL CHECK(state IN ('open','done','failed','refused','unresolved','indeterminate')),
      operation_id TEXT NOT NULL UNIQUE,
      receipt TEXT CHECK(receipt IS NULL OR json_valid(receipt)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(report_id,kind)
    );
    -- The legacy notification owns delivery. Observe its exact terminal-report
    -- event, not other events on the request. No new effects are dispatched.
    CREATE TRIGGER IF NOT EXISTS delegated_result_delivery_state
    AFTER UPDATE OF state ON notifications
    WHEN OLD.state IS NOT NEW.state
    BEGIN
      UPDATE delegated_result_obligations SET
        state=CASE NEW.state
          WHEN 'delivered' THEN 'done'
          -- A failed attempt is retried (due() re-offers failed rows), so delivery stays open; the receipt keeps 'failed'.
          WHEN 'suppressed' THEN 'refused'
          WHEN 'quarantined' THEN 'refused'
          WHEN 'uncertain' THEN 'unresolved'
          WHEN 'uncertain_terminal' THEN 'indeterminate'
          ELSE 'open' END,
        receipt=CASE WHEN NEW.state IN ('pending','sending','waiting') THEN NULL
          ELSE json_object('event_id',NEW.id,'notification_state',NEW.state,'attempts',NEW.attempts) END,
        updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now')
      WHERE kind='delivery' AND operation_id=NEW.id;
    END;
  `);
}

// Install on existing stores too. Keep legacy quarantine readable as refusal,
// and reject only a transition for a notification bound to a result. An
// unrelated notification type may grow its own state without this projection.
export function guardDelegatedDeliveryStates(db) {
  db.exec(`CREATE TRIGGER IF NOT EXISTS delegated_result_delivery_state_guard
    BEFORE UPDATE OF state ON notifications
    WHEN OLD.state IS NOT NEW.state
      AND NEW.state NOT IN ('pending','sending','waiting','failed','delivered','suppressed',
        'quarantined','uncertain','uncertain_terminal')
      AND EXISTS(SELECT 1 FROM delegated_result_obligations WHERE kind='delivery' AND operation_id=NEW.id)
    BEGIN
      SELECT RAISE(ABORT,'unrecognized delegated result delivery state');
    END;`);
}

function bridgeVerificationFacts(db, requestId, receipt, finalDiff) {
  const identity=db.prepare(`SELECT r.claim_id,a.execution FROM reports r
    JOIN assignments a USING(request_id) WHERE r.receipt_id=? AND r.request_id=?`).get(receipt,requestId);
  if(!identity) return {};
  // A native run's final report after its fixed deadline: the bridge kept it but applied and checked nothing (Store.reviveHeldClaim).
  const lateFinish=!!db.prepare(`SELECT 1 FROM stop_unproved_holds WHERE request_id=? AND claim_id=? AND resolution='holder_returned'
    AND substr(resolved_by,1,12)='late_finish:'`).get(requestId,identity.claim_id);
  // Older observations without an independently bound final diff cannot
  // explain this result. Preserve execution-mode facts, not a guess.
  if(!/^[a-f0-9]{64}$/.test(finalDiff??'')) return {execution:identity.execution,lateFinish};
  const attempts=db.prepare(`SELECT j.check_id,j.status,j.error,r.phase,r.timed_out,
    j.delegated_finish_facts IS NOT NULL finish_observation
    FROM check_jobs j LEFT JOIN check_runs r ON r.id=j.id AND r.request_id=j.request_id AND r.claim_id=j.claim_id
    WHERE j.request_id=? AND j.claim_id=? AND j.diff_sha256=?
      AND (r.diff_sha256 IS NULL OR r.diff_sha256=?)
    ORDER BY j.started_at DESC,j.rowid DESC`).all(requestId,identity.claim_id,finalDiff,finalDiff);
  const latest=new Map();
  for(const attempt of attempts) if(!latest.has(attempt.check_id)) latest.set(attempt.check_id,attempt);
  const stamp='diff_sha256='+finalDiff+';';
  const skippedByCheck=new Map();
  const skips=db.prepare(`SELECT reason FROM lifecycle_events WHERE request_id=? AND claim_id=?
    AND type='check_skipped' AND (scope=? OR (actor='system' AND substr(reason,1,?)=?)) ORDER BY id DESC`)
    .all(requestId,identity.claim_id,'check-input:'+finalDiff,stamp.length,stamp);
  for(const row of skips) {
    // Historical reports may have embedded the digest; new events preserve their reason.
    const reason=row.reason.startsWith(stamp)?row.reason.slice(stamp.length):row.reason;
    const id=/^check_id=([^;]+);/.exec(reason)?.[1]??null;
    if(!latest.has(id)&&!skippedByCheck.has(id)) skippedByCheck.set(id,reason);
  }
  const skipped=[...skippedByCheck.values()];
  // Bare worker_runs do not bind an input diff; matching check_job rows
  // can still describe worker-only evidence without counting it as E5.
  return {execution:identity.execution,checks:[...latest.values()],skipped,lateFinish};
}

export function recordDelegatedResult(db,{requestId,receipt,notificationId,at,outcome,reason,implementation,evidence,sealedCandidate,materializedCandidate,replay}) {
  if(typeof requestId!=='string'||!requestId) throw new Error('delegated result requires its request id');
  if(!db.isTransaction) throw new Error('delegated result requires the report transaction');
  const candidateDigest=sealedCandidate?.sha256??null;
  const candidate=candidateDigest ? {hasCandidate:true,candidateDigest} :
    implementation ? {hasCandidate:false} : {};
  const noChange=implementation && outcome==='completed' && !candidateDigest &&
    typeof evidence?.diff_sha256==='string' && evidence.diff_bytes===0 &&
    evidence.diff_omissions_total===0 && !evidence.diff_unavailable;
  // Current check_runs lack a frozen owner plan and materialization identity.
  // Neither an E4 worker-loop check nor the legacy finish check attests to E5.
  // A host job whose owner plan was unreadable or invalid at admission says so, not that no plan exists.
  const planUnavailable=readFrozenPlanUnavailable(db,requestId);
  const fields=deriveResultFields({
    legacyOutcome:outcome,
    ...(outcome==='blocked'?{legacyReason:reason}:{}),
    ...candidate,
    noChange,
    plan:planUnavailable?{plan_unavailable:planUnavailable}:null,
    bridgeChecks:[],
    notApplied:candidateDigest?[{result_id:receipt,reason:'landing_not_requested'}]:[]
  });
  if(materializedCandidate) fields.candidate=materializedCandidate;
  if(implementation) fields.verification=explainUnrunVerification(fields.verification,
    bridgeVerificationFacts(db,requestId,receipt,candidateDigest??evidence?.diff_sha256));
  const frozen=readFrozenRequirements(db,requestId);
  if(typeof replay?.attachmentSet==='string')
    fields._busy_finish_replay={version:1,attachment_set:replay.attachmentSet,outcome:replay.outcome};
  // The owner check runs on a candidate (Amendment 3 item 4). Without a sealed
  // change, or with a candidate known not to have materialized, there is
  // nothing to check: settle here as typed not_run, never as pending.
  const unmaterialized=candidateDigest&&materializedCandidate&&materializedCandidate.state!=='materialized'
    ? materializedCandidate.reason??'candidate_materialization_failed' : null;
  const checkable=!!frozen&&!!candidateDigest&&!unmaterialized;
  if(checkable) fields.verification={...fields.verification,state:'not_run',reason:'verification_pending'};
  else if(frozen&&unmaterialized) fields.verification={...fields.verification,state:'not_run',reason:unmaterialized};
  // A job that sealed no change has nothing for any plan to check. Say so,
  // rather than blaming a missing owner plan that may well exist (Amendment 3).
  else if(!candidateDigest&&(!implementation||noChange||frozen))
    fields.verification={state:'not_run',reason:'no_change_to_check',plan:null,checks:[],acceptance:[]};
  db.prepare('INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?)').run(receipt,requestId,JSON.stringify(fields));
  const insert=db.prepare(`INSERT INTO delegated_result_obligations
    (report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`);
  // A status with no planned work is a result field, not a terminal obligation.
  if(checkable) insert.run(receipt,requestId,'verification','open',receipt+':verification',null,at,at);
  // Settled as a later not-run settlement would be (settleVerificationWithoutRun).
  else if(frozen) insert.run(receipt,requestId,'verification','failed',receipt+':verification',
    JSON.stringify({state:'not_run',reason:fields.verification.reason}),at,at);
  else if(fields.verification.state!=='not_run') insert.run(receipt,requestId,'verification',
    fields.verification.state==='passed'?'done':'failed',receipt+':verification',JSON.stringify(fields.verification),at,at);
  if(fields.landing.state!=='not_requested') insert.run(receipt,requestId,'landing','done',
    receipt+':landing',JSON.stringify(fields.landing),at,at);
  insert.run(receipt,requestId,'delivery','open',notificationId,null,at,at);
}

// Intake may ignore the busy verifier only on a confirmed no-start for this
// exact claim and diff. A completed check in another job is irrelevant; any
// unfenced prior check in this request still holds the existing lane.
export function canAcceptBusyFinish(db,{requestId,claimId,checkRunId,diffSha}) {
  if(!db.isTransaction||!checkRunId||!/^[a-f0-9]{64}$/.test(diffSha??'')) return false;
  return !!db.prepare(`SELECT 1 FROM check_jobs j
    WHERE j.id=? AND j.request_id=? AND j.claim_id=? AND j.diff_sha256=?
      AND j.status='busy' AND j.error='check_busy' AND j.stop_verified=1
      AND json_extract(j.delegated_finish_facts,'$.host_invoked')=0
      AND json_extract(j.stop_evidence,'$.host.verified')=1
      AND json_extract(j.stop_evidence,'$.host.reason') IN ('host_supervisor_not_started','durable_host_admission_sealed')
      AND NOT EXISTS(SELECT 1 FROM check_runs WHERE id=j.id)
      AND NOT EXISTS(SELECT 1 FROM check_jobs prior WHERE prior.request_id=j.request_id
        AND (prior.status='running' OR prior.stop_verified IS NOT 1))
    LIMIT 1`).get(checkRunId,requestId,claimId,diffSha);
}

export function settleVerificationWithoutRun(db,requestId,reportId,reason,at,disposition='failed') {
  if(!db.isTransaction||!['failed','unresolved'].includes(disposition))
    throw new Error('invalid verification settlement');
  const receipt=JSON.stringify({state:'not_run',reason});
  const changed=db.prepare(`UPDATE delegated_result_obligations SET state=?,receipt=?,updated_at=?
    WHERE request_id=? AND report_id=? AND kind='verification' AND state='open'`)
    .run(disposition,receipt,at,requestId,reportId).changes;
  if(!changed) return false;
  if(db.prepare(`UPDATE delegated_results SET fields=json_set(fields,'$.verification.state','not_run','$.verification.reason',?)
    WHERE request_id=? AND report_id=?`).run(reason,requestId,reportId).changes!==1)
    throw new Error('verification result missing from settlement');
  return true;
}

export function readDelegatedResult(db,receipt) {
  const row=db.prepare('SELECT fields FROM delegated_results WHERE report_id=?').get(receipt);
  if(!row) return null;
  const fields=JSON.parse(row.fields);
  delete fields._busy_finish_replay;
  fields.verification=withCheckEvidence(fields.verification);
  const obligations=db.prepare(`SELECT kind,state,operation_id,receipt,created_at,updated_at
    FROM delegated_result_obligations WHERE report_id=? ORDER BY kind`).all(receipt)
    // Old stores wrote no-op rows; do not expose them as success or refusal.
    .filter(({kind,operation_id})=>!(kind==='verification'&&fields.verification.state==='not_run'&&operation_id!==receipt+':verification')&&
      !(kind==='landing'&&fields.landing.state==='not_requested'))
    .map(entry=>({...entry,receipt:entry.receipt===null?null:JSON.parse(entry.receipt)}));
  const receipts = db.prepare('SELECT body FROM delegated_result_receipts WHERE report_id=?').get(receipt);
  if(fields.candidate?.state==='materialized') {
    const {materialized_path,...publicCandidate}=fields.candidate;
    fields.candidate=publicCandidate;
  }
  return {...fields,obligations,...(receipts?{receipts:JSON.parse(receipts.body)}:{})};
}

export function readPrivateMaterializedCandidate(db,requestId) {
  const row=db.prepare(`SELECT dr.fields FROM delegated_results dr JOIN reports r ON r.receipt_id=dr.report_id
    WHERE r.request_id=? AND dr.request_id=r.request_id AND r.late=0`).get(requestId);
  const candidate=row?JSON.parse(row.fields).candidate:null;
  return candidate?.state==='materialized'?candidate:null;
}
