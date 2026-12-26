const hex=(value,length)=>typeof value==='string'&&new RegExp('^[a-f0-9]{'+length+'}$','u').test(value);
// Is the sealed candidate exactly this job's, this report's, this patch's and this base's?
const candidateBound=(got,{id,sha256,baseSha})=>{
  const candidate=got?.report?.delegated_result?.candidate;
  return candidate?.state==='materialized'&&candidate.request_id===id&&candidate.report_id===got.report.receipt_id&&
    Number.isSafeInteger(candidate.epoch)&&candidate.epoch>=1&&(got.claim?.epoch==null||got.claim.epoch===candidate.epoch)&&
    candidate.patch_sha256===sha256&&candidate.artifact_id===got.report.workspace_evidence?.patch_artifact?.artifact_id&&candidate.base_sha===baseSha&&
    hex(candidate.git_tree,40)&&hex(candidate.tree_digest,64)&&hex(candidate.execution_input_sha256,64);
};
// A result that no check of the owner judged, from a worker the owner trusts (auto_draft trusted_workers). Trust replaces a check that did
// not run. It never overrules one that failed or still runs, and the candidate stays bound to the sealed patch.
export function untestedResultProblem(got,pin) {
  const verification=got?.report?.delegated_result?.verification;
  const rows=[...(verification?.checks??[]),...(verification?.acceptance??[])];
  if(verification?.state==='failed'||rows.some(row=>row?.state==='failed')) return 'check_failed';
  return verification?.state==='not_run'&&verification.reason!=='verification_pending'&&candidateBound(got,pin)?null:'check_receipt_absent';
}
// Read-only match against the sealed result, approved plan, and its host receipts.
export function checkReceiptProblem(got,{id,sha256,baseSha}) {
  const result=got?.report?.delegated_result, verification=result?.verification, candidate=result?.candidate;
  const receipts=result?.receipts?.e5_check_runs, plan=result?.requirements?.plan;
  if(!Array.isArray(receipts)||!receipts.length||!plan||!Array.isArray(plan.checks)||!plan.checks.length) return 'check_receipt_absent';
  if(!candidateBound(got,{id,sha256,baseSha})) return 'check_receipt_absent';
  if(verification?.plan?.id!==plan.id||verification.plan.version!==plan.version) return 'check_receipt_absent';
  const rows=[...(verification.checks??[]),...(verification.acceptance??[])];
  for(const checkId of [...plan.checks,...(result.requirements.acceptance??[])]) {
    const row=rows.find(entry=>entry?.check_id===checkId);
    const minimum=Object.hasOwn(plan.min_evidence??{},checkId)?plan.min_evidence[checkId]:'attested_exit';
    if(!['attested_exit','observed_cases'].includes(minimum)||(minimum==='observed_cases'&&
      (row?.case_observation?.issuer!=='bridge_finish'||!Number.isSafeInteger(row.case_observation.count)||row.case_observation.count<1)))
      return 'check_receipt_absent';
    const matches=row?.state==='passed'&&row.issuer?.kind==='owner_host_check'&&typeof row.check_run_id==='string'?
      receipts.filter(entry=>entry?.run_id===row.check_run_id):[];
    const receipt=matches.length===1?matches[0]:null;
    if(!receipt || receipt.check_id!==checkId || receipt.request_id!==id || receipt.report_id!==candidate.report_id ||
       receipt.plan_id!==plan.id || receipt.plan_version!==plan.version || receipt.candidate_tree_digest!==candidate.tree_digest ||
       receipt.candidate_epoch!==candidate.epoch||receipt.start_tree_digest!==candidate.tree_digest||receipt.end_tree_digest!==candidate.tree_digest||
       receipt.execution_input_sha256!==candidate.execution_input_sha256||receipt.immutable_input_snapshot!=='verified'||
       receipt.state!=='passed' || receipt.exit_code!==0) return 'check_receipt_absent';
  }
  return null;
}
