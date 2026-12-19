// Keep confirmed demand process-local: a replacement process must see a fresh
// authenticated declaration. Persist only the bounded metric intervals, not identities.
import { hintGeneration } from './w4-returning-poll.mjs';
export const starvationSampleMs=5_000;
const maxGap=2*starvationSampleMs, demandLifetime=60_000;
export const starvationSchema=`CREATE TABLE IF NOT EXISTS worker_starvation_intervals(
  worker TEXT NOT NULL, start_ms INTEGER NOT NULL, end_ms INTEGER NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('starved','not_starved')),
  PRIMARY KEY(worker,start_ms), CHECK(end_ms>start_ms));
  CREATE INDEX IF NOT EXISTS worker_starvation_end ON worker_starvation_intervals(end_ms);`;

// Use the same scoped claim-room and ready-queue policy as list_pending.
export function inspectWorkerStarvation(store,demand,{laneCapacity,claimCapacity,quiescing}) {
  const {worker,subject,connection_id,slots,generation}=demand;
  if(quiescing()||store.paused()||store.holdingBreak(worker)||store.capacityHoldUntil(worker)) return null;
  const live=store.activeSubscriptions().find(sub=>sub.worker===worker&&sub.principal===subject&&
    (store.subscriptionConnection(sub)?.connection_id??null)===(connection_id??null)&&store.admissionSubscriptionReady(sub));
  if(!live)return null;
  const {ready,available}=store.batchClaimRoom(subject,worker,laneCapacity,claimCapacity,generation);
  const head=ready[0]?.request_id??null;
  return {name:slots>0&&available>0&&head!==null?'starved':'not_starved',
    key:JSON.stringify([live.id,live.verified_at,head,available,slots])};
}

export function createWorkerStarvation(store,inspect) {
  const demands=new Map(), previous=new Map();
  const latest=store.db.prepare('SELECT start_ms,end_ms,state FROM worker_starvation_intervals WHERE worker=? ORDER BY start_ms DESC LIMIT 1');
  const insert=store.db.prepare('INSERT INTO worker_starvation_intervals VALUES(?,?,?,?)');
  const extend=store.db.prepare('UPDATE worker_starvation_intervals SET end_ms=? WHERE worker=? AND start_ms=?');
  function persist(worker,start,end,state) {
    store.inTransaction(()=>{
      const last=latest.get(worker);
      if(last&&last.end_ms>start)return; // clock rollback must not double-count
      if(last?.end_ms===start&&last.state===state)extend.run(end,worker,last.start_ms);
      else insert.run(worker,start,end,state);
    });
  }
  function sample() {
    const now=store.nowMs();
    for(const [worker,demand] of demands) {
      if(now<demand.at||now>=demand.at+demandLifetime) {
        demands.delete(worker); previous.delete(worker); continue;
      }
      const state=inspect(demand);
      const before=previous.get(worker);
      // Exclude gaps, changed evidence, interruptions and demand replacement.
      // Equality includes the actual ready head, so replacing work at an endpoint
      // cannot create a fictitious duration with the same queue size.
      if(before&&before.state&&state&&before.state.key===state.key&&before.state.name===state.name&&
          now>before.at&&now-before.at<=maxGap) persist(worker,before.at,now,state.name);
      previous.set(worker,{at:now,state});
    }
  }
  return {
    observe(principal,slots) {
      const {worker,subject,connection_id}=principal, generation=hintGeneration(principal);
      if(typeof worker!=='string'||typeof subject!=='string')return;
      const prior=demands.get(worker);
      if(!Number.isInteger(slots)||slots<0) {
        demands.delete(worker); previous.delete(worker); return;
      }
      const at=store.nowMs();
      if(prior&&(at<prior.at||at>=prior.at+demandLifetime||prior.subject!==subject||
          prior.connection_id!==connection_id||prior.slots!==slots)) previous.delete(worker);
      demands.set(worker,{worker,subject,connection_id,generation,slots,at});
      sample();
    },
    forget(worker){demands.delete(worker);previous.delete(worker);},
    sample,
    reset(){demands.clear();previous.clear();},
  };
}

export function workerStarvationReport(store,since,until) {
  const {db}=store;
  const totals=db.prepare(`SELECT worker,
    sum(min(end_ms,?2)-max(start_ms,?1)) observed_ms,
    sum(CASE WHEN state='starved' THEN min(end_ms,?2)-max(start_ms,?1) ELSE 0 END) starved_ms
    FROM worker_starvation_intervals WHERE end_ms>?1 AND start_ms<?2 GROUP BY worker`).all(since,until);
  const known=new Map(totals.map(row=>[row.worker,row]));
  const workers=[...new Set([...store.workers.workers.keys(),...known.keys()])].sort();
  return {window:{since:new Date(since).toISOString(),until:new Date(until).toISOString()},method:'bounded_matching_observations',
    max_sample_gap_ms:maxGap,demand_lifetime_ms:demandLifetime,
    by_worker:Object.fromEntries(workers.map(worker=>{
      const row=known.get(worker), observed_ms=row?.observed_ms??0;
      const starved_ms=row?.starved_ms??null;
      return [worker,{starved_ms,starved_minutes:starved_ms===null?null:starved_ms/60_000,
        observed_ms,unobserved_ms:Math.max(0,until-since-observed_ms)}];
    }))};
}
