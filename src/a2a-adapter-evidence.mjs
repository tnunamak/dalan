// Offline evidence gate only. A passing record cannot authorize dispatch.
const requirements=['offer','accept','question','result','stop_requested','stop_observed','recover'];
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const word=x=>typeof x==='string'&&/^[A-Za-z0-9_.:-]{1,128}$/.test(x);
const seq=x=>Number.isSafeInteger(x)&&x>=0;
const types={
  offer:['adapter_admission','offered'],
  accept:['remote_task','accepted'],
  question:['owner_question','identified'],
  result:['owner_report','sealed'],
  stop_requested:['adapter_receipt','requested'],
  stop_observed:['independent_stop_observer','stopped'],
  recover:['owner_recovery','original'],
};

export function evaluateA2aAdapterEvidence(record,expected){
  const problems=[];
  const base=['adapter_id','revision','resource_fingerprint','protocol','binding','sdk'];
  if(!word(expected?.adapter_id)||!hex(expected?.revision)||!hex(expected?.resource_fingerprint)||
     expected?.protocol!=='1.0'||expected?.binding!=='JSONRPC'||!word(expected?.sdk)||
     !record||base.some(k=>record[k]!==expected[k]))problems.push('adapter_identity_or_negotiation_mismatch');
  const work=record?.work,stop=record?.stop_case;
  const validCase=c=>word(c?.request_id)&&word(c?.remote_task_id)&&word(c?.remote_context_id)&&
    seq(c?.epoch)&&c.epoch>=1&&word(c?.lease_id);
  // A conversation context may span both observations, but the provider
  // task and the claim lease must be independent as well as the local request.
  if(!validCase(work)||!validCase(stop)||work.request_id===stop.request_id||
    work.remote_task_id===stop.remote_task_id||work.lease_id===stop.lease_id)
    problems.push('invalid_or_nonindependent_case_binding');
  const rows=Array.isArray(record?.receipts)?record.receipts:[];
  if(rows.some(row=>!row||!requirements.includes(row.stage)))problems.push('unexpected_receipt_stage');
  const byStage={};
  for(const stage of requirements){
    const selected=rows.filter(row=>row?.stage===stage);
    if(selected.length!==1){problems.push(stage+(selected.length?'_ambiguous':'_missing'));continue;}
    const r=selected[0],bound=stage.startsWith('stop_')?stop:work,[issuer,state]=types[stage];
    if(!word(r.id)||!seq(r.sequence)||r.issuer!==issuer||r.state!==state||
      r.adapter_id!==expected?.adapter_id||r.revision!==expected?.revision||r.resource_fingerprint!==expected?.resource_fingerprint||
      !bound||['request_id','remote_task_id','remote_context_id','lease_id','epoch'].some(k=>r[k]!==bound[k]))
      problems.push(stage+'_receipt_binding_mismatch');
    byStage[stage]=r;
  }
  const {offer,accept,question,result,recover,stop_requested:requestStop,stop_observed:observedStop}=byStage;
  if(new Set(Object.values(byStage).map(x=>x.id)).size!==Object.keys(byStage).length)problems.push('duplicate_receipt_identity');
  if(offer&&accept&&(!word(offer.operation_id)||accept.operation_id!==offer.operation_id||accept.sequence<=offer.sequence))
    problems.push('accept_did_not_follow_original_offer');
  if(accept&&question&&result&&(!word(question.question_id)||question.sequence<=accept.sequence||result.sequence<=question.sequence||!hex(result.report_sha256)))
    problems.push('question_or_authoritative_result_unbound');
  if(result&&recover&&(recover.original_receipt_id!==result.id||recover.report_sha256!==result.report_sha256||recover.sequence<=result.sequence))
    problems.push('recovery_did_not_return_original_result');
  if(requestStop&&observedStop&&(requestStop.id!==observedStop.request_receipt_id||observedStop.sequence<=requestStop.sequence||
      requestStop.compute_stopped!==null||observedStop.compute_stopped!==true))
    problems.push('physical_stop_not_independently_observed');
  return {qualified:problems.length===0,problems};
}
