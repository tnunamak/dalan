import { readPrivateMaterializedCandidate } from './delegated-results-store.mjs';
import { verifyMaterializedCandidate } from './delegated-candidate-verifier.mjs';

// The frozen owner requirements are deliberately not commonly persisted on
// this pin. Integration must resolve the exact admission record, not prose,
// current repository metadata, or an opt-in supplied by the worker.
export const readCommittedVerificationRequirements=()=>null;
// Exported for the per-reason fixes in src/forge-verification.mjs.
export const typedReasons=new Set(['host_busy','host_execution_not_admitted','verification_install_unsupported','verification_definition_changed','host_execution_input_mismatch','check_not_allowlisted','host_immutable_snapshot_unavailable','scope_paths_read_isolation_unavailable','owner_verification_sensitive_paths_present','credential_isolation_unavailable','host_stop_unverified','host_execution_unavailable','candidate_changed','dependency_preparation_failed','dependency_preparation_timed_out',
  'companion_declaration_missing','companion_digest_mismatch','owner_plan_invalid','owner_verification_config_unavailable','setup_cancelled',
  'sensitive_policy_unavailable','no_tests_ran']);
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
    if(!pending()) return null;

    const absent=new Map();
    // A process crash leaves the open row intact. No failure is invented.
    // All runner observations are bound by the existing verifier.
    const result=await verifyMaterializedCandidate({frozen,candidate,stillPermitted,readTreeDigest,
      runCheck:async spec=>{
        const answer=await runCheck(spec);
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
      const exact=privateCandidate();
      if(!exact||exact.report_id!==reportId||exact.tree_digest!==candidate.tree_digest||
        exact.materialized_path!==candidate.materialized_path) return null;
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
        if(!pending()) return null;
        const reason=authorized===false?'verification_permission_changed':'verification_permission_unavailable';
        const leg={...verification,state:'not_run',reason};
        // Record the owner leg on its own obligation row; never rewrite the
        // intake result/receipts, and keep the real receipts observed.
        const settled=db.prepare(`UPDATE delegated_result_obligations SET state=?,receipt=?,updated_at=?
          WHERE report_id=? AND request_id=? AND kind='verification' AND operation_id=? AND state='open'`)
          .run(authorized===false?'refused':'unresolved',
            JSON.stringify({state:'not_run',reason,verification:leg,receipts}),now(),reportId,requestId,operationId).changes;
        return settled?{verification:leg,receipts}:null;
      }
      // A busy/unavailable host is not a failed worker: map by state, then reason.
      const reasons=[verification.reason,...verification.checks,...verification.acceptance]
        .map(entry=>typeof entry==='string'?entry:entry?.reason).filter(Boolean);
      const refused=new Set(['permission_withdrawn','verification_permission_changed','check_not_allowlisted',
        'host_execution_not_admitted','owner_plan_not_recorded','owner_plan_empty','owner_requirements_invalid',
        'owner_plan_invalid','owner_verification_sensitive_paths_present','sensitive_policy_unavailable']);
      const indeterminate=new Set(['host_stop_unverified','candidate_changed','candidate_digest_unavailable',
        'host_execution_input_mismatch','candidate_identity_not_recorded']);
      const disposition=verification.state==='passed'?'done':verification.state==='failed'?'failed'
        :reasons.some(reason=>refused.has(reason))?'refused'
        :reasons.some(reason=>indeterminate.has(reason))?'indeterminate':'unresolved';
      // Settle as a separately keyed leg record on the obligation row. The
      // intake fields/receipts are not rewritten, and a missing receipts row
      // (old reports) cannot roll the settlement back.
      const settled=db.prepare(`UPDATE delegated_result_obligations SET state=?,receipt=?,updated_at=?
        WHERE report_id=? AND request_id=? AND kind='verification' AND operation_id=? AND state='open'`)
        .run(disposition,JSON.stringify({state:verification.state,reason:verification.reason,verification,receipts}),
          now(),reportId,requestId,operationId).changes;
      if(!settled) return null;
      return result;
    });
  }).finally(()=>active.delete(reportId));
}
