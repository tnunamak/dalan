import {createJobRetention} from './job-retention.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const transaction=store=>{if(!store.db.isTransaction)fail('transaction_required');};
// Internal helpers: callers authenticate their native owner/worker boundary first.
function binding(store,id,requirePolicy=true) {
  if(!store.isProtocolJob(id))return null;
  const row=store.db.prepare('SELECT owner_hash,target_worker,status FROM assignments WHERE request_id=?').get(id);
  const deadline=store.getProtocol(id)?.retain_until_ms;
  if(!row?.owner_hash||!row.target_worker||!Number.isSafeInteger(deadline)||deadline<0)
    fail('invalid_retention_binding');
  const policy=store.db.prepare('SELECT * FROM job_retention_policy WHERE job=?').get(id);
  if(requirePolicy&&!policy)fail('retention_not_found');
  if(policy&&(policy.owner!==row.owner_hash||policy.worker!==row.target_worker||policy.retain_until!==deadline))
    fail('retention_conflict');
  return {job:id,owner:row.owner_hash,worker:row.target_worker,retainUntil:deadline};
}
function component(store,b) {
  return createJobRetention({db:store.db,clock:()=>store.nowMs(),
    authorize:c=>c.job===b.job&&c.owner===b.owner&&c.worker===b.worker,
    readState:job=>{
      const row=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(job);
      return row?{status:row.status,compute_stopped:false}:null;
    },
    fence:()=>{
      const row=store.db.prepare('SELECT * FROM job_retention_tombstones WHERE job=?').get(b.job);
      return !!row&&row.owner===b.owner&&row.worker===b.worker&&
        row.retain_until===b.retainUntil&&row.purge_pending===1;
    },
    purge:()=>fail('physical_purge_forbidden')});
}
export function defineProtocolRetentionInTransaction(store,id) {
  transaction(store);
  const b=binding(store,id,false);
  return b?component(store,b).define(b):null;
}
export function expireProtocolRetentionInTransaction(store,id) {
  transaction(store);
  const b=binding(store,id);
  return b?component(store,b).expire(b):{deleted:false};
}
export function assertProtocolAvailable(store,id) {
  const b=binding(store,id);
  if(!b)return true;
  if(store.nowMs()>=b.retainUntil) {
    // With an outer transaction, its later throw rolls the tombstone back.
    // The immutable policy nevertheless fences access on every invocation.
    if(store.db.isTransaction)expireProtocolRetentionInTransaction(store,id);
    else store.transaction(()=>expireProtocolRetentionInTransaction(store,id));
  }
  // Outside a caller transaction expiry is committed before this throws.
  return component(store,b).assertAvailable(b);
}
// Bridge maintenance (v3:495, M-170): tombstone every protocol job whose retention passed, even one nothing reads again.
// The same transition assertProtocolAvailable makes lazily; one job that cannot expire is reported and skipped.
// R-023: a due job the sweep cannot tombstone (expire answers deleted:false, or its binding throws) gets one durable
// disposition: it is reported once, as skipped or failed, and never selected again. Each pass handles at most `limit` jobs.
const SWEEP_SKIPS='protocol_retention_sweep_skips';
export function expireDueProtocolRetention(store,{limit=100}={}) {
  if(!Number.isSafeInteger(limit)||limit<1)fail('invalid_limit');
  store.db.exec(`CREATE TABLE IF NOT EXISTS ${SWEEP_SKIPS}(job TEXT PRIMARY KEY,reason TEXT NOT NULL,at INTEGER NOT NULL)`);
  const due=store.db.prepare(`SELECT p.request_id job FROM protocol_jobs p JOIN job_retention_policy r ON r.job=p.request_id
    WHERE r.retain_until<=? AND NOT EXISTS (SELECT 1 FROM job_retention_tombstones t WHERE t.job=p.request_id)
    AND NOT EXISTS (SELECT 1 FROM ${SWEEP_SKIPS} s WHERE s.job=p.request_id)
    ORDER BY r.retain_until,p.request_id LIMIT ?`).all(store.nowMs(),limit);
  const skip=(job,reason)=>store.db.prepare(`INSERT OR IGNORE INTO ${SWEEP_SKIPS} VALUES(?,?,?)`).run(job,reason,store.nowMs());
  const expired=[],failed=[],skipped=[];
  for(const {job} of due) {
    try {
      const deleted=store.transaction(()=>{
        const result=expireProtocolRetentionInTransaction(store,job);
        if(!result.deleted)skip(job,'not_expirable');
        return result.deleted;
      });
      (deleted?expired:skipped).push(job);
    } catch(error) {
      const reason=error?.code??String(error?.message).slice(0,200);
      failed.push({job,reason});
      try { store.transaction(()=>skip(job,reason)); } catch {}
    }
  }
  return {expired,failed,skipped};
}
