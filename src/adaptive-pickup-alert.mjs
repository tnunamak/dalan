import {randomUUID} from 'node:crypto';
import { eligibleWaitMs } from './pickup-evidence.mjs';
import { classifyDisposition } from './pickup-digest.mjs';

// One alert per worker about jobs that it could take and does not take. It changes no job and no deadline.
const MINUTE=60_000, MAX=120*MINUTE, HISTORY_MS=14*24*60*MINUTE, MIN_SAMPLES=20, NAMED=20;
// The newest rows of all workers that are read for the history: 14 days on a busy bridge, and a fixed cost on any other.
const HISTORY_ROWS=10_000;
const key=worker=>'pickup_alert_v1:'+worker;
/**
 * How long a ready job of this worker may wait before the owner is told: {after_ms,basis,pickups}. The owner's own time comes first.
 * Else it is the wait that 95 of 100 of the worker's pickups stayed under, never less than the pickup deadline and never over two hours,
 * so that a bad week does not teach Dalan to be silent.
 */
export function pickupAlertTime(db,worker,limits,nowMs) {
  const configured=limits.workerPickupAlertMs?.[worker], floor=limits.dispatchBoundMs??20*MINUTE;
  if(configured!==undefined)return {after_ms:configured,basis:'worker_pickup_alert_ms',pickups:null};
  const waits=db.prepare(`SELECT * FROM pickup_deadlines WHERE id>(SELECT max(id) FROM pickup_deadlines)-${HISTORY_ROWS} AND worker=? AND closed_reason='claimed'
    AND capacity_state='known' AND closed_at>=?`).all(worker,new Date(nowMs-HISTORY_MS).toISOString())
    .map(row=>eligibleWaitMs(row,Date.parse(row.closed_at))).filter(n=>Number.isFinite(n)&&n>=0).sort((a,b)=>a-b);
  if(waits.length<MIN_SAMPLES)return {after_ms:floor,basis:'dispatch_bound_ms',pickups:waits.length};
  return {after_ms:Math.max(floor,Math.min(MAX,waits[Math.ceil(waits.length*.95)-1])),basis:'pickups',pickups:waits.length};
}
// {episode,settled,jobs}: the alert that is open for this worker, or null. A damaged record cannot say which jobs were named. It then
// stands for every job that waits now: silence about those, and not for ever.
function read(db,worker) {
  const raw=db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key(worker))?.value;
  if(raw===undefined)return null;
  try {const v=JSON.parse(raw);if(typeof v.episode==='string'&&typeof v.settled==='boolean'&&Array.isArray(v.jobs))return v;}catch{}
  const jobs=db.prepare('SELECT DISTINCT request_id FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL').all(worker).map(r=>r.request_id);
  const state={episode:randomUUID(),settled:true,jobs};
  save(db,worker,state);
  return state;
}
function save(db,worker,state) {
  db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key(worker),JSON.stringify(state));
}
const drop=(db,worker)=>db.prepare('DELETE FROM bridge_state WHERE key=?').run(key(worker));
// Does one of the named jobs still wait for its first pickup since the alert? A job that was taken and came back starts a new wait.
function stillWaiting(db,worker,state) {
  const queued=db.prepare("SELECT 1 FROM assignments WHERE request_id=? AND target_worker=? AND status='queued' AND cancelled_at IS NULL");
  const taken=db.prepare("SELECT 1 FROM pickup_deadlines WHERE request_id=? AND closed_reason IN ('claimed','claimed_elsewhere') AND closed_at>=? LIMIT 1");
  return state.jobs.some(id=>queued.get(id,worker)&&!(state.at&&taken.get(id,state.at)));
}
// Eligibility and free places are read again immediately before the alert.
function late(store,worker,afterMs) {
  if(store.paused()||store.holdingBreak(worker)||store.capacityHoldUntil(worker))return [];
  const capacity=store.deadlineCapacity(worker);
  if(capacity.state!=='known'||!(capacity.free_lanes>0)||store.allDeadlineLanesStarted(worker,capacity))return [];
  const eligible=store.deadlineEligibility()(worker), now=store.nowMs();
  return store.db.prepare("SELECT * FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL AND capacity_state='known' AND stage_state='eligible' AND paused_since IS NULL ORDER BY opened_at,id").all(worker)
    .filter(row=>eligible.has(row.request_id)&&!store.pickupDeadlineClosure(row,()=>eligible))
    .map(row=>({id:row.request_id,ms:eligibleWaitMs(row,now)})).filter(row=>row.ms>=afterMs);
}
/**
 * The send ledger keeps one key from going out twice, whatever happens between two steps. So the episode is saved before the send, and
 * an episode without an outcome is sent again under its own key, with the jobs that wait then.
 */
export async function sendAdaptivePickupAlerts(store,limits,send,log=()=>{}) {
  const {db}=store;
  for(const {worker} of db.prepare('SELECT DISTINCT worker FROM pickup_deadlines WHERE closed_at IS NULL ORDER BY worker').all()) {
    try {
      const usual=pickupAlertTime(db,worker,limits,store.nowMs());
      const alert=store.inTransaction(()=>{
        let state=read(db,worker);
        if(state&&!stillWaiting(db,worker,state)) {drop(db,worker);state=null;}
        if(state?.settled)return null;
        const jobs=late(store,worker,usual.after_ms);
        if(!jobs.length)return null;
        state={episode:state?.episode??randomUUID(),settled:false,at:store.stamp(),jobs:[...new Set([...state?.jobs??[],...jobs.map(job=>job.id)])]};
        save(db,worker,state);
        return {state,jobs};
      });
      if(!alert)continue;
      const {state,jobs}=alert, names=jobs.slice(0,NAMED).map(job=>`${job.id} (${Math.floor(job.ms/MINUTE)} min)`).join(', ');
      const text=`${worker}: ${jobs.length} ready job(s) waiting to be taken: ${names}${jobs.length>NAMED?` (+${jobs.length-NAMED} more)`:''}. ${usual.basis==='pickups'?'Usual for this worker: up to':'You are told after'} ${Math.round(usual.after_ms/MINUTE)} min.`;
      const outcome=classifyDisposition(await send('Dalan attention',text,`alert:adaptive_pickup:${worker}:${state.episode}`,{routine:false,deadline:true}));
      if(outcome==='retry')continue;
      store.inTransaction(()=>{
        if(read(db,worker)?.episode!==state.episode)return;
        if(outcome==='abandon')drop(db,worker); else save(db,worker,{...state,settled:true});
      });
    } catch {log({kind:'pickup_alert_unconfirmed',worker});}
  }
}
