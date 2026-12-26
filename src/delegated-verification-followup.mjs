import { randomUUID } from 'node:crypto';
import { readPrivateMaterializedCandidate, verificationObligationState } from './delegated-results-store.mjs';
import { verifyMaterializedCandidate } from './delegated-candidate-verifier.mjs';

// The frozen owner requirements are deliberately not commonly persisted on
// this pin. Integration must resolve the exact admission record, not prose,
// current repository metadata, or an opt-in supplied by the worker.
export const readCommittedVerificationRequirements=()=>null;
// Exported for the per-reason fixes in src/forge-verification.mjs.
export const typedReasons=new Set(['host_busy','host_execution_not_admitted','verification_install_unsupported','verification_definition_changed','host_execution_input_mismatch','check_not_allowlisted','host_immutable_snapshot_unavailable','scope_paths_read_isolation_unavailable','owner_verification_sensitive_paths_present','credential_isolation_unavailable','host_stop_unverified','host_execution_unavailable','candidate_changed','dependency_preparation_failed','dependency_preparation_timed_out',
  'companion_declaration_missing','companion_digest_mismatch','owner_plan_invalid','owner_verification_config_unavailable','setup_cancelled',
  'sensitive_policy_unavailable','no_tests_ran','no_tests_selected','verification_timed_out','verification_cancelled']);
