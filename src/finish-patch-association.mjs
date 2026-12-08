// Associate only bridge-sealed native patch artifacts within this exact grant.
// A finish that already has a workspace association keeps that association.
export function associateFinishPatch(evidence,db,requestId,claimId,epoch) {
  if(evidence?.patch_artifact!=null)return evidence;
  const rows=db.prepare(`SELECT id,size,sha256 FROM artifacts
    WHERE request_id=? AND claim_id=? AND origin_claim_id=? AND origin_epoch=?
      AND kind='patch' AND sealed=1 ORDER BY id`).all(requestId,claimId,claimId,epoch);
  if(rows.length>1) return {...evidence,patch_association_note:{
    code:'ambiguous_sealed_patches',artifact_ids:rows.map(row=>row.id),
  }};
  const patch=rows[0];
  if(!patch||!Number.isSafeInteger(patch.size)||patch.size<=0||!/^[a-f0-9]{64}$/.test(patch.sha256??''))return evidence;
  return {...evidence,patch_artifact:{
    artifact_id:patch.id,size:patch.size,sha256:patch.sha256,kind:'patch',sealed:true,
  }};
}
