const ms=value=>typeof value==='number'?value:Date.parse(value??'');
const stamp=n=>Number.isFinite(n)?new Date(n).toISOString():null;
export const WORK_TIMING_TYPES="'claimed','work_started','completed','cancelled','abandoned','withdraw_work'";
const jobTerminal=new Set(['completed','cancelled','withdraw_work']);
const attemptTerminal=new Set([...jobTerminal,'abandoned']);
const include=e=>e.type!=='withdraw_work'||['done','confirmed'].includes(e.outcome);
export const attemptKey=e=>JSON.stringify([e.request_id,e.worker,e.claim_id,e.epoch]);
const usable=e=>typeof e.claim_id==='string'&&e.claim_id.length>0&&Number.isInteger(e.epoch)&&
  typeof e.worker==='string'&&e.worker!=='unknown';

export function collectWorkTiming(events){
  const claims=new Map(), starts=new Map(), closes=new Map(), jobCloses=new Map();
  for(const e of events){
    const t=ms(e.at);
    if(e.source!=='live'||!Number.isFinite(t)||!include(e))continue;
    if(jobTerminal.has(e.type))jobCloses.set(e.request_id,Math.min(t,jobCloses.get(e.request_id)??Infinity));
    if(!usable(e))continue;
    const k=attemptKey(e);
    if(e.type==='claimed'&&(!claims.has(k)||t<ms(claims.get(k).at)))claims.set(k,e);
    if(e.type==='work_started'){
      if(!starts.has(k))starts.set(k,[]);
      starts.get(k).push(t);
    }
    if(attemptTerminal.has(e.type)){
      if(!closes.has(k))closes.set(k,[]);
      closes.get(k).push(t);
    }
  }
  const byJob=new Map();
  for(const [k,entry] of claims){
    const claimed=ms(entry.at),jobEnd=jobCloses.get(entry.request_id)??Infinity;
    const end=Math.min(...(closes.get(k)??[]).filter(t=>t>=claimed&&t<=jobEnd));
    const started=Math.min(...(starts.get(k)??[]).filter(t=>t>=claimed&&t<=Math.min(jobEnd,end)));
    const row={key:k,worker:entry.worker,epoch:entry.epoch,claimed,started,end};
    if(!byJob.has(entry.request_id))byJob.set(entry.request_id,[]);
    byJob.get(entry.request_id).push(row);
  }
  return {byJob,jobCloses};
}

export function summarizeWorkTiming(timing,requestId,status){
  const rows=timing.byJob.get(requestId)??[];
  const terminal=status==='finished'||status==='cancelled';
  return {
    first_substantive_at:stamp(Math.min(...rows.map(r=>r.started))),
    ended_at:terminal?stamp(timing.jobCloses.get(requestId)):null,
    attempts:rows.sort((a,b)=>a.claimed-b.claimed||a.epoch-b.epoch).map(row=>({
      worker:row.worker,epoch:row.epoch,claimed_at:stamp(row.claimed),
      first_substantive_at:stamp(row.started),ended_at:stamp(row.end),
    })),
  };
}