const inFlightByStore=new WeakMap();
export function scheduleCommittedVerification(store,{requestId,reportId,readRequirements=readCommittedVerificationRequirements,
  stillPermitted,canConsumeReceipts=checkIds=>checkIds.every(checkId=>stillPermitted(checkId)===true),
  readTreeDigest,runCheck,now=()=>new Date().toISOString()}) {
  const frozen=readRequirements(requestId);
  if(frozen==null) return null;
  const db=store.db;
  const privateCandidate=()=>readPrivateMaterializedCandidate(db,requestId);
  // The finish owns the durable intent. This process claims one attempt and
  // never opens a new obligation after a stored terminal outcome.
  let active=inFlightByStore.get(store);
  if(!active) inFlightByStore.set(store,active=new Set());
  if(active.has(reportId)) return null;
  active.add(reportId);
  return new Promise(resolve=>setImmediate(resolve)).then(async()=>{
    const candidate=privateCandidate();
    if(!candidate||candidate.report_id!==reportId) return null;
    const operationId=reportId+':verification';
    const pending=()=>db.prepare(`SELECT 1 FROM delegated_result_obligations o
      JOIN delegated_results dr ON dr.report_id=o.report_id
      JOIN reports r ON r.receipt_id=dr.report_id AND r.request_id=dr.request_id
      WHERE o.report_id=? AND o.request_id=? AND o.operation_id=? AND o.kind='verification'
        AND o.state='open' AND r.late=0 AND json_extract(dr.fields,'$.candidate.tree_digest')=?`)
      .get(reportId,requestId,operationId,candidate.tree_digest);
    const sameCandidate=()=> {
      const exact=privateCandidate();
      return exact?.report_id===reportId && exact.tree_digest===candidate.tree_digest &&
        exact.materialized_path===candidate.materialized_path && exact.patch_sha256===candidate.patch_sha256 &&
        exact.base_sha===candidate.base_sha && exact.execution_input_sha256===candidate.execution_input_sha256;
    };
    const binding=JSON.stringify({base_sha:candidate.base_sha,patch_sha256:candidate.patch_sha256,
      tree_digest:candidate.tree_digest,execution_input_sha256:candidate.execution_input_sha256,
      plan:frozen.plan,acceptance:frozen.acceptance,definitions:frozen.checkDigests});
    const attemptId=randomUUID();
    const seized=store.transaction(()=>{
      if(!pending()||!sameCandidate()) return false;
      return db.prepare(`INSERT INTO delegated_verification_attempts
        (report_id,request_id,operation_id,attempt_id,binding,reserved_at)
        VALUES(?,?,?,?,?,?) ON CONFLICT(operation_id) DO NOTHING`)
        .run(reportId,requestId,operationId,attemptId,binding,now()).changes===1;
    });
    // A prior reservation is not proof that dispatch happened or stopped.
    // Leave it to the existing interrupted/indeterminate recovery path.
    if(!seized) return null;
    const ownsAttempt=()=>Boolean(db.prepare(`SELECT 1 FROM delegated_verification_attempts
      WHERE report_id=? AND request_id=? AND operation_id=? AND attempt_id=? AND binding=?`)
      .get(reportId,requestId,operationId,attemptId,binding));
    // Set once a run id is reserved or the runner is invoked: from then on a
    // check may have started, so the attempt stays seized whatever throws.
    let dispatched=false;
    const reserveRunId=checkId=>{
      const runId=store.transaction(()=>{
        if(!ownsAttempt()||!pending()||!sameCandidate()) return null;
        const reserved=randomUUID();
        const added=db.prepare(`INSERT INTO delegated_verification_attempt_runs
          (attempt_id,check_id,run_id,reserved_at) VALUES(?,?,?,?)
          ON CONFLICT(attempt_id,check_id) DO NOTHING`).run(attemptId,checkId,reserved,now()).changes;
        return added===1?reserved:null;
      });
      if(runId) dispatched=true;
      return runId;
    };
    // Terminal settlement ends the fence's work: the obligation row keeps the
    // receipt (with its run ids) and its non-open state refuses any later
    // dispatch, so the attempt row and its frozen binding are not retained
    // past settlement. Run rows cascade with it.
    const pruneAttempt=()=>db.prepare('DELETE FROM delegated_verification_attempts WHERE attempt_id=?').run(attemptId);
    const obligationSettled=()=>db.prepare(`SELECT state FROM delegated_result_obligations
      WHERE report_id=? AND request_id=? AND kind='verification' AND operation_id=?`)
      .get(reportId,requestId,operationId)?.state!=='open';
    try {

    const endedReceipts=JSON.parse(db.prepare(`SELECT receipt FROM delegated_result_obligations
      WHERE report_id=? AND request_id=? AND kind='verification' AND operation_id=?`).get(reportId,requestId,operationId)?.receipt??'null')?.receipts??[];
    const absent=new Map(endedReceipts.filter(receipt=>receipt.state==='not_run'&&typedReasons.has(receipt.reason)).map(receipt=>[receipt.check_id,receipt.reason]));
    const interrupted=new Set();
    // A process crash leaves the attempt and each reserved run ID intact.
    // All runner observations are bound by the existing verifier.
    const stillOpen=()=>!!pending();
    const result=await verifyMaterializedCandidate({frozen,candidate,
      stillPermitted:checkId=>stillOpen()&&stillPermitted(checkId),readTreeDigest,reserveRunId,endedReceipts,
      runCheck:async spec=>{
        if(!stillOpen()) return {state:'not_run',reason:'verification_no_longer_open'};
        dispatched=true;
        const answer=await runCheck(spec,{stillOpen});
        if(answer?.reason==='interrupted_by_update') interrupted.add(spec.check_id);
        if(answer?.state==='not_run'&&typedReasons.has(answer.reason)) absent.set(spec.check_id,answer.reason);
        return answer;
      }});
    const {verification,receipts}=result;
    if(verification.state==='not_run'&&absent.size&&
        !['candidate_changed','candidate_digest_unavailable'].includes(verification.reason)) {
      // Keep the overall reason (evidence_below_minimum, permission_withdrawn, ...); only per-check reasons are typed below.
      for(const check of [...verification.checks,...verification.acceptance])
        if(check?.state==='not_run'&&absent.has(check.check_id)) check.reason=absent.get(check.check_id);
    }
    // A check the verifier itself settled with a typed reason (no_tests_ran) names the leg too, not required_checks_not_run.
    if(verification.state==='not_run'&&verification.reason==='required_checks_not_run') {
      const typed=verification.checks.find(check=>check?.state==='not_run'&&typedReasons.has(check.reason));
      if(typed) verification.reason=typed.reason;
    }
    for(const receipt of receipts)
      if(receipt.state==='not_run'&&receipt.exit_code===null&&absent.has(receipt.check_id)) receipt.reason=absent.get(receipt.check_id);
    // Each check says which dependencies it ran with (v3 Amendment 3 item 3), from its own receipt.
    const dependencies=new Map(receipts.filter(receipt=>receipt.dependencies).map(receipt=>[receipt.check_id,receipt.dependencies]));
    for(const check of [...verification.checks,...verification.acceptance])
      if(check&&dependencies.has(check.check_id)) check.dependencies=dependencies.get(check.check_id);

    return store.transaction(()=>{
      if(!ownsAttempt()) return null;
      // A lost stop is evidence about the original invoked run, not a verdict about the current candidate.
      // Persist only that adverse evidence on its original obligation, including when the candidate changed.
      if(verification.host_stop==='unverified') {
        const stoppedUnknown=receipts.filter(receipt=>receipt.host_stop==='unverified')
          .map(({request_id,report_id,check_id,run_id,candidate_tree_digest,reason,host_stop})=>
            ({request_id,report_id,check_id,run_id,candidate_tree_digest,state:'not_run',reason,host_stop}));
        const failed=receipts.filter(receipt=>receipt.state==='failed'&&endedReceipts.some(previous=>
          previous.run_id===receipt.run_id&&previous.state==='failed'));
        const leg=failed.length?{...verification,state:'failed',reason:'required_check_failed',host_stop:'unverified'}:
          {state:'not_run',reason:'host_stop_unverified',host_stop:'unverified'};
        const preserved=[...failed,...stoppedUnknown];
        const settled=db.prepare(`UPDATE delegated_result_obligations SET state=?,receipt=?,updated_at=?
          WHERE report_id=? AND request_id=? AND kind='verification' AND operation_id=? AND state='open'`)
          .run(failed.length?'failed':'indeterminate',JSON.stringify({...leg,verification:leg,receipts:preserved}),now(),reportId,requestId,operationId).changes;
        return settled?{verification:leg,receipts:preserved}:null;
      }
      // Stopped for a restart, with every stop proved: no verdict. The obligation stays open with this mark and the receipts of the
      // checks that ended, and Dalan runs only the others again (Workspace.resumeInterruptedChecks), under a new attempt.
      if(interrupted.size) {
        if(!pending()) { if(obligationSettled()) pruneAttempt(); return null; }
        db.prepare(`UPDATE delegated_result_obligations SET receipt=?,updated_at=?
          WHERE report_id=? AND request_id=? AND kind='verification' AND operation_id=? AND state='open'`)
          .run(JSON.stringify({state:'not_run',reason:'interrupted_by_update',
            receipts:receipts.filter(receipt=>!interrupted.has(receipt.check_id))}),now(),reportId,requestId,operationId);
        pruneAttempt();
        return {interrupted:true};
      }
      if(!sameCandidate()) return null;
      // An earlier selector can lose permission while a later one is awaited.
      // Recheck current owner authority synchronously inside settlement before
      // consuming observed exits; a missing observation is not permission.
      const usedChecks=receipts.filter(receipt=>receipt.exit_code!==null).map(receipt=>receipt.check_id);
      let authorized=usedChecks.length===0?true:null;
      if(usedChecks.length) {
        try {authorized=canConsumeReceipts(usedChecks);} catch { /* unavailable policy fails closed */ }
      }
      if(authorized!==true) {
        // Only settle this exact still-pending obligation. A lawful earlier
        // commit remains historical, and no new host effect is started.
        if(!pending()) { if(obligationSettled()) pruneAttempt(); return null; }
        const reason=authorized===false?'verification_permission_changed':'verification_permission_unavailable';
        const leg={...verification,state:'not_run',reason};
        // Record the owner leg on its own obligation row; never rewrite the
        // intake result/receipts, and keep the real receipts observed.
        const settled=db.prepare(`UPDATE delegated_result_obligations SET state=?,receipt=?,updated_at=?
          WHERE report_id=? AND request_id=? AND kind='verification' AND operation_id=? AND state='open'`)
          .run(authorized===false?'refused':'unresolved',
            JSON.stringify({state:'not_run',reason,verification:leg,receipts}),now(),reportId,requestId,operationId).changes;
        if(settled) pruneAttempt();
        return settled?{verification:leg,receipts}:null;
      }
      // A busy/unavailable host is not a failed worker: map by state, then reason (one mapping with intake).
      const disposition=verificationObligationState(verification);
      // Settle as a separately keyed leg record on the obligation row. The
      // intake fields/receipts are not rewritten, and a missing receipts row
      // (old reports) cannot roll the settlement back.
      const settled=db.prepare(`UPDATE delegated_result_obligations SET state=?,receipt=?,updated_at=?
        WHERE report_id=? AND request_id=? AND kind='verification' AND operation_id=? AND state='open'`)
        .run(disposition,JSON.stringify({state:verification.state,reason:verification.reason,verification,receipts}),
          now(),reportId,requestId,operationId).changes;
      // Settled, or already settled by recovery: either way the obligation is
      // terminal and the attempt row has no retention left to serve.
      if(settled||obligationSettled()) pruneAttempt();
      if(!settled) return null;
      return result;
    });
    } catch(error) {
      // A throw before any dispatch (no run id reserved, runner never
      // invoked) must not seize the candidate until a restart: release the
      // attempt in one transaction, rechecking the durable facts there, so
      // an in-process retry can dispatch. Once dispatch may have happened
      // the fence stays for the interrupted/indeterminate recovery path.
      if(!dispatched) {
        try {
          store.transaction(()=>{
            if(ownsAttempt()&&pending()&&!db.prepare(
              'SELECT 1 FROM delegated_verification_attempt_runs WHERE attempt_id=?').get(attemptId))
              pruneAttempt();
          });
        } catch { /* the release itself failed; the original error stands */ }
      }
      throw error;
    }
  }).finally(()=>active.delete(reportId));
}
