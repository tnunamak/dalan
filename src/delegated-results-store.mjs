import { deriveResultFields, explainUnrunVerification, withCheckEvidence } from './delegated-result-fields.mjs';
import { readFrozenPlanUnavailable, readFrozenPublication, readFrozenRequirements } from './delegated-frozen-requirements.mjs';
import { publicationRequestOf, PUBLICATION_RECONCILE_MS } from './publication-operations.mjs';
import { workGrantProblem } from './publication-authority.mjs';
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
// A blocked report without a code is stored as `other`, so both compare equal.
export function finishReplayIdentity({outcome,summary,result,attachmentSet}) {
  const reason=outcome==='blocked'?blockedReportReason(summary)??'other':null;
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
    -- The overdue-check timer asks for open verification rows by age; without this it walks every obligation ever written.
    CREATE INDEX IF NOT EXISTS delegated_result_open_verification ON delegated_result_obligations(created_at) WHERE kind='verification' AND state='open';
    CREATE TABLE IF NOT EXISTS delegated_landing_corrections (
      report_id TEXT PRIMARY KEY REFERENCES delegated_results(report_id) ON DELETE CASCADE,
      operation_id TEXT NOT NULL REFERENCES publication_operations(op_id),
      revision INTEGER NOT NULL,
      observed_at TEXT NOT NULL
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

// A durable dispatch fence, separate from the owner's final disposition.
// Additive tables on the current schema version, installed on every open so
// a pre-existing database gains the fence without a version step; a schema
// bump is coordinated at merge (it renumbers SUPPORTED_SCHEMA_VERSION and
// every hardcoded expectation), and until then an older binary opening this
// database ignores these tables, so downgrading past a reserved attempt is
// not a supported way to re-dispatch its verification. Attempt rows are
// pruned at terminal settlement (see delegated-verification-followup.mjs
// and settleVerificationWithoutRun), so the frozen binding they carry is
// retained only while the obligation is open, never past its settlement.
export function migrateDelegatedVerificationAttempts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS delegated_verification_attempts (
      report_id TEXT PRIMARY KEY REFERENCES delegated_results(report_id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      operation_id TEXT NOT NULL UNIQUE REFERENCES delegated_result_obligations(operation_id) ON DELETE CASCADE,
      attempt_id TEXT NOT NULL UNIQUE,
      binding TEXT NOT NULL CHECK(json_valid(binding)),
      reserved_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS delegated_verification_attempt_runs (
      attempt_id TEXT NOT NULL REFERENCES delegated_verification_attempts(attempt_id) ON DELETE CASCADE,
      check_id TEXT NOT NULL,
      run_id TEXT NOT NULL UNIQUE,
      reserved_at TEXT NOT NULL,
      PRIMARY KEY(attempt_id,check_id)
    );
    CREATE TRIGGER IF NOT EXISTS delegated_verification_attempt_immutable
      BEFORE UPDATE ON delegated_verification_attempts BEGIN SELECT RAISE(ABORT, 'verification_attempt_immutable'); END;
    CREATE TRIGGER IF NOT EXISTS delegated_verification_run_immutable
      BEFORE UPDATE ON delegated_verification_attempt_runs BEGIN SELECT RAISE(ABORT, 'verification_run_immutable'); END;
  `);
}

// Install on existing stores too. Keep legacy quarantine readable as refusal,
// and reject only a transition for a notification bound to a result. An
// unrelated notification type may grow its own state without this projection.
export function guardDelegatedDeliveryStates(db) {
  db.exec(`CREATE INDEX IF NOT EXISTS delegated_landing_unresolved
    ON delegated_result_obligations(request_id) WHERE kind='landing' AND state='unresolved';
    CREATE TRIGGER IF NOT EXISTS delegated_result_delivery_state_guard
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

// One mapping from a verification leg to its obligation state, for intake and for the owner check's follow-up. A busy or unavailable
// host, a refused plan and a changed candidate are not a failed worker. `terminal` is a leg that no later run can settle (intake of a
// job with nothing to check or no candidate): it never stays 'unresolved', which would hold the job's workspace open for good.
const REFUSED_REASONS=new Set(['permission_withdrawn','verification_permission_changed','check_not_allowlisted',
  'host_execution_not_admitted','owner_plan_not_recorded','owner_plan_empty','owner_requirements_invalid',
  'owner_plan_invalid','owner_verification_sensitive_paths_present','sensitive_policy_unavailable']);
const INDETERMINATE_REASONS=new Set(['host_stop_unverified','candidate_changed','candidate_digest_unavailable',
  'host_execution_input_mismatch','candidate_identity_not_recorded']);
export function verificationObligationState(verification,{terminal=false}={}) {
  if(verification.host_stop==='unverified') return 'indeterminate';
  if(verification.state==='passed') return 'done';
  if(verification.state==='failed') return 'failed';
  const reasons=[verification.reason,...(verification.checks??[]),...(verification.acceptance??[])]
    .map(entry=>typeof entry==='string'?entry:entry?.reason).filter(Boolean);
  return reasons.some(reason=>REFUSED_REASONS.has(reason))?'refused'
    :reasons.some(reason=>INDETERMINATE_REASONS.has(reason))?'indeterminate':terminal?'refused':'unresolved';
}

const digest64=/^[a-f0-9]{64}$/;
const oid40=/^[a-f0-9]{40}$/;
const safeReceipt=/^[A-Za-z0-9][A-Za-z0-9_:.~-]{0,159}$/;
const branchRef=/^refs\/heads\/dalan\/v1\/[a-f0-9]{40}$/;
const landingFields=['request_id','report_id','repo','base_ref','base_sha','patch_sha256','tree_digest',
  'operation_id','branch_ref','head_sha','verification_receipt_id','w4_receipt_id','deadline_ms'];
const proofMatches=(proof,expected)=>proof?.qualification==='exact_w3_w4'&&
  landingFields.every(field=>proof[field]===expected[field]);
const confirmedBy=(proof,now)=>proof?.observation==='confirmed'&&Number.isSafeInteger(proof.observed_ms)&&
  proof.observed_ms<=now&&proof.observed_ms<=proof.deadline_ms;
const refusedLanding=(reason,remedy)=>({state:'not_requested',reason,remedy});
const noApproval=()=>refusedLanding('landing_owner_approval_missing','Ask the owner to approve branch publication for this exact result.');
const unqualified=()=>refusedLanding('landing_route_unqualified','Ask the owner to verify this exact candidate through a qualified branch publisher.');
const observed=(state,body)=>({state,operation_id:body.operation_id,branch_ref:body.branch_ref,
  ...(state==='published'?{head_sha:body.head_sha}:{expected_head_sha:body.head_sha}),
  ...(state==='pending'?{reason:'publication_unresolved',deadline_ms:body.deadline_ms}:
    state==='indeterminate'?{reason:'publication_indeterminate',remedy:'Reconcile the existing publication operation by its ID. Do not retry it.'}:{})});

// The protected reader consumes only already-recorded owner/W3/W4 evidence.
// There is no product reader for the qualified route on this version, and
// worker text, a claimed push and the frozen request cannot fill that gap.
function landingAtFinish(db,{requestId,receipt,at,outcome,sealedCandidate,materializedCandidate,authority,readProof}) {
  if(!sealedCandidate)return {landing:{state:'not_requested'}};
  const frozen=readFrozenPublication(db,requestId);
  if(outcome!=='completed'||frozen?.publication!=='branch')return {landing:noApproval()};
  const a=db.prepare('SELECT payload FROM assignments WHERE request_id=?').get(requestId);
  const pins=JSON.parse(a?.payload??'{}').inputs?.filter(input=>typeof input?.github_repo==='string')??[];
  if(pins.length!==1||workGrantProblem(authority,pins[0].github_repo))return {landing:noApproval()};
  const [pin]=pins;
  const now=Date.parse(at);
  const exact={request_id:requestId,report_id:receipt,repo:pin.github_repo,base_ref:frozen.base_ref,base_sha:pin.base_sha,
    patch_sha256:sealedCandidate.sha256,tree_digest:materializedCandidate?.tree_digest};
  if(materializedCandidate?.state!=='materialized'||materializedCandidate.base_sha!==exact.base_sha||
     !digest64.test(exact.tree_digest??'')||typeof readProof!=='function')return {landing:unqualified()};
  let proof;
  try {proof=readProof(exact);}catch {return {landing:unqualified()};}
  if(proof?.qualification!=='exact_w3_w4'||!Object.entries(exact).every(([field,value])=>proof[field]===value)||
     publicationRequestOf(proof.operation_id)!==requestId||!branchRef.test(proof.branch_ref??'')||!oid40.test(proof.head_sha??'')||
     !safeReceipt.test(proof.verification_receipt_id??'')||!safeReceipt.test(proof.w4_receipt_id??'')||
     !Number.isSafeInteger(proof.deadline_ms)||proof.deadline_ms>now+PUBLICATION_RECONCILE_MS||
     !Number.isSafeInteger(proof.authority_until_ms)||proof.deadline_ms>proof.authority_until_ms||
     !(proof.observation==='unresolved'||confirmedBy(proof,now)))return {landing:unqualified()};
  const body=Object.fromEntries(landingFields.map(field=>[field,proof[field]]));
  const state=confirmedBy(proof,now)?'done':proof.deadline_ms<=now?'indeterminate':'unresolved';
  return {landing:observed(state==='done'?'published':state==='unresolved'?'pending':state,body),body,state};
}

// Re-read only the exact operation already linked at finish. A nonexistent
// or unavailable downstream record is neither no-effect proof nor a retry
// cue. Once the original bound settles indeterminate, it remains terminal.
export function settleDelegatedLanding(db,{at,requestId=null,readProof=null}) {
  if(!db.isTransaction)throw new Error('delegated landing settlement requires a transaction');
  const now=Date.parse(at);
  if(!Number.isFinite(now))return;
  const rows=db.prepare(`SELECT report_id,request_id,operation_id,receipt FROM delegated_result_obligations
    WHERE kind='landing' AND state='unresolved' AND (? IS NULL OR request_id=?)
    ORDER BY CAST(json_extract(receipt,'$.deadline_ms') AS INTEGER),operation_id LIMIT 100`).all(requestId,requestId);
  for(const row of rows) {
    const body=JSON.parse(row.receipt);
    if(!body||body.operation_id!==row.operation_id||body.report_id!==row.report_id||
       body.request_id!==row.request_id||!Number.isSafeInteger(body.deadline_ms))continue;
    let proof;
    if(now<body.deadline_ms&&requestId!==null&&typeof readProof==='function') {
      try {proof=readProof(body);}catch { /* no independently confirmed result */ }
    }
    const state=now>=body.deadline_ms?'indeterminate':
      confirmedBy(proof,now)&&proofMatches(proof,body)?'done':null;
    if(state)db.prepare(`UPDATE delegated_result_obligations SET state=?,updated_at=?
      WHERE report_id=? AND request_id=? AND operation_id=? AND kind='landing' AND state='unresolved'`)
      .run(state,at,row.report_id,row.request_id,row.operation_id);
  }
}

// W3 already records the monotone observation and the original W2 notice in
// one transaction. Link that existing revision once. Never call W3 observe
// again, manufacture a receipt, emit a second notice or change the terminal.
export function linkLateDelegatedLanding(db,{requestId,at,readProof}) {
  if(!db.isTransaction)throw new Error('delegated landing correction requires a transaction');
  const now=Date.parse(at);
  if(!Number.isFinite(now)||typeof readProof!=='function')return;
  const row=db.prepare(`SELECT l.report_id,l.operation_id,l.receipt
    FROM delegated_result_obligations l JOIN reports r ON r.receipt_id=l.report_id AND r.request_id=l.request_id
    WHERE l.request_id=? AND l.kind='landing' AND l.state='indeterminate' AND r.late=0
      AND NOT EXISTS(SELECT 1 FROM delegated_landing_corrections c WHERE c.report_id=l.report_id)`).get(requestId);
  if(!row)return;
  const body=JSON.parse(row.receipt);
  if(!body||body.request_id!==requestId||body.report_id!==row.report_id||body.operation_id!==row.operation_id||
    !Number.isSafeInteger(body.deadline_ms)||now<body.deadline_ms)return;
  // Look only at the original W3 intent and an attributable exact branch
  // observation recorded at or after cutoff; the protected reader still
  // binds the current permission and exact sealed candidate/W4 proof.
  const observation=db.prepare(`SELECT o.revision,o.at_ms,op.intent_fields
    FROM publication_operations op JOIN publication_observations o USING(op_id)
    WHERE op.op_id=? AND op.request_id=? AND op.repo=? AND op.branch_ref=? AND op.commit_oid=?
      AND op.reconcile_deadline_ms=? AND op.terminal='publication_indeterminate'
      AND op.uncertain_stage='branch' AND op.tombstone=0
      AND o.kind='branch_head' AND o.stage='branch' AND o.at_ms>=op.terminal_ms AND o.at_ms>=? AND o.at_ms<=?
      AND json_extract(o.data,'$.exact')=1 AND json_extract(o.data,'$.head')=op.commit_oid
      AND o.notice IN ('enqueued','already_noticed','no_destination','undeliverable')
    ORDER BY o.revision LIMIT 1`).get(body.operation_id,requestId,body.repo,body.branch_ref,body.head_sha,
      body.deadline_ms,body.deadline_ms,now);
  if(!observation)return;
  const intent=JSON.parse(observation.intent_fields);
  if(!Array.isArray(intent)||intent[6]!=='refs/heads/'+body.base_ref||intent[7]!==body.base_sha)return;
  let proof;
  try {proof=readProof(body);}catch{return;}
  if(!proofMatches(proof,body)||proof.observation!=='confirmed'||proof.observed_ms!==observation.at_ms)return;
  db.prepare('INSERT INTO delegated_landing_corrections VALUES(?,?,?,?)')
    .run(row.report_id,row.operation_id,observation.revision,new Date(observation.at_ms).toISOString());
}

export function recordDelegatedResult(db,{requestId,receipt,notificationId,at,outcome,reason,implementation,evidence,sealedCandidate,materializedCandidate,replay,authority,readLandingProof}) {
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
  const landing=landingAtFinish(db,{requestId,receipt,at,outcome,sealedCandidate,materializedCandidate,authority,readProof:readLandingProof});
  fields.landing=landing.landing;
  if(landing.body)fields.not_applied=[];
  else if(candidateDigest)fields.not_applied=[{result_id:receipt,reason:fields.landing.reason}];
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
  // Settled with the same state mapping as the owner check's follow-up: an unrun check is not a failed one.
  else if(frozen&&fields.verification.reason!=='no_change_to_check') insert.run(receipt,requestId,'verification',verificationObligationState(fields.verification,{terminal:true}),receipt+':verification',
    JSON.stringify({state:'not_run',reason:fields.verification.reason}),at,at);
  else if(fields.verification.state!=='not_run') insert.run(receipt,requestId,'verification',
    fields.verification.state==='passed'?'done':'failed',receipt+':verification',JSON.stringify(fields.verification),at,at);
  if(landing.body) insert.run(receipt,requestId,'landing',landing.state,
    landing.body.operation_id,JSON.stringify(landing.body),at,at);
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
  const saved=db.prepare(`SELECT receipt FROM delegated_result_obligations
    WHERE request_id=? AND report_id=? AND kind='verification' AND state='open'`).get(requestId,reportId);
  let ended=[];
  try { const receipts=JSON.parse(saved?.receipt??'null')?.receipts; if(Array.isArray(receipts))ended=receipts; } catch {}
  const failed=ended.filter(r=>r?.request_id===requestId&&r.report_id===reportId&&r.state==='failed'&&Number.isInteger(r.exit_code)&&r.exit_code>0);
  const details={state:failed.length?'failed':'not_run',reason:failed.length?'required_check_failed':reason,
    ...(failed.length?{interruption_reason:reason,receipts:failed}:{}),...(reason==='verification_timed_out'?{stop_verified:null}:{})};
  if(failed.length)disposition='failed';
  const sameProcessInterruption=reason==='verification_interrupted';
  if(reason==='verification_timed_out'||reason==='verification_interrupted_unconfirmed'||sameProcessInterruption) {
    const hasFence=db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegated_verification_attempt_runs'").get();
    const attempt=hasFence?db.prepare(`SELECT a.attempt_id FROM delegated_verification_attempts a
      JOIN delegated_result_obligations o ON o.operation_id=a.operation_id
      WHERE a.request_id=? AND a.report_id=? AND o.request_id=a.request_id AND o.report_id=a.report_id
        AND o.kind='verification' AND o.state='open'`).get(requestId,reportId):null;
    if(attempt) {
      const reserved=db.prepare(`SELECT run_id FROM delegated_verification_attempt_runs
        WHERE attempt_id=? ORDER BY run_id`).all(attempt.attempt_id);
      details.dispatch_state=reserved.length?'dispatch_unconfirmed':'not_dispatched';
      // Reserved IDs are UUIDs; no input paths, definitions, plan or frozen
      // authority survive. A malformed ID is omitted, but does not prove no dispatch.
      const safeIds=reserved.map(row=>row.run_id)
        .filter(id=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id));
      if(safeIds.length) details.run_ids=safeIds;
    } else if(!sameProcessInterruption) {
      // A schema-89 legacy/open obligation is not proof that no host work ran.
      // Without an exact attempt, keep the existing same-process receipt shape.
      details.dispatch_state='dispatch_not_recorded';
    }
  }
  const receipt=JSON.stringify(details);
  const changed=db.prepare(`UPDATE delegated_result_obligations SET state=?,receipt=?,updated_at=?
    WHERE request_id=? AND report_id=? AND kind='verification' AND state='open'`)
    .run(disposition,receipt,at,requestId,reportId).changes;
  if(!changed) return false;
  // Terminal settlement prunes the dispatch fence and its frozen binding;
  // the obligation receipt above is the retained record.
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='delegated_verification_attempts'").get())
    db.prepare('DELETE FROM delegated_verification_attempts WHERE request_id=? AND report_id=?').run(requestId,reportId);
  if(db.prepare(`UPDATE delegated_results SET fields=json_set(fields,'$.verification.state',?,'$.verification.reason',?)
    WHERE request_id=? AND report_id=?`).run(details.state,details.reason,requestId,reportId).changes!==1)
    throw new Error('verification result missing from settlement');
  return true;
}

// W5-47 P2: an owner check that never reports (a host run that hangs, a promise that never settles) would keep a finished
// job reading as checking, with its result held from every reader, until the next restart. No check of an owner plan runs
// this long: each check has its own host limit (1200 s by default), so a leg still open after this limit is settled as not
// run, 'unresolved' and never failed (the worker did nothing wrong), and the result is readable again (build-plan-w5.md:64,
// TerminalAndDeliveryAreNotBarriers). A late answer from that check finds no open row and changes nothing.
export const VERIFICATION_OPEN_MAX_MS=3*60*60*1000;
export function settleOverdueVerifications(db,{nowMs,maxOpenMs=VERIFICATION_OPEN_MAX_MS,at=new Date(nowMs).toISOString()}) {
  if(!db.isTransaction||!Number.isFinite(nowMs)||!(maxOpenMs>0)) throw new Error('invalid overdue verification settlement');
  const cutoff=nowMs-maxOpenMs,settled=[];
  const open=db.prepare(`SELECT request_id,report_id,created_at FROM delegated_result_obligations
    WHERE kind='verification' AND state='open' AND created_at<=? ORDER BY created_at LIMIT 100`).all(new Date(cutoff).toISOString());
  for(const row of open) {
    const opened=Date.parse(row.created_at);
    if(!Number.isFinite(opened)||opened>cutoff) continue;
    if(settleVerificationWithoutRun(db,row.request_id,row.report_id,'verification_timed_out',at,'unresolved')) settled.push(row.request_id);
  }
  return settled;
}

// The saved verdict is not itself evidence. Recovery may only promote a
// settled owner pass joined to the original sealed bytes and owner run receipts.
function settledPassMatches({leg,candidate,receiptBody,receipt,requestId}) {
  const plan=receiptBody?.plan, bound=receiptBody?.candidate;
  const body=leg.receipt, verification=body.verification, runs=body.receipts;
  const digest=value=>typeof value==='string'&&/^[0-9a-f]{64}$/.test(value);
  if(leg.state!=='done'||body.state!=='passed'||candidate?.state!=='materialized'||
     candidate.request_id!==requestId||candidate.report_id!==receipt||
     !bound?.artifact_id||candidate.artifact_id!==bound.artifact_id||
     !digest(bound.sha256)||candidate.patch_sha256!==bound.sha256||
     !digest(candidate.tree_digest)||!digest(candidate.execution_input_sha256)||
     !plan?.id||verification.plan?.id!==plan.id||verification.plan.version!==plan.version||
     !Array.isArray(plan.checks)||!Array.isArray(plan.acceptance)||!Array.isArray(runs)||
     !Array.isArray(verification.checks)||!Array.isArray(verification.acceptance)) return false;
  const exactList=(observed,expected)=>observed.length===expected.length&&
    expected.every(id=>observed.filter(check=>check?.check_id===id).length===1);
  if(!exactList(verification.checks,plan.checks)||!exactList(verification.acceptance,plan.acceptance)) return false;
  const required=new Set([...plan.checks,...plan.acceptance]);
  const checks=[...verification.checks,...verification.acceptance];
  return required.size>0&&[...required].every(checkId=>{
    const matching=checks.filter(check=>check?.check_id===checkId);
    const runId=matching[0]?.check_run_id;
    // A check can be in both the default and acceptance lists. It must
    // name the same run in both places, not manufacture a second check.
    const count=Number(plan.checks.includes(checkId))+Number(plan.acceptance.includes(checkId));
    if(matching.length!==count||typeof runId!=='string'||!runId||
       !matching.every(check=>check.state==='passed'&&check.check_run_id===runId)) return false;
    const exact=runs.filter(run=>run?.run_id===runId);
    const run=exact[0];
    return exact.length===1&&run.request_id===requestId&&run.report_id===receipt&&run.check_id===checkId&&
      run.plan_id===plan.id&&run.plan_version===plan.version&&run.state==='passed'&&run.exit_code===0&&
      run.candidate_tree_digest===candidate.tree_digest&&run.start_tree_digest===candidate.tree_digest&&
      run.end_tree_digest===candidate.tree_digest&&run.execution_input_sha256===candidate.execution_input_sha256&&
      run.immutable_input_snapshot==='verified';
  });
}

export function readDelegatedResult(db,receipt) {
  const row=db.prepare('SELECT request_id,fields FROM delegated_results WHERE report_id=?').get(receipt);
  if(!row) return null;
  const fields=JSON.parse(row.fields);
  delete fields._busy_finish_replay;
  fields.verification=withCheckEvidence(fields.verification);
  const obligations=db.prepare(`SELECT kind,state,operation_id,receipt,created_at,updated_at
    FROM delegated_result_obligations WHERE report_id=? AND request_id=? ORDER BY kind`).all(receipt,row.request_id)
    // Old stores wrote no-op rows; do not expose them as success or refusal.
    .filter(({kind,operation_id})=>!(kind==='verification'&&fields.verification.state==='not_run'&&operation_id!==receipt+':verification')&&
      !(kind==='landing'&&fields.landing.state==='not_requested'))
    .map(entry=>({...entry,receipt:entry.receipt===null?null:JSON.parse(entry.receipt)}))
    .filter(o=>!(o.kind==='verification'&&o.state==='refused'&&fields.verification.state==='not_run'&&
      fields.verification.reason==='no_change_to_check'&&o.receipt?.state==='not_run'&&o.receipt.reason==='no_change_to_check'));
  const landing=obligations.find(o=>o.kind==='landing'&&o.receipt?.operation_id===o.operation_id);
  if(landing) {
    fields.landing=observed(landing.state==='done'?'published':landing.state==='indeterminate'?'indeterminate':'pending',landing.receipt);
    const pending=obligations.filter(o=>o.kind!=='delivery'&&
      (o.state==='open'||o.kind==='landing'&&o.state==='unresolved')).map(o=>o.kind);
    fields.completion=pending.length?{state:'provisional',pending}:{state:'terminal'};
    if(landing.state!=='done')fields.not_applied=[{result_id:receipt,reason:fields.landing.reason}];
    if(landing.state==='indeterminate') {
      const late=db.prepare('SELECT operation_id,revision,observed_at FROM delegated_landing_corrections WHERE report_id=? AND operation_id=?')
        .get(receipt,landing.operation_id);
      if(late)fields.landing.late_evidence={...late,disposition:'historical_exact_branch'};
    }
  }
  const receipts = db.prepare('SELECT body FROM delegated_result_receipts WHERE report_id=? AND request_id=?').get(receipt,row.request_id);
  if(fields.candidate?.state==='materialized') {
    const {materialized_path,changed_path_receipt:_privateCoverageReceipt,...publicCandidate}=fields.candidate;
    fields.candidate=publicCandidate;
  }
  const receiptBody=receipts?JSON.parse(receipts.body):null;
  // The settled owner leg lives on its obligation row; the intake result and receipts are never rewritten.
  // What a reader sees is the settled leg over the intake record, so a passed check reads as passed and
  // publication finds the per-check receipts (v3:48).
  const leg=obligations.find(({kind,operation_id,state,receipt:body})=>kind==='verification'&&operation_id===receipt+':verification'&&
    state!=='open'&&body?.verification&&typeof body.verification==='object'&&!Array.isArray(body.verification)&&
    ['passed','failed','not_run'].includes(body.verification.state));
  if(leg) {
    if(leg.receipt.verification.state==='passed'&&!settledPassMatches({
      leg,candidate:fields.candidate,receiptBody,receipt,requestId:row.request_id
    })) {
      const reason='verification_receipt_mismatch';
      fields.verification={state:'not_run',reason,plan:null,checks:[],acceptance:[]};
      // Do not let a contradictory pass leak through the alternative
      // evidence list. The original durable records remain unchanged.
      leg.state='unresolved';
      leg.receipt={state:'not_run',reason};
      if(receiptBody) delete receiptBody.e5_check_runs;
    } else {
      fields.verification=withCheckEvidence(leg.receipt.verification);
      if(receiptBody&&Array.isArray(leg.receipt.receipts)) receiptBody.e5_check_runs=leg.receipt.receipts;
    }
  }
  return {...fields,obligations,...(receiptBody?{receipts:receiptBody}:{})};
}

export function readPrivateMaterializedCandidate(db,requestId) {
  const row=db.prepare(`SELECT dr.fields FROM delegated_results dr JOIN reports r ON r.receipt_id=dr.report_id
    WHERE r.request_id=? AND dr.request_id=r.request_id AND r.late=0`).get(requestId);
  const candidate=row?JSON.parse(row.fields).candidate:null;
  return candidate?.state==='materialized'?candidate:null;
}
