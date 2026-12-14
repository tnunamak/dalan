import {createJobRetention} from './job-retention.mjs';

// v3 W2.2: the retention floor for an ordinary result is 30 days after terminal settlement. The floor is declared when
// the result is stored and shown by `dalan get`. Nothing removes an ordinary result today; the tombstone guard in
// job-retention.mjs is what refuses a removal before the declared time (its expire() answers deleted:false until then).
export const ORDINARY_RETENTION_DAYS=30;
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
  return row?.owner_hash?{job:id,owner:row.owner_hash,worker:row.target_worker??'dot'}:null;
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
