import {attemptKey,collectWorkTiming} from './work-timing.mjs';
import {canonicalKindSql} from './objectives.mjs';

const kindSql=canonicalKindSql("COALESCE(a.task_kind,json_extract(a.payload,'$.task_kind'),CASE WHEN a.review=1 THEN 'review' ELSE json_extract(a.payload,'$.execution_scope') END,'unknown')");
const stat=()=>({observed:[],right_censored:0,unknown:0,
  censoring:{cancelled_before_milestone:0,ongoing_at_cutoff:0,unverified:0}});
const summary=({observed,right_censored,unknown})=>{
  observed.sort((a,b)=>a-b);
  const n=observed.length;
  return {n,p50_ms:n?observed[Math.ceil(n*.5)-1]:null,p90_ms:n?observed[Math.ceil(n*.9)-1]:null,right_censored,unknown};
};
function record(stat,delay,censored,category) {
  if(Number.isFinite(delay)&&delay>=0) stat.observed.push(delay);
  else if(censored) {
    stat.right_censored++;
    stat.censoring[category]++;
  } else stat.unknown++;
}

const attemptEvidence=new Set(['claimed','work_started','abandoned']);

// The new per-milestone buckets partition the existing right_censored count.
// A closure or status alone is not evidence of a cancellation; an absent
// milestone remains about what was observed, not about time saved.
function censoringCategory(id,status,events,attempts,knownAttempts,jobEnd) {
  if(knownAttempts!==attempts.length||events.some(e=>e.request_id!==id)) return 'unverified';
  const byKey=new Map(attempts.map(e=>[e.key,e]));
  for(const e of events) {
    if(e.ms>jobEnd||!attemptEvidence.has(e.type)) continue;
    const attempt=byKey.get(attemptKey(e));
    if(!attempt||e.ms<attempt.claimed||(e.type==='work_started'&&e.ms>attempt.end)) return 'unverified';
  }
  if((status==='queued'||status==='claimed'&&attempts.length>0)&&!Number.isFinite(jobEnd)) return 'ongoing_at_cutoff';
  if(status!=='cancelled') return 'unverified';
  const cancellation=events.find(e=>e.type==='cancelled'&&(e.actor==='owner'||e.actor==='system'));
  if(!cancellation||!events.some(e=>e.type==='queued'&&e.actor==='owner'&&e.reason==null&&e.ms<=cancellation.ms)||
    events.some(e=>e.type==='completed'&&e.ms<=cancellation.ms)) return 'unverified';
  if((cancellation.claim_id!=null||cancellation.epoch!=null)&&!byKey.has(attemptKey(cancellation))) return 'unverified';
  // The native cancel transaction writes a job-scoped withdrawal before its
  // explicit cancelled event. The withdrawal alone does not qualify.
  if(jobEnd!==cancellation.ms&&!events.some(e=>e.type==='withdraw_work'&&e.outcome==='done'&&e.scope===`job:${id}`&&
    e.actor===cancellation.actor&&e.reason===cancellation.reason&&e.ms===jobEnd&&e.ms<=cancellation.ms)) return 'unverified';
  return 'cancelled_before_milestone';
}

export function workLatencyReport(db,timelines,{since,until,statusAt=(_id,status)=>status}) {
  const rows=db.prepare(`SELECT a.request_id,a.status,a.created_at,a.priority,${kindSql} kind,
      r.claim_id result_claim,r.worker result_worker,r.created_at result_at
    FROM assignments a LEFT JOIN reports r ON r.request_id=a.request_id AND r.late=0 AND r.created_at<?
    WHERE a.created_at>=? AND a.created_at<?`).all(until,since,until);
  const groups=new Map(), limit=Date.parse(until);
  for(const a of rows) {
    const priority_class=a.priority??'unknown', kind=a.kind, key=JSON.stringify([priority_class,kind]);
    const group=groups.get(key)??{priority_class,kind,jobs:0,claimed:stat(),started:stat(),result:stat()};
    groups.set(key,group);
    group.jobs++;
    const created=Date.parse(a.created_at);
    const events=(timelines.get(a.request_id)??[]).filter(e=>e.source==='live'&&e.ms>=created&&e.ms<limit);
    const queued=events.some(e=>e.type==='queued'&&e.actor==='owner'&&e.reason==null);
    const timing=collectWorkTiming(events), jobEnd=timing.jobCloses.get(a.request_id)??Infinity;
    const attempts=(timing.byJob.get(a.request_id)??[]).filter(e=>e.claimed<=jobEnd)
      .sort((a,b)=>a.claimed-b.claimed||a.epoch-b.epoch);
    const first=attempts[0];
    const firstClaim=first?.epoch===1?first.claimed:Infinity;
    // A missing earlier grant makes the first start unknowable, even if a later grant did start.
    let firstStart=Infinity;
    let knownAttempts=0;
    for(;knownAttempts<attempts.length&&attempts[knownAttempts].epoch===knownAttempts+1;knownAttempts++)
      firstStart=Math.min(firstStart,attempts[knownAttempts].started);
    const resultAt=Date.parse(a.result_at);
    const boundResult=Number.isFinite(resultAt)&&events.some(e=>e.type==='completed'&&e.claim_id===a.result_claim&&
      e.worker===a.result_worker&&e.ms>=resultAt&&attempts.some(x=>x.key===attemptKey(e)&&x.claimed<=resultAt&&x.end===e.ms));
    // An observed live submission without a result is censored if still in flight or known cancelled.
    // Finished legacy work with a missing milestone is unknown, not a slow or zero observation.
    const status=statusAt(a.request_id,a.status);
    const censored=queued&&(status!=='finished'&&(status!=='cancelled'||Number.isFinite(jobEnd)));
    const category=censored?censoringCategory(a.request_id,status,events,attempts,knownAttempts,jobEnd):'unverified';
    record(group.claimed,firstClaim-created,censored&&!first,category);
    record(group.started,firstStart-created,censored&&knownAttempts===attempts.length,category);
    record(group.result,boundResult?resultAt-created:Infinity,censored,category);
  }
  return {window:{since,until},cohort:'work_submitted_in_window',result_evidence:'non_late_report_bound_to_live_completion',
    by_class_and_kind:[...groups.values()].sort((a,b)=>a.priority_class.localeCompare(b.priority_class)||a.kind.localeCompare(b.kind))
      .map(({claimed,started,result,...group})=>({...group,claimed:summary(claimed),started:summary(started),result:summary(result),
        censoring:{claimed:claimed.censoring,started:started.censoring,result:result.censoring}}))};
}
