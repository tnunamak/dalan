// Tells the owner once when a worker's code jobs come back whole clearly less often than before. It only reads jobs.
import { ownWorkers } from './workers.mjs';
import { terminalSafeLine } from './terminal-safe.mjs';

// The last day against the week before it; a worker with few jobs gets its last 20 against the 100 before them. A window of 20
// jobs alone tells nothing for a busy worker: one batch of hard jobs fills it. A fall must be large (25 points) and no chance
// (two-proportion z of 3.5: with a steady share and a look after each job, 20 against 100 is wrong less than once in 2,000).
const HOUR=3600000, DAY=24*HOUR, RECENT=20, PRIOR=100, DROP=.25, Z=3.5, OVER=.10, NEWEST=12000, LOOK=3*HOUR;
const PARTIAL=/^\s*(?:[-*#]\s*)?(?:partial(?:ly)?(?:\s+(?:implementation|result|patch|completion|completed|done|delivered|fix|success|work))?\s*(?:[:.;,–—-]|$)|completed\s+partially\b)/im;

// The newest finished code jobs of all workers, newest first. A job that the owner cancelled or that Dalan ended is left out: it
// says nothing about the worker. Whole: completed with a patch, not called partial, and not decided as useless by the owner.
// The CROSS JOINs keep the order of reading: left to itself SQLite walks every finished job.
const workerResultSql=`SELECT r.worker,r.request_id,r.created_at,r.outcome,substr(r.summary,1,2000) summary,substr(r.result,1,2000) result,
  json_extract(dr.fields,'$.result_outcome') result_outcome,
  (SELECT d.decision FROM decisions d WHERE d.request_id=r.request_id AND d.actor='owner' ORDER BY d.id DESC LIMIT 1) decision
FROM (SELECT request_id FROM reports ORDER BY created_at DESC,request_id DESC LIMIT ${NEWEST}) newest
CROSS JOIN reports r ON r.request_id=newest.request_id CROSS JOIN assignments a ON a.request_id=r.request_id LEFT JOIN delegated_results dr ON dr.report_id=r.receipt_id
WHERE r.late=0 AND a.status='finished' AND a.cancelled_at IS NULL AND json_extract(a.payload,'$.execution_scope')='implementation'
  AND EXISTS(SELECT 1 FROM lifecycle_events e WHERE e.request_id=r.request_id AND e.claim_id=r.claim_id AND e.type='completed' AND e.actor LIKE 'worker:%')
ORDER BY r.created_at DESC,r.request_id DESC`;
export const workerResultRows=db=>db.prepare(workerResultSql).all().map(row=>({worker:row.worker,request_id:row.request_id,at:Date.parse(row.created_at),
  whole:row.outcome==='completed'&&(row.result_outcome??'completed')==='completed'&&!['useful_negative','not_useful'].includes(row.decision)&&
    !PARTIAL.test(row.summary??'')&&!PARTIAL.test(row.result??'')}));

// rows: one worker's, newest first. null: too few jobs, or none in the last day, so there is nothing to say now.
export function compareWorkerResults(rows,now) {
  const day=rows.findIndex(row=>row.at<=now-DAY), size=Math.max(RECENT,day<0?rows.length:day);
  const recent=rows.slice(0,size), rest=rows.slice(size), week=rest.findIndex(row=>row.at<=now-8*DAY);
  const prior=rest.slice(0,Math.max(PRIOR,week<0?rest.length:week));
  if(day===0||recent.length<RECENT||prior.length<PRIOR) return null;
  const count=list=>list.filter(row=>row.whole).length, now_=count(recent), before=count(prior);
  const fall=before/prior.length-now_/recent.length, pooled=(before+now_)/(prior.length+recent.length);
  const z=fall/Math.sqrt(pooled*(1-pooled)*(1/recent.length+1/prior.length)||1);
  return {recent:[now_,recent.length],prior:[before,prior.length],drop:fall>=DROP-1e-9&&z>=Z,over:fall<=OVER,
    examples:recent.filter(row=>!row.whole).slice(0,2).map(row=>row.request_id)};
}
const share=([whole,all])=>`${whole} of ${all} (${Math.round(100*whole/all)}%)`;
const words=(worker,view)=>`Results of ${terminalSafeLine(worker)} got worse: ${share(view.recent)} of its latest code jobs came back whole, before that ${share(view.prior)}. `+
  `Look at: ${view.examples.map(id=>`dalan get ${terminalSafeLine(id)}`).join(' and ')}`;

// One message for each fall. It is over when the latest jobs are about as good as those before them: the worker is itself again,
// or this is what it now does. The start of the fall is kept before the message goes out, so a try after a restart is the same message.
// The times stand in alert_cursors: a row in bridge_state counts as a decision, and then no older backup could be restored.
export async function workerResultsAlerts(store,send) {
  const db=store.db, time=name=>Number(db.prepare('SELECT value FROM alert_cursors WHERE name=?').get(name)?.value)||0; // a damaged time counts as none
  const keep=(name,at)=>db.prepare('INSERT INTO alert_cursors(name,value) VALUES(?,?) ON CONFLICT(name) DO UPDATE SET value=excluded.value').run(name,at);
  const now=store.nowMs(), last=time('worker_results_checked');
  if(last<=now&&now-last<LOOK) return;
  keep('worker_results_checked',now);
  // With a long history this takes a third of a second: it is read beside the thread that answers everybody.
  const rows=store.historyThread&&store.hasLongHistory()
    ?await store.historyThread.read('worker_results',now).then(read=>read.value,()=>workerResultRows(db)):workerResultRows(db);
  for(const worker of ownWorkers(store.workers)) {
    const view=compareWorkerResults(rows.filter(row=>row.worker===worker),now);
    if(!view) continue;
    const fall=`worker_results_fall:${worker}`, told=`worker_results_told:${worker}`;
    let since=time(fall);
    if(since&&view.over) { db.prepare('DELETE FROM alert_cursors WHERE name IN (?,?)').run(fall,told); continue; }
    if(!since) { if(!view.drop) continue; since=now; keep(fall,since); }
    if(time(told)!==since&&await send('Dalan attention',words(worker,view),`alert:worker_results:${worker}:${since}`,{routine:true})) keep(told,since);
  }
}
