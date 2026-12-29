import {randomUUID} from 'node:crypto';
import { eligibleWaitMs } from './pickup-evidence.mjs';
import { classifyDisposition } from './pickup-digest.mjs';
import { dotLivenessTold } from './dot-liveness.mjs';

// One alert per worker about jobs that it could take and does not take. It changes no job and no deadline.
const MINUTE=60_000, MAX=120*MINUTE, HISTORY_MS=14*24*60*MINUTE, MIN_SAMPLES=20, NAMED=20;
// The worker's newest pickups that are read for its history, so that the cost stays fixed however busy it is.
const HISTORY_ROWS=1_000;
// How long after an alert that certainly did not go out, and cannot go out under its key any more, the next one is tried.
const AGAIN_MS=10*MINUTE;
const key=worker=>'pickup_alert_v1:'+worker;
/**
 * How long a ready job of this worker may wait before the owner is told: {after_ms,basis,pickups}. The owner's own time comes first.
 * Else it is the wait that 95 of 100 of the worker's pickups stayed under, never less than the pickup deadline and never over two hours,
 * so that a bad week does not teach Dalan to be silent.
 */
export function pickupAlertTime(db,worker,limits,nowMs,waits=null) {
  const configured=limits.workerPickupAlertMs?.[worker], floor=limits.dispatchBoundMs??20*MINUTE;
  if(configured!==undefined)return {after_ms:configured,basis:'worker_pickup_alert_ms',pickups:null};
  waits??=pickupWaits(db,worker,nowMs);
  if(waits.length<MIN_SAMPLES)return {after_ms:floor,basis:'dispatch_bound_ms',pickups:waits.length};
  return {after_ms:Math.max(floor,Math.min(MAX,waits[Math.ceil(waits.length*.95)-1])),basis:'pickups',pickups:waits.length};
}
/** How long this worker's own pickups of the last 14 days waited, in ms, shortest first (its newest 1,000 at most). */
export function pickupWaits(db,worker,nowMs) {
  return db.prepare(`SELECT * FROM pickup_deadlines WHERE worker=? AND closed_reason='claimed' AND closed_at>=? AND capacity_state='known'
    ORDER BY closed_at DESC LIMIT ${HISTORY_ROWS}`).all(worker,new Date(nowMs-HISTORY_MS).toISOString())
    .map(row=>eligibleWaitMs(row,Date.parse(row.closed_at))).filter(n=>Number.isFinite(n)&&n>=0).sort((a,b)=>a-b);
}
// {episode,settled,at,jobs,not_before?}: the alert that is open for this worker, or null. A damaged record cannot say which jobs were named. It then
// stands for the jobs that are late now, which it may have named: silence about those, and about no job that becomes late afterwards when none is.
// No time in it lies further ahead than Dalan itself ever writes, so a wrong one cannot silence an alert for longer than that.
const isText=value=>typeof value==='string'&&value!=='';
const isTime=(value,nowMs)=>{const ms=Date.parse(value);return ms<=nowMs+AGAIN_MS&&new Date(ms).toISOString()===value;};
const sound=(v,nowMs)=>isText(v?.episode)&&typeof v.settled==='boolean'&&isTime(v.at,nowMs)&&Array.isArray(v.jobs)&&v.jobs.every(isText)&&
  (v.not_before===undefined||isTime(v.not_before,nowMs));
