import {attemptKey,collectWorkTiming,WORK_TIMING_TYPES} from './work-timing.mjs';
const ms=value=>typeof value==='number'?value:Date.parse(value??'');
const benchmarkWorkers=['dot','muse'];
// Match the worker profile's identity vocabulary without reading it or inferring an installed worker list.
const namedWorker=worker=>typeof worker==='string'&&/^[a-z][a-z0-9_-]{0,31}$/.test(worker)&&worker!=='pool'&&worker!=='unknown';
const emptyWorker=()=>({claimed_ms:0,attributed_closed_attempts:0,attributed_active_attempts:0,
  unknown_attempt_ends:0,observed_substantive_ms:0,unknown_substantive_starts:0,exact_reads:0,use_receipts:0});
const isProbe=id=>/^release_probe_[a-f0-9]{44}$/.test(id);
const identity=attemptKey;
const dayMs=86_400_000;
const elapsed=(a,b)=>Math.max(0,b-a);
const clean=Math.round;

export function releaseAdoptionReport({now=Date.now(),...input}){
  return releaseAdoptionReportFromTiming({...input,now},collectWorkTiming(input.events));
}

function releaseAdoptionReportFromTiming({day,now=Date.now(),jobs,claims,handoffs=[],reads=[],uses=[]},timing){
  const start=Date.parse(day+'T00:00:00.000Z');
  if(typeof day!=='string'||!/^\d{4}-\d\d-\d\d$/.test(day)||!Number.isFinite(start)||
    new Date(start).toISOString().slice(0,10)!==day||!Number.isFinite(now)||now<start)throw Error('invalid UTC report day');
  const end=Math.min(start+dayMs,now);
  const output=new Map(benchmarkWorkers.map(worker=>[worker,emptyWorker()]));
  const rowFor=worker=>{
    if(!output.has(worker))output.set(worker,emptyWorker());
    return output.get(worker);
  };
  const byJob=new Map(jobs.map(j=>[j.request_id,j]));
  const active=new Map(claims.filter(c=>c.state==='active').map(c=>[identity(c),c]));
  const fleetFiller=new Set(handoffs.filter(h=>h.kind==="fleet_filler"&&typeof h.request_id==="string").map(h=>h.request_id));
  const grouped=new Map(), observed=new Map();let excluded=0,unattributed=0;
  const add=(groups,key,lo,hi)=>{ if(hi>lo){const list=groups.get(key)??[];list.push([lo,hi]);groups.set(key,list);} };
  for(const [requestId,attempts] of timing.byJob)for(const entry of attempts){
    const key=entry.key, begin=entry.claimed, job=byJob.get(requestId), worker=entry.worker;
    if(begin>=end)continue;
    const claim=active.get(key), seenEnd=entry.end;
    if(seenEnd<=start)continue;
    if(isProbe(requestId)||job?.classification==='fleet_filler'||fleetFiller.has(requestId)){excluded++;continue;}
    if(job?.caller_waiting!==1||job?.owner_bound!==true||!namedWorker(worker)){unattributed++;continue;}
    // Active time is a lease interval, not evidence someone was computing.
    // An old attempt without a known close or current active lease stays unknown.
    const lease=ms(claim?.lease_deadline_at);
    const close=Number.isFinite(seenEnd)?seenEnd:Number.isFinite(lease)?Math.min(now,lease):null;
    if(close===null){rowFor(worker).unknown_attempt_ends++;continue;}
    const lo=Math.max(start,begin), hi=Math.min(end,close);
    if(hi<=lo)continue;
    const row=rowFor(worker);
    row[Number.isFinite(seenEnd)?'attributed_closed_attempts':'attributed_active_attempts']++;
    const groupKey=JSON.stringify([worker,requestId]);
    add(grouped,groupKey,lo,hi);
    const substantive=entry.started;
    if(!Number.isFinite(substantive))row.unknown_substantive_starts++;
    else add(observed,groupKey,Math.max(lo,substantive),hi);
  }
  for(const [groups,field] of [[grouped,'claimed_ms'],[observed,'observed_substantive_ms']])for(const [k,intervals] of groups){
    const worker=JSON.parse(k)[0];
    intervals.sort((a,b)=>a[0]-b[0]);
    let lo=intervals[0][0],hi=intervals[0][1],total=0;
    for(const [a,b] of intervals.slice(1)){if(a>hi){total+=elapsed(lo,hi);lo=a;hi=b;}else hi=Math.max(hi,b);}
    output.get(worker)[field]+=total+elapsed(lo,hi);
  }
  for(const row of output.values()){
    row.claimed_slot_hours=clean(row.claimed_ms/3600)/1000;
    row.observed_substantive_slot_hours=clean(row.observed_substantive_ms/3600)/1000;
  }
  // A finish alone is neither a read nor a use. Each distinct job counts once per day, for the worker that finished it.
  for(const [rows,field] of [[reads,'exact_reads'],[uses,'use_receipts']]){
    const seen=new Set();
    for(const row of rows){
      const at=ms(row.at);
      if(!(at>=start)||!(at<end)||isProbe(row.request_id)||!namedWorker(row.worker)||seen.has(row.request_id))continue;
      seen.add(row.request_id);rowFor(row.worker)[field]++;
    }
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
  const additional=[...output.keys()].filter(name=>!benchmarkWorkers.includes(name)).sort();
  const workers=Object.fromEntries([...benchmarkWorkers,...additional].map(name=>[name,output.get(name)]));
  return {day,coverage:'retained live claim events; caller-waiting owner-bound subset, not all user work; benchmark workers always have rows, other names require observations; not worker configuration or capacity',
    workers,excluded_attempts:excluded,unattributed_attempts:unattributed,
    reads_and_use_coverage:'exact_reads counts distinct jobs whose named consumer read the exact result that day (a read by anyone else leaves no receipt); use_receipts counts distinct jobs the owner recorded as used that day (integrate with a revision and receipt); a finish alone counts in neither; worker is the one that finished the job',
    handoffs:{...counts,coverage:'supplied eligible observations only; no fleet-wide denominator'}};
}

// The SQL pre-filter only bounds the scan; the pure report applies the exact day rule again.
const dayBounds=(day,now)=>{
  const start=Date.parse(day+'T00:00:00.000Z');
  return [new Date(start).toISOString(),new Date(Math.min(start+dayMs,now)).toISOString()];
};

export function collectReleaseAdoption(db,{day,now,handoffs}){
  // No prompt, result, note, token or user text is selected from the database.
  const jobs=db.prepare(`SELECT a.request_id,a.caller_waiting,a.owner_hash IS NOT NULL AS bound,
    EXISTS(SELECT 1 FROM owner_submit_commands c WHERE c.request_id=a.request_id)
    OR EXISTS(SELECT 1 FROM continuing_subagent_jobs s WHERE s.request_id=a.request_id) AS offer
    FROM assignments a`).all().map(j=>({request_id:j.request_id,caller_waiting:j.caller_waiting,owner_bound:j.bound===1,durable_offer:j.offer===1}));
  const events=db.prepare(`SELECT request_id,claim_id,epoch,worker,type,at,outcome,source
    FROM lifecycle_events WHERE source='live' AND type IN (${WORK_TIMING_TYPES})
    AND at <= ? ORDER BY id`).all(new Date(now).toISOString());
  // Only an attempt without an observed close can use a claim's lease in the report.
  // Do not infer a close from today's job status: the journal may be incomplete,
  // or this may be a report for an earlier day. Look up just those request IDs.
  const end=Math.min(Date.parse(day+'T00:00:00.000Z')+dayMs,now);
  const timing=collectWorkTiming(events);
  const needed=[...timing.byJob].filter(([,attempts])=>
    attempts.some(entry=>entry.claimed<end&&!Number.isFinite(entry.end))).map(([id])=>id);
  const current=db.prepare("SELECT request_id,worker,claim_id,epoch,lease_deadline_at,state FROM claims WHERE request_id=? AND state='active'");
  const claims=needed.flatMap(id=>current.all(id));
  // Both tables are append-only. The worker is the one that finished the job (reports.worker); the day is filtered by the pure report.
  const reads=db.prepare(`SELECT c.request_id,c.at,r.worker FROM consumption_receipts c JOIN reports r ON r.request_id=c.request_id
    WHERE c.at >= ? AND c.at < ?`).all(...dayBounds(day,now));
  const uses=db.prepare(`SELECT u.request_id,u.at,r.worker FROM owner_use_receipts u JOIN reports r ON r.request_id=u.request_id
    WHERE u.at >= ? AND u.at < ?`).all(...dayBounds(day,now));
  return releaseAdoptionReportFromTiming({day,now,jobs,claims,handoffs,reads,uses},timing);
}
