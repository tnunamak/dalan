import {attemptKey,collectWorkTiming,WORK_TIMING_TYPES} from './work-timing.mjs';
const ms=value=>typeof value==='number'?value:Date.parse(value??'');
const workers=['dot','muse'];
const workerSet=new Set(workers);
const isProbe=id=>/^release_probe_[a-f0-9]{44}$/.test(id);
const identity=attemptKey;
const dayMs=86_400_000;
const elapsed=(a,b)=>Math.max(0,b-a);
const clean=Math.round;

export function releaseAdoptionReport({day,now=Date.now(),jobs,events,claims,handoffs=[],resultEvidence}){
  const start=Date.parse(day+'T00:00:00.000Z');
  if(typeof day!=='string'||!/^\d{4}-\d\d-\d\d$/.test(day)||!Number.isFinite(start)||
    new Date(start).toISOString().slice(0,10)!==day||!Number.isFinite(now)||now<start)throw Error('invalid UTC report day');
  const end=Math.min(start+dayMs,now);
  const output=Object.fromEntries(workers.map(w=>[w,{claimed_ms:0,attributed_closed_attempts:0,attributed_active_attempts:0,unknown_attempt_ends:0}]));
  const byJob=new Map(jobs.map(j=>[j.request_id,j]));
  const active=new Map(claims.filter(c=>c.state==='active').map(c=>[identity(c),c]));
  const fleetFiller=new Set(handoffs.filter(h=>h.kind==="fleet_filler"&&typeof h.request_id==="string").map(h=>h.request_id));
  const grouped=new Map(), observed=new Map();let excluded=0,unattributed=0;
  const timing=collectWorkTiming(events);
  for(const row of Object.values(output))Object.assign(row,{observed_substantive_ms:0,unknown_substantive_starts:0});
  const add=(groups,key,lo,hi)=>{ if(hi>lo){const list=groups.get(key)??[];list.push([lo,hi]);groups.set(key,list);} };
  for(const [requestId,attempts] of timing.byJob)for(const entry of attempts){
    const key=entry.key, begin=entry.claimed, job=byJob.get(requestId), worker=entry.worker;
    if(!workerSet.has(worker)||begin>=end)continue;
    const claim=active.get(key), seenEnd=entry.end;
    if(seenEnd<=start)continue;
    if(isProbe(requestId)||job?.classification==='fleet_filler'||fleetFiller.has(requestId)){excluded++;continue;}
    if(job?.caller_waiting!==1||!job?.owner_bound){unattributed++;continue;}
    // Active time is a lease interval, not evidence someone was computing.
    // An old attempt without a known close or current active lease stays unknown.
    const lease=ms(claim?.lease_deadline_at);
    const close=Number.isFinite(seenEnd)?seenEnd:Number.isFinite(lease)?Math.min(now,lease):null;
    if(close===null){output[worker].unknown_attempt_ends++;continue;}
    const lo=Math.max(start,begin), hi=Math.min(end,close);
    if(hi<=lo)continue;
    output[worker][Number.isFinite(seenEnd)?'attributed_closed_attempts':'attributed_active_attempts']++;
    const groupKey=JSON.stringify([worker,requestId]);
    add(grouped,groupKey,lo,hi);
    const substantive=entry.started;
    if(!Number.isFinite(substantive))output[worker].unknown_substantive_starts++;
    else add(observed,groupKey,Math.max(lo,substantive),hi);
  }
  for(const [groups,field] of [[grouped,'claimed_ms'],[observed,'observed_substantive_ms']])for(const [k,intervals] of groups){
    const worker=JSON.parse(k)[0];
    intervals.sort((a,b)=>a[0]-b[0]);
    let lo=intervals[0][0],hi=intervals[0][1],total=0;
    for(const [a,b] of intervals.slice(1)){if(a>hi){total+=elapsed(lo,hi);lo=a;hi=b;}else hi=Math.max(hi,b);}
    output[worker][field]+=total+elapsed(lo,hi);
  }
  for(const row of Object.values(output)){
    row.claimed_slot_hours=clean(row.claimed_ms/3600)/1000;
    row.observed_substantive_slot_hours=clean(row.observed_substantive_ms/3600)/1000;
  }
  const counts={observed_eligible:0,verified_dalan:0,observed_local:0,unknown_route:0,denominator:null};
  const unique=new Map();
  for(const row of handoffs){
    const at=ms(row.at);
    if(row.eligible!==true||typeof row.id!=='string'||!row.id||at<start||!(at<end)||row.kind==='probe'||row.kind==='fleet_filler')continue;
    const job=byJob.get(row.request_id);
    const route=row.route==='local'&&!row.request_id?'local':
      row.route==='dalan'&&job?.owner_bound&&job?.durable_offer&&!isProbe(row.request_id)?'dalan':'unknown';
    // Replays are one observation. Conflicting outcomes are not resolved by input order.
    const old=unique.get(row.id);
    const marker=JSON.stringify([route,row.request_id??null]);
    unique.set(row.id,old===undefined||old===marker?marker:'["unknown",null]');
  }
  counts.observed_eligible=unique.size;
  for(const val of unique.values()){
    const route=JSON.parse(val)[0];counts[route==='dalan'?'verified_dalan':route==='local'?'observed_local':'unknown_route']++;
  }
  return {day,coverage:'retained live claim events; caller-waiting owner-bound subset, not all user work',
    workers:output,excluded_attempts:excluded,unattributed_attempts:unattributed,
    ...(resultEvidence===undefined?{}:{results:resultEvidenceSummary(resultEvidence,start,end,byJob,fleetFiller)}),
    handoffs:{...counts,coverage:'supplied eligible observations only; no fleet-wide denominator'}};
}

