// Bounded reporting only. No consumer of these samples may make work decisions.
export const windowMs=24*60*60*1000;
export const sampleGapMs=120000;
const minRepeatMs=15000, maxIntervals=256, prefix='worker_declared_idle_v1:';
const observed=s=>s==='idle'||s==='not_idle';
const safe=t=>Number.isSafeInteger(t)&&t>=0;
const empty=()=>({last:null,hold:0,intervals:[]});

function decode(text) {
  if(typeof text!=='string'||text.length>18000)return empty();
  try {
    const {last,hold,intervals}=JSON.parse(text);
    if(!safe(hold)||!Array.isArray(intervals)||intervals.length>maxIntervals||
      intervals.some((r,i)=>!Array.isArray(r)||r.length!==3||!safe(r[0])||!safe(r[1])||r[0]>=r[1]||
        !observed(r[2])||(i>0&&intervals[i-1][1]>r[0]))||
      (last!==null&&(!last||!safe(last.at)||typeof last.source!=='string'||!(last.state===null||observed(last.state)))))return empty();
    return {last,hold,intervals};
  } catch { return empty(); }
}

// Two matching, nearby samples can support an estimate between them. We do
// not extend the last observation into silence, or backfill before a sample.
export function observeWorkerIdle(prior,{at,source,state}) {
  if(!safe(at)||typeof source!=='string'||!source||!(state===null||observed(state)))return prior;
  const {last,hold}=prior;
  if(last&&at<last.at)return {...prior,last:null,hold:Math.max(hold,last.at+sampleGapMs)};
  const contested=!!(last&&source!==last.source&&at-last.at<=sampleGapMs+minRepeatMs);
  const holdUntil=contested?Math.max(hold,at+sampleGapMs):hold;
  if(!contested&&last&&source===last.source&&state===last.state&&at-last.at<minRepeatMs)return prior;
  let intervals=prior.intervals.filter(([,to])=>to>at-windowMs);
  if(last&&at>last.at&&!contested&&last.at>=holdUntil&&source===last.source&&
    state===last.state&&observed(state)&&at-last.at<=sampleGapMs&&
    (intervals.at(-1)?.[1]??0)<=last.at) {
    const tail=intervals.at(-1);
    if(tail?.[1]===last.at&&tail[2]===state)intervals[intervals.length-1]=[tail[0],at,state];
    else intervals.push([last.at,at,state]);
  }
  return {last:{at,source,state},hold:holdUntil,intervals:intervals.slice(-maxIntervals)};
}

export function summarizeWorkerIdle(intervals,now) {
  const from=now-windowMs;
  let idle=0,notIdle=0;
  for(const [lo,hi,state] of intervals) {
    const ms=Math.max(0,Math.min(hi,now)-Math.max(lo,from));
    if(state==='idle')idle+=ms;else notIdle+=ms;
  }
  const known=idle+notIdle;
  return {idle_ms:known?idle:null,not_idle_ms:known?notIdle:null,covered_ms:known,
    unknown_ms:windowMs-known,...(!known?{unknown_reason:'no corroborated worker declaration intervals'}:{})};
}

// Use existing owner-local generic state. Only opaque connection markers are
// retained, never emitted; enabled only where the worker declares local room.
export function createWorkerIdleReporter(store) {
  let get,put;
  const interrupted=new Set();
  const load=worker=>(get??=store.db.prepare('SELECT value FROM bridge_state WHERE key=?')).get(prefix+worker)?.value;
  return {
    observe(worker,sample) {
      try {
        store.inTransaction(()=>{
          const saved=decode(load(worker));
          const prior=interrupted.has(worker)?{...saved,last:null}:saved;
          const next=observeWorkerIdle(prior,sample);
          if(next!==saved)(put??=store.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')).run(prefix+worker,JSON.stringify(next));
        });
        interrupted.delete(worker);
      } catch (error) {
        interrupted.add(worker);
        throw error;
      }
    },
    metrics(workers,now) {
      return {window_ms:windowMs,sample_gap_ms:sampleGapMs,by_worker:Object.fromEntries(workers.map(worker=>{
        try { return [worker,summarizeWorkerIdle(decode(load(worker)).intervals,now)]; }
        catch { return [worker,{...summarizeWorkerIdle([],now),unknown_reason:'worker declaration history unavailable'}]; }
      }))};
    }
  };
}
