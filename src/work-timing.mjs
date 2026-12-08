const ms=value=>typeof value==='number'?value:Date.parse(value??'');
const stamp=n=>Number.isFinite(n)?new Date(n).toISOString():null;
export const WORK_TIMING_TYPES="'claimed','work_started','completed','cancelled','abandoned','withdraw_work'";
const jobTerminal=new Set(['completed','cancelled','withdraw_work']);
const attemptTerminal=new Set([...jobTerminal,'abandoned']);
const include=e=>e.type!=='withdraw_work'||['done','confirmed'].includes(e.outcome);
export const attemptKey=e=>JSON.stringify([e.request_id,e.worker,e.claim_id,e.epoch]);
const usable=e=>typeof e.claim_id==='string'&&e.claim_id.length>0&&Number.isInteger(e.epoch)&&
  typeof e.worker==='string'&&e.worker!=='unknown';

// Callers supply lifecycle rows in journal ID order. Use that order for wall-clock ties.
const compare=(a,b)=>a.time-b.time||a.order-b.order;
const earliest=(a,b)=>!a||compare(b,a)<0?b:a;

export function collectWorkTiming(events){
  const claims=new Map(), starts=new Map(), closes=new Map(), jobCloses=new Map();
  let order=0;
  for(const e of events){
    const index=order++;
    const t=ms(e.at);
    if(e.source!=='live'||!Number.isFinite(t)||!include(e))continue;
    const point={time:t,order:index};
    if(jobTerminal.has(e.type))jobCloses.set(e.request_id,earliest(jobCloses.get(e.request_id),point));
    if(!usable(e))continue;
    const k=attemptKey(e);
    if(e.type==='claimed'&&(!claims.has(k)||compare(point,claims.get(k).point)<0))claims.set(k,{entry:e,point});
    if(e.type==='work_started'){
      if(!starts.has(k))starts.set(k,[]);
      starts.get(k).push(point);
    }
    if(attemptTerminal.has(e.type)){
      if(!closes.has(k))closes.set(k,[]);
      closes.get(k).push(point);
    }
  }
  const byJob=new Map();
  for(const [k,{entry,point}] of claims){
    const jobEnd=jobCloses.get(entry.request_id);
    const between=(event,limit)=>compare(event,point)>=0&&(!limit||compare(event,limit)<=0);
    const end=(closes.get(k)??[]).filter(event=>between(event,jobEnd)).reduce(earliest,undefined);
    const started=(starts.get(k)??[]).filter(event=>between(event,end??jobEnd)).reduce(earliest,undefined);
    const row={key:k,worker:entry.worker,epoch:entry.epoch,claimed:point.time,started:started?.time??Infinity,end:end?.time??Infinity};
    if(!byJob.has(entry.request_id))byJob.set(entry.request_id,[]);
    byJob.get(entry.request_id).push(row);
  }
  return {byJob,jobCloses:new Map([...jobCloses].map(([id,point])=>[id,point.time]))};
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
