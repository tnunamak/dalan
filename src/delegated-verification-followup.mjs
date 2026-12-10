import { readPrivateMaterializedCandidate } from './delegated-results-store.mjs';
import { verifyMaterializedCandidate } from './delegated-candidate-verifier.mjs';

// The frozen owner requirements are deliberately not commonly persisted on
// this pin. Integration must resolve the exact admission record, not prose,
// current repository metadata, or an opt-in supplied by the worker.
export const readCommittedVerificationRequirements=()=>null;
const typedReasons=new Set(['host_busy','host_execution_input_mismatch','check_not_allowlisted','host_immutable_snapshot_unavailable','scope_paths_read_isolation_unavailable','host_stop_unverified','host_execution_unavailable','candidate_changed']);

export function scheduleCommittedVerification(store,{requestId,reportId,readRequirements=readCommittedVerificationRequirements,
  stillPermitted,readTreeDigest,runCheck,now=()=>new Date().toISOString()}) {
  const frozen=readRequirements(requestId);
  if(frozen==null) return null;
  const db=store.db;
  const privateCandidate=()=>readPrivateMaterializedCandidate(db,requestId);
  // No runner operation or writer transaction happens in the finish call.
  return new Promise(resolve=>setImmediate(resolve)).then(async()=>{
    const candidate=privateCandidate();
    if(!candidate||candidate.report_id!==reportId) return null;
    const operationId=reportId+':verification';
    const opened=store.transaction(()=>db.prepare(`INSERT OR IGNORE INTO delegated_result_obligations
      (report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
      SELECT dr.report_id,dr.request_id,'verification','open',?,NULL,?,? FROM delegated_results dr
      JOIN reports r ON r.receipt_id=dr.report_id AND r.request_id=dr.request_id
      JOIN delegated_result_receipts receipts ON receipts.report_id=r.receipt_id
      WHERE dr.report_id=? AND dr.request_id=? AND r.late=0
        AND json_extract(dr.fields,'$.candidate.tree_digest')=?`)
      .run(operationId,now(),now(),reportId,requestId,candidate.tree_digest).changes===1);
    if(!opened) return null;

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
      verification.reason=absent.values().next().value;
      for(const check of [...verification.checks,...verification.acceptance])
        if(check?.state==='not_run'&&absent.has(check.check_id)) check.reason=absent.get(check.check_id);
    }

    return store.transaction(()=>{
      const exact=privateCandidate();
      if(!exact||exact.report_id!==reportId||exact.tree_digest!==candidate.tree_digest||
        exact.materialized_path!==candidate.materialized_path) return null;
      const settled=db.prepare(`UPDATE delegated_result_obligations SET state=?,receipt=?,updated_at=?
        WHERE report_id=? AND request_id=? AND kind='verification' AND operation_id=? AND state='open'`)
        .run(verification.state==='passed'?'done':'failed',JSON.stringify({state:verification.state,reason:verification.reason}),
          now(),reportId,requestId,operationId).changes;
      if(!settled) return null;
      if(db.prepare(`UPDATE delegated_results SET fields=json_set(fields,'$.verification',json(?))
        WHERE report_id=? AND request_id=?`).run(JSON.stringify(verification),reportId,requestId).changes!==1||
        db.prepare(`UPDATE delegated_result_receipts SET body=json_set(body,'$.e5_check_runs',json(?))
        WHERE report_id=? AND request_id=?`).run(JSON.stringify(receipts),reportId,requestId).changes!==1)
        throw new Error('verification receipt transaction was not bound to the report');
      return result;
    });
  });
}