function read(store,worker,afterMs) {
  const {db}=store;
  const raw=db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key(worker))?.value;
  if(raw===undefined)return null;
  try {const v=JSON.parse(raw);if(sound(v,store.nowMs()))return v;}catch{}
  const state={episode:randomUUID(),settled:true,at:store.stamp(),jobs:late(store,worker,afterMs).map(job=>job.id)};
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
  return state.jobs.some(id=>queued.get(id,worker)&&!taken.get(id,state.at));
}
// What the send means for the alert: 'settled' when it arrived or may have, 'retry' when the same key may still send, and 'again' when
// this key certainly did not send and never will (held for quiet hours, out of attempts, or reserved by a run that stopped before the
// send). This is the only sender of these keys and sends one at a time, so a row found `reserved` proves that no send began.
function result(answer) {
  if(['reserved','not_sending'].includes(answer.disposition))return 'again';
  // The send began and another step settled its row: it may have arrived.
  if(answer.disposition==='conflict')return 'settled';
  const kind=classifyDisposition(answer);
  return kind==='retry'?'retry':kind==='abandon'?'again':'settled';
}
// Eligibility and free places are read again immediately before the alert.
function late(store,worker,afterMs) {
  if(store.paused()||store.holdingBreak(worker)||store.capacityHoldUntil(worker))return [];
  const capacity=store.deadlineCapacity(worker);
  if(capacity.state!=='known'||!(capacity.free_lanes>0)||store.allDeadlineLanesStarted(worker,capacity))return [];
  const eligible=store.deadlineEligibility()(worker), now=store.nowMs();
  return store.db.prepare("SELECT * FROM pickup_deadlines WHERE worker=? AND closed_at IS NULL AND capacity_state='known' AND stage_state='eligible' AND paused_since IS NULL ORDER BY opened_at,id").all(worker)
    .filter(row=>eligible.has(row.request_id)&&!store.pickupDeadlineClosure(row,()=>eligible)&&!dotLivenessTold(store.db,row.request_id,Date.parse(row.opened_at)))
    .map(row=>({id:row.request_id,ms:eligibleWaitMs(row,now)})).filter(row=>row.ms>=afterMs);
}
// The one cause that the owner can repair. It is only a hint, so its own fault must not cost the alert.
function lostChannel(store,worker) {
  try {
    const lost=store.lostWakeChannel(worker);
    if(!lost)return '';
    if(lost.runner==='stopped')return ' Dalan cannot start this worker now: its `dalan worker run` is not running. Start it again on the computer where the worker runs.';
    return ' Dalan could wake this worker before and cannot now: its wake-up channel no longer works. It sees a job only when it asks by itself. Open the app where it runs and refresh its connection to Dalan there.';
  } catch {return '';}
}
/** Has the open alert of this worker gone out, or may have, with this job in it, and is this still the same wait? */
export function pickupAlertNamed(store,worker,requestId) {
  try {
    const v=JSON.parse(store.db.prepare('SELECT value FROM bridge_state WHERE key=?').get(key(worker))?.value??'null');
    return sound(v,store.nowMs())&&v.settled&&v.jobs.includes(requestId)&&stillWaiting(store.db,worker,{...v,jobs:[requestId]});
  } catch {return false;}
}
/**
 * The send ledger keeps one key from going out twice, whatever happens between two steps. So the episode is saved before the send, and
 * an episode without an outcome is sent again under its own key, with the jobs that wait then. A key that can never send gives way to a
 * new one after ten minutes: an alert is late then, never lost.
 */
export async function sendAdaptivePickupAlerts(store,limits,send,log=()=>{}) {
  const {db}=store;
  for(const {worker} of db.prepare('SELECT DISTINCT worker FROM pickup_deadlines WHERE closed_at IS NULL ORDER BY worker').all()) {
    try {
      const usual=pickupAlertTime(db,worker,limits,store.nowMs());
      const alert=store.inTransaction(()=>{
        let state=read(store,worker,usual.after_ms);
        if(state&&!stillWaiting(db,worker,state)) {drop(db,worker);state=null;}
        if(state?.settled||state?.not_before>store.stamp())return null;
        const jobs=late(store,worker,usual.after_ms);
        if(!jobs.length)return null;
        state={episode:state?.episode??randomUUID(),settled:false,at:store.stamp(),jobs:[...new Set([...state?.jobs??[],...jobs.map(job=>job.id)])]};
        save(db,worker,state);
        return {state,jobs};
      });
      if(!alert)continue;
      const {state,jobs}=alert, names=jobs.slice(0,NAMED).map(job=>`${job.id} (${Math.floor(job.ms/MINUTE)} min)`).join(', ');
      const text=`${worker}: ${jobs.length} ready job(s) waiting to be taken: ${names}${jobs.length>NAMED?` (+${jobs.length-NAMED} more)`:''}. ${usual.basis==='pickups'?'Usual for this worker: up to':'You are told after'} ${Math.round(usual.after_ms/MINUTE)} min.${lostChannel(store,worker)}`;
      const outcome=result(await send('Dalan attention',text,`alert:adaptive_pickup:${worker}:${state.episode}`,{routine:false,deadline:true}));
      if(outcome==='retry')continue;
      store.inTransaction(()=>{
        if(read(store,worker,usual.after_ms)?.episode!==state.episode)return;
        save(db,worker,outcome==='settled'?{...state,settled:true}:
          {...state,episode:randomUUID(),not_before:new Date(store.nowMs()+AGAIN_MS).toISOString()});
      });
    } catch {log({kind:'pickup_alert_unconfirmed',worker});}
  }
}
