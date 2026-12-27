// Observational and process-local: after a bridge restart the count begins again.
// No job is moved, hidden, or judged. Store only bounded IDs already returned
// to the authenticated worker, for matching an owner's own job later.
// An agent may look often and take jobs only at its own times, for example every 15 minutes: half an hour is well past that.
// Looks more than an hour apart are no row of looks: what is said must be true of now.
const MIN_LOOKS=5, MIN_MS=1_800_000, MAX_GAP_MS=3_600_000, MAX_KEYS=128, MAX_JOBS=50;
const iso=ms=>new Date(ms).toISOString();
export function createReadyLookWatch({now=Date.now,knownWorker=()=>true}={}) {
  const workers=new Map();
  function prune() {
    for(const name of workers.keys())if(!knownWorker(name))workers.delete(name);
  }
  function entry(worker) {
    if(!knownWorker(worker))return null;
    const found=workers.get(worker), ms=now();
    if(!Number.isFinite(ms)||found&&(ms<found.last||ms-found.last>MAX_GAP_MS)){workers.delete(worker);return null;}
    return found??null;
  }
  function record(worker, data) {
    // Nothing is ready for it, so it has nothing left to take.
    if(data.accepted&&data.callId&&data.readyCount===0){workers.delete(worker);return;}
    if(!data.accepted||!data.callId||!(data.recommended>0)||!(data.readyCount>0)||!data.readyIds?.length||!knownWorker(worker))return;
    prune();
    const ms=now(); if(!Number.isFinite(ms))return;
    let state=entry(worker);
    if(!state){state={first:ms,last:ms,looks:0,readyCount:0,seen:new Set(),jobs:new Map()};workers.set(worker,state);}
    if(state.seen.has(data.callId))return;
    state.seen.add(data.callId);
    if(state.seen.size>MAX_KEYS)state.seen.delete(state.seen.values().next().value);
    state.last=ms;state.looks++;state.readyCount=data.readyCount;
    for(const id of data.readyIds.slice(0,MAX_JOBS)){
      const seen=state.jobs.get(id), job=seen&&ms-seen.last<=MAX_GAP_MS?seen:{first:ms,looks:0,last:ms};
      job.looks++;job.last=ms;state.jobs.delete(id);state.jobs.set(id,job);
      while(state.jobs.size>MAX_JOBS)state.jobs.delete(state.jobs.keys().next().value);
    }
  }
  const qualifies=(e)=>e&&e.looks>=MIN_LOOKS&&e.last-e.first>=MIN_MS&&now()-e.last<=MAX_GAP_MS;
  const view=(worker,state,episode)=>({worker,looks:episode.looks,since:iso(episode.first),last_look_at:iso(episode.last),last_ready_queued:state.readyCount});
  return {
    observe(data){record(data.worker,data);},
    // It asked for a job by name or number. What came of that is told elsewhere; it did not leave the jobs lying.
    claimed(worker){workers.delete(worker);},
    forWorker(worker){const state=entry(worker);return qualifies(state)?view(worker,state,state):null;},
    forJob(worker,id){const state=entry(worker),job=state?.jobs.get(id);return qualifies(job)?view(worker,state,job):null;},
    status(names){prune();return names.flatMap(worker=>{const state=entry(worker);return qualifies(state)?[view(worker,state,state)]:[];});},
  };
}
export function formatReadyLook(row,{job=false}={}){
  const jobs=row.last_ready_queued===1?'1 job was':`${row.last_ready_queued} jobs were`;
  const line=`${row.worker} asked for jobs ${row.looks} times since ${row.since} and took none, although ${jobs} ready for it.`;
  return job?`${line} One of its waiting jobs may put it off: cancel one that does not belong there, or send this job to another worker.`:line;
}
