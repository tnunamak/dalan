// Read-only match against the sealed result, approved plan, and its host receipts.
export function checkReceiptProblem(got,{id,sha256,baseSha}) {
  const result=got?.report?.delegated_result, verification=result?.verification, candidate=result?.candidate;
  const receipts=result?.receipts?.e5_check_runs, plan=result?.requirements?.plan;
  const hex=(value,length)=>typeof value==='string'&&new RegExp('^[a-f0-9]{'+length+'}$','u').test(value);
  if(!Array.isArray(receipts)||!receipts.length||!plan||!Array.isArray(plan.checks)||!plan.checks.length) return 'check_receipt_absent';
  if(candidate?.state!=='materialized'||candidate.request_id!==id||candidate.report_id!==got.report.receipt_id||
     candidate.patch_sha256!==sha256||candidate.base_sha!==baseSha||!hex(candidate.git_tree,40)||!hex(candidate.tree_digest,64)) return 'check_receipt_absent';
  if(verification?.plan?.id!==plan.id||verification.plan.version!==plan.version) return 'check_receipt_absent';
  const rows=[...(verification.checks??[]),...(verification.acceptance??[])];
  for(const checkId of [...plan.checks,...(result.requirements.acceptance??[])]) {
    const row=rows.find(entry=>entry?.check_id===checkId);
    const receipt=row?.state==='passed'?receipts.find(entry=>entry?.run_id===row.check_run_id):null;
    if(!receipt || receipt.check_id!==checkId || receipt.request_id!==id || receipt.report_id!==candidate.report_id ||
       receipt.plan_id!==plan.id || receipt.plan_version!==plan.version || receipt.candidate_tree_digest!==candidate.tree_digest ||
       receipt.state!=='passed' || receipt.exit_code!==0) return 'check_receipt_absent';
  }
  return null;
}