function resultEvidenceSummary(rows,start,end,byJob,fleetFiller){
  const reads=new Set(), uses=new Set();
  for(const row of rows){
    const at=ms(row.at),job=byJob.get(row.request_id);
    if(!Number.isFinite(at)||at<start||at>=end||job?.caller_waiting!==1||!job.owner_bound||
      job.classification==='fleet_filler'||fleetFiller.has(row.request_id)||isProbe(row.request_id)||
      typeof row.result_id!=='string'||!row.result_id)continue;
    const key=JSON.stringify([row.request_id,row.result_id]);
    if(row.kind==='exact_read')reads.add(key);
    if(row.kind==='explicit_use'&&typeof row.receipt_id==='string'&&row.receipt_id)uses.add(key);
  }
  return {unique_exact_reads:reads.size,unique_explicit_uses:uses.size,
    coverage:'supplied exact result and explicit use evidence only; neither is inferred from claims or delivery'};
}

export function collectReleaseAdoption(db,{day,now,handoffs}){
  // No prompt, result, note, token or user text is selected from the database.
  const jobs=db.prepare(`SELECT a.request_id,a.caller_waiting,a.owner_hash IS NOT NULL AS bound,
    EXISTS(SELECT 1 FROM owner_submit_commands c WHERE c.request_id=a.request_id)
    OR EXISTS(SELECT 1 FROM continuing_subagent_jobs s WHERE s.request_id=a.request_id) AS offer
    FROM assignments a`).all().map(j=>({request_id:j.request_id,caller_waiting:j.caller_waiting,owner_bound:j.bound===1,durable_offer:j.offer===1}));
  const events=db.prepare(`SELECT request_id,claim_id,epoch,worker,type,at,outcome,source
    FROM lifecycle_events WHERE source='live' AND type IN (${WORK_TIMING_TYPES})
    AND at <= ? ORDER BY id`).all(new Date(now).toISOString());
  const claims=db.prepare("SELECT request_id,worker,claim_id,epoch,lease_deadline_at,state FROM claims WHERE state='active'").all();
  return releaseAdoptionReport({day,now,jobs,events,claims,handoffs});
}
