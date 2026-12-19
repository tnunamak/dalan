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
export function assertProtocolAvailable(store,id,{readOnly=false}={}) {
  const b=binding(store,id);
  if(!b)return true;
  if(!readOnly&&store.nowMs()>=b.retainUntil) {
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
// R-023: a due job the sweep cannot tombstone gets one durable disposition, reported once per attempt.
// expire answering deleted:false is deterministic, so that skip is terminal. A thrown error may be
// transient (a migration in flight, a temporary retention_conflict/DB failure), so it is retried after
// a delay, up to a bounded number of attempts, before the skip becomes terminal. Each pass handles at
// most `limit` jobs that make durable progress. If recording a failure itself fails, that is surfaced
// on the failed entry as skip_record_failed (never swallowed) and the pass steps over the job, fetching
// later due jobs in its place, so an unrecordable head of queue cannot starve the rest of the pass.
// Stepping over is bounded at `limit` unrecorded failures per pass, so a pass attempts at most
// 2*`limit` jobs even when the skip table is unwritable.
const SWEEP_SKIPS='protocol_retention_sweep_skips';
const SWEEP_MAX_ATTEMPTS=5;
const SWEEP_RETRY_DELAY_MS=60*60*1000;
export function expireDueProtocolRetention(store,{limit=100}={}) {
  if(!Number.isSafeInteger(limit)||limit<1)fail('invalid_limit');
  store.db.exec(`CREATE TABLE IF NOT EXISTS ${SWEEP_SKIPS}(job TEXT PRIMARY KEY,reason TEXT NOT NULL,at INTEGER NOT NULL,attempts INTEGER NOT NULL DEFAULT 0)`);
  // Pre-retry tables have no attempts column. Their failed rows default to 0 attempts and are long past
  // the retry delay, so they become eligible again; legacy not_expirable rows stay terminal below.
  if(!store.db.prepare(`PRAGMA table_info(${SWEEP_SKIPS})`).all().some(c=>c.name==='attempts'))
    store.db.exec(`ALTER TABLE ${SWEEP_SKIPS} ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`);
  const now=store.nowMs();
  const due=(attempted,batch)=>store.db.prepare(`SELECT p.request_id job FROM protocol_jobs p JOIN job_retention_policy r ON r.job=p.request_id
    WHERE r.retain_until<=? AND NOT EXISTS (SELECT 1 FROM job_retention_tombstones t WHERE t.job=p.request_id)
    AND NOT EXISTS (SELECT 1 FROM ${SWEEP_SKIPS} s WHERE s.job=p.request_id
      AND ((s.reason='not_expirable' AND s.attempts=0) OR s.attempts>=? OR s.at>?))
    AND p.request_id NOT IN (${[...attempted].map(()=>'?').join(',')||"''"})
    ORDER BY r.retain_until,p.request_id LIMIT ?`)
    .all(now,SWEEP_MAX_ATTEMPTS,now-SWEEP_RETRY_DELAY_MS,...attempted,batch);
  const skip=(job,reason)=>store.db.prepare(`INSERT INTO ${SWEEP_SKIPS}(job,reason,at,attempts) VALUES(?,?,?,?)
    ON CONFLICT(job) DO UPDATE SET reason=excluded.reason,at=excluded.at,attempts=excluded.attempts`)
    .run(job,reason,store.nowMs(),SWEEP_MAX_ATTEMPTS);
  const recordFailure=(job,reason)=>store.db.prepare(`INSERT INTO ${SWEEP_SKIPS}(job,reason,at,attempts) VALUES(?,?,?,1)
    ON CONFLICT(job) DO UPDATE SET reason=excluded.reason,at=excluded.at,attempts=${SWEEP_SKIPS}.attempts+1`)
    .run(job,reason,store.nowMs());
  const expired=[],failed=[],skipped=[],attempted=new Set();
  let unrecorded=0;
  // Jobs that expired, were skipped, or had their failure recorded count toward
  // `limit`; unrecorded failures are stepped over (see above) up to `limit` of them.
  while(expired.length+skipped.length+failed.length-unrecorded<limit&&attempted.size<2*limit) {
    const batch=due(attempted,Math.min(limit-(expired.length+skipped.length+failed.length-unrecorded),
      2*limit-attempted.size));
    if(!batch.length)break;
    for(const {job} of batch) {
      attempted.add(job);
      try {
        const deleted=store.transaction(()=>{
          const result=expireProtocolRetentionInTransaction(store,job);
          if(!result.deleted)skip(job,'not_expirable');
          else store.db.prepare(`DELETE FROM ${SWEEP_SKIPS} WHERE job=?`).run(job);
          return result.deleted;
        });
        (deleted?expired:skipped).push(job);
      } catch(error) {
        const reason=error?.code??String(error?.message).slice(0,200);
        const entry={job,reason};
        try { store.transaction(()=>recordFailure(job,reason)); }
        catch(skipError) {
          entry.skip_record_failed=String(skipError?.message??skipError?.code).slice(0,200);
          unrecorded++;
        }
        failed.push(entry);
      }
    }
  }
  return {expired,failed,skipped};
}
