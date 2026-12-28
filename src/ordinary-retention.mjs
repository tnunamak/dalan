import {createJobRetention} from './job-retention.mjs';

// v3 W2.2: the retention floor for an ordinary result is 30 days after terminal settlement. The floor is declared when
// the result is stored and shown by `dalan get`. Nothing removes an ordinary result today; the tombstone guard in
// job-retention.mjs is what refuses a removal before the declared time (its expire() answers deleted:false until then).
export const ORDINARY_RETENTION_DAYS=30;
// M-197: rows stored before owner hashes (or by a path that records none) have a NULL owner_hash.
// The retention guard needs a non-empty owner string, so their floor is bound to this fixed
// placeholder instead of being skipped; it names no real owner and grants nobody access.
export const LEGACY_OWNER_PLACEHOLDER='legacy-no-owner-hash';
const DAY_MS=86_400_000;

export function ordinaryRetentionComponent(store,binding) {
  return createJobRetention({db:store.db,clock:()=>store.nowMs(),
    authorize:c=>c.job===binding.job&&c.owner===binding.owner&&c.worker===binding.worker,
    readState:job=>{
      const row=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(job);
      return row?{status:row.status,compute_stopped:false}:null;
    },
    fence:()=>true,
    purge:()=>{throw Object.assign(new Error('physical_purge_forbidden'),{code:'physical_purge_forbidden'});}});
}

export function ordinaryRetentionBinding(store,id) {
  const row=store.db.prepare('SELECT owner_hash,target_worker FROM assignments WHERE request_id=?').get(id);
  return row?{job:id,owner:row.owner_hash||LEGACY_OWNER_PLACEHOLDER,worker:row.target_worker??'dot'}:null;
}

// Call in the transaction that stores the result. Protocol jobs declare their own retention at submit.
export function declareOrdinaryRetentionInTransaction(store,id,terminalAtMs) {
  if(!store.db.isTransaction)throw Object.assign(new Error('transaction_required'),{code:'transaction_required'});
  if(store.isProtocolJob(id)||store.db.prepare('SELECT 1 FROM job_retention_policy WHERE job=?').get(id))return null;
  const binding=ordinaryRetentionBinding(store,id);
  if(!binding)return null;
  return ordinaryRetentionComponent(store,binding).define({...binding,retainUntil:terminalAtMs+ORDINARY_RETENTION_DAYS*DAY_MS});
}

// What `dalan get` shows: the declared floor, or null for a result stored before retention was declared.
export function readOrdinaryRetention(store,id) {
  if(store.isProtocolJob(id))return null;
  const row=store.db.prepare('SELECT retain_until FROM job_retention_policy WHERE job=?').get(id);
  return row?{kind:'floor',days:ORDINARY_RETENTION_DAYS,retain_until:new Date(row.retain_until).toISOString()}:null;
}

// At service start: declare the floor for finished ordinary results stored before it was declared. The floor counts from
// the stored report; a result already older than the floor is declared from now, so the stated date is never in the past.
// Idempotent: a job with a policy row, and every protocol job, is left as it is. Returns how many rows were added.
export function backfillOrdinaryRetention(store) {
  return store.transaction(()=>{
    const rows=store.db.prepare(`SELECT a.request_id id, max(r.created_at) stored_at FROM assignments a INDEXED BY assignments_status_consumer
      JOIN reports r INDEXED BY reports_when ON r.request_id=a.request_id
      WHERE a.status='finished'
        AND NOT EXISTS (SELECT 1 FROM job_retention_policy p WHERE p.job=a.request_id)
        AND NOT EXISTS (SELECT 1 FROM protocol_jobs j WHERE j.request_id=a.request_id)
        AND NOT EXISTS (SELECT 1 FROM job_retention_tombstones t WHERE t.job=a.request_id)
      GROUP BY a.request_id`).all();
    const now=store.nowMs();
    let added=0;
    for(const row of rows){
      const storedAt=Date.parse(row.stored_at);
      const terminalAt=Number.isFinite(storedAt)&&storedAt+ORDINARY_RETENTION_DAYS*DAY_MS>now?storedAt:now;
      if(declareOrdinaryRetentionInTransaction(store,row.id,terminalAt))added++;
    }
    return added;
  });
}

// What a requester is told before the result exists.
export const ordinaryRetentionStatement=`The result is kept at least ${ORDINARY_RETENTION_DAYS} days after the job finishes.`;
