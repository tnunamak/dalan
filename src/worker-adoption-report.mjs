const ms=value=>typeof value==='number'?value:Date.parse(value??'');
const workers=['dot','muse'];
const workerSet=new Set(workers);
const endings=new Set(['completed','cancelled','abandoned','detach','revoke_grant','withdraw_work']);
const isProbe=id=>/^release_probe_[a-f0-9]{44}$/.test(id);
const identity=(row)=>JSON.stringify([row.request_id,row.claim_id,row.epoch]);
const dayMs=86_400_000;
const elapsed=(a,b)=>Math.max(0,b-a);
const clean=Math.round;

export function releaseAdoptionReport({day,now=Date.now(),jobs,events,claims,handoffs=[]}){
  const start=Date.parse(day+'T00:00:00.000Z');
  if(typeof day!=='string'||!/^\d{4}-\d\d-\d\d$/.test(day)||!Number.isFinite(start)||
    new Date(start).toISOString().slice(0,10)!==day||!Number.isFinite(now)||now<start)throw Error('invalid UTC report day');
  const end=Math.min(start+dayMs,now);
  const output=Object.fromEntries(workers.map(w=>[w,{claimed_ms:0,attributed_closed_attempts:0,attributed_active_attempts:0,unknown_attempt_ends:0}]));
  const byJob=new Map(jobs.map(j=>[j.request_id,j]));
  const active=new Map(claims.filter(c=>c.state==='active').map(c=>[identity(c),c]));
  const started=new Map(), terminal=new Map(), finalJob=new Map();
  for(const e of events){
    if(e.source!=='live'||!Number.isFinite(ms(e.at)))continue;
    const at=ms(e.at),k=identity(e);
    if(e.type==='claimed'&&e.claim_id&&Number.isInteger(e.epoch)){
      const prior=started.get(k);
      if(!prior||at<ms(prior.at))started.set(k,e);
    }
    if(endings.has(e.type)&&(!['detach','revoke_grant','withdraw_work'].includes(e.type)||e.outcome==='done')){
      if(e.claim_id)terminal.set(k,Math.min(terminal.get(k)??Infinity,at));
      if(['completed','cancelled','withdraw_work'].includes(e.type))finalJob.set(e.request_id,Math.min(finalJob.get(e.request_id)??Infinity,at));
    }
  }
  const fleetFiller=new Set(handoffs.filter(h=>h.kind==="fleet_filler"&&typeof h.request_id==="string").map(h=>h.request_id));
  const grouped=new Map();let excluded=0,unattributed=0;
  for(const [key,entry] of started){
    const begin=ms(entry.at), job=byJob.get(entry.request_id), worker=entry.worker;
    if(!workerSet.has(worker)||begin>=end)continue;
    const claim=active.get(key), seenEnd=Math.min(terminal.get(key)??Infinity,finalJob.get(entry.request_id)??Infinity);
    if(seenEnd<=start)continue;
    if(isProbe(entry.request_id)||job?.classification==='fleet_filler'||fleetFiller.has(entry.request_id)){excluded++;continue;}
    if(job?.caller_waiting!==1||!job?.owner_bound){unattributed++;continue;}
    // Active time is a lease interval, not evidence someone was computing.
    // An old attempt without a known close or current active lease stays unknown.
    const lease=ms(claim?.lease_deadline_at);
    const close=Number.isFinite(seenEnd)?seenEnd:Number.isFinite(lease)?Math.min(now,lease):null;
    if(close===null){output[worker].unknown_attempt_ends++;continue;}
    const lo=Math.max(start,begin), hi=Math.min(end,close);
    if(hi<=lo)continue;
    output[worker][Number.isFinite(seenEnd)?'attributed_closed_attempts':'attributed_active_attempts']++;
    const groupKey=JSON.stringify([worker,entry.request_id]),group=grouped.get(groupKey)??[];
    group.push([lo,hi]);grouped.set(groupKey,group);
  }
  for(const [k,intervals] of grouped){
    const worker=JSON.parse(k)[0];
    intervals.sort((a,b)=>a[0]-b[0]);
    let lo=intervals[0][0],hi=intervals[0][1],total=0;
    for(const [a,b] of intervals.slice(1)){if(a>hi){total+=elapsed(lo,hi);lo=a;hi=b;}else hi=Math.max(hi,b);}
    output[worker].claimed_ms+=total+elapsed(lo,hi);
  }
  for(const row of Object.values(output))row.claimed_slot_hours=clean(row.claimed_ms/3600)/1000;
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
    handoffs:{...counts,coverage:'supplied eligible observations only; no fleet-wide denominator'}};
}

export function collectReleaseAdoption(db,{day,now,handoffs}){
  // No prompt, result, note, token or user text is selected from the database.
  const jobs=db.prepare(`SELECT a.request_id,a.caller_waiting,a.owner_hash IS NOT NULL AS bound,
    EXISTS(SELECT 1 FROM owner_submit_commands c WHERE c.request_id=a.request_id)
    OR EXISTS(SELECT 1 FROM continuing_subagent_jobs s WHERE s.request_id=a.request_id) AS offer
    FROM assignments a`).all().map(j=>({request_id:j.request_id,caller_waiting:j.caller_waiting,owner_bound:j.bound===1,durable_offer:j.offer===1}));
  const events=db.prepare(`SELECT request_id,claim_id,epoch,worker,type,at,outcome,source
    FROM lifecycle_events WHERE source='live' AND type IN ('claimed','completed','cancelled','abandoned','detach','revoke_grant','withdraw_work')
    AND at < ? ORDER BY id`).all(new Date(Math.min(now,Date.parse(day+'T00:00:00.000Z')+dayMs)).toISOString());
  const claims=db.prepare("SELECT request_id,claim_id,epoch,lease_deadline_at,state FROM claims WHERE state='active'").all();
  return releaseAdoptionReport({day,now,jobs,events,claims,handoffs});
}
