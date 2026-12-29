// Presentation of metadata already supplied by an owner result; never reads a job.
const ms=value=>typeof value==='string'&&value?Date.parse(value):NaN;
const duration=(start,end)=>{
  const a=ms(start), b=ms(end);
  return Number.isFinite(a)&&Number.isFinite(b)&&b>=a?b-a:null;
};
const seconds=n=>n===null?'not reported':`${n/1000} s`;
const count=n=>Number.isSafeInteger(n)&&n>=0?String(n):'not reported';

export function afterJobCost(job) {
  const timing=job.timing??{}, attempts=timing.attempts;
  const waited=duration(job.created_at,timing.first_substantive_at);
  let worked=null;
  if(Array.isArray(attempts)&&attempts.length) {
    const spans=attempts.map(a=>duration(a?.first_substantive_at,a?.ended_at));
    if(spans.every(n=>n!==null)) {
      const total=spans.reduce((sum,n)=>sum+n,0);
      if(Number.isSafeInteger(total))worked=total;
    }
  } else worked=duration(timing.first_substantive_at,timing.ended_at);
  const usage=job.worker_usage;
  const reported=usage?.source==='worker_reported'&&
    [usage.input_tokens,usage.output_tokens].some(n=>Number.isSafeInteger(n)&&n>=0);
  const tokens=reported?`tokens (worker reported): input ${count(usage.input_tokens)}, output ${count(usage.output_tokens)}`:'tokens not reported';
  return `Cost: waited ${seconds(waited)}; worked ${seconds(worked)}; ${tokens}; allowance not reported.`;
}

export function matchingFinishedReply(job,result,id) {
  return job?.status==='finished'&&result?.status==='finished'&&job.request_id===id&&
    result.request_id===id&&typeof result.receipt_id==='string'&&result.receipt_id.length>0&&
    job.report?.receipt_id===result.receipt_id;
}

// This is owner-facing feedback wording, not the decision operation.
export function showDecisionPrompt(job,terminalFeedback=false) {
  if (job?.status !== 'finished' || job.decision || job.superseded_by || job.revised_by) return false;
  const outcome = job.report?.outcome;
  return ['completed', 'done'].includes(outcome) ||
    (terminalFeedback && ['blocked', 'failed', 'refused_by_provider'].includes(outcome));
}
