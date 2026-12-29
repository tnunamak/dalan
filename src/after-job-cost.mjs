// Presentation of metadata already supplied by an owner result; never reads a job.
const ms=value=>typeof value==='string'&&value?Date.parse(value):NaN;
const duration=(start,end)=>{
  const a=ms(start), b=ms(end);
  return Number.isFinite(a)&&Number.isFinite(b)&&b>=a?b-a:null;
};
const counted=n=>Number.isSafeInteger(n)&&n>=0;

// One line with the values that were reported, or null when none was.
export function afterJobCost(job) {
  const timing=job.timing??{}, attempts=timing.attempts;
  const waited=duration(job.created_at,timing.first_substantive_at);
  let worked=null;
  if(Array.isArray(attempts)&&attempts.length) {
    // An earlier attempt that ended before any work adds nothing. The last one gave the result: without a start its time is not known.
    // Two attempts may overlap when a claim was taken over: that time counts once.
    const began=attempts.filter((a,i)=>i===attempts.length-1||a?.first_substantive_at!==null||!a?.ended_at);
    if(began.length&&began.every(a=>duration(a?.first_substantive_at,a?.ended_at)!==null)) {
      const spans=began.map(a=>[ms(a.first_substantive_at),ms(a.ended_at)]).sort((a,b)=>a[0]-b[0]);
      let total=0, until=-Infinity;
      for(const [from,to] of spans) { total+=Math.max(0,to-Math.max(from,until)); until=Math.max(until,to); }
      if(Number.isSafeInteger(total))worked=total;
    }
  } else worked=duration(timing.first_substantive_at,timing.ended_at);
  const usage=job.worker_usage?.source==='worker_reported'?job.worker_usage:{};
  const tokens=[['input',usage.input_tokens],['output',usage.output_tokens]].filter(([,n])=>counted(n)).map(([name,n])=>`${name} ${n}`);
  const known=[
    ...(waited===null?[]:[`waited ${waited/1000} s`]),
    ...(worked===null?[]:[`worked ${worked/1000} s`]),
    ...(tokens.length?[`tokens (worker reported): ${tokens.join(', ')}`]:[]),
  ];
  return known.length?`Cost: ${known.join('; ')}.`:null;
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
