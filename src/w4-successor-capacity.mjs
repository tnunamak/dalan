import { createHash, randomUUID } from 'node:crypto';

export const SUCCESSOR_CAPACITY_FULL='successor_settlement_capacity_full';
const hash=value=>createHash('sha256').update(value).digest('hex');
const retry='Wait until the bridge has settlement room, then retry with current owner authority for the linked job.';
const message=SUCCESSOR_CAPACITY_FULL+': The linked job did not get its own settlement reservation. The prior job and receipt are unchanged. '+retry;

export function migrateSuccessorCapacity(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS successor_capacity_refusals (
    binding TEXT PRIMARY KEY, prior_id TEXT NOT NULL REFERENCES assignments(request_id) ON DELETE CASCADE,
    receipt TEXT NOT NULL
  );
  CREATE TRIGGER IF NOT EXISTS successor_capacity_refusal_immutable BEFORE UPDATE ON successor_capacity_refusals
    BEGIN SELECT RAISE(ABORT,'successor refusal receipt is immutable'); END;`);
}

// Call only after the normal linked admission has authenticated BOTH the prior owner and the proposed operation
// and reached the real settlement charge. Its failed admission rolls back before the separate evidence write.
export function recordSuccessorCapacityRefusal(store,error,{id,priorId,priorToken,link,ownerHash,intent}) {
  const refusal=Object.assign(new Error(message),{code:SUCCESSOR_CAPACITY_FULL});
  store.afterRollback(()=>{
    store.transaction(()=>{
      // Recheck authority in the evidence transaction. Never publish a receipt if a concurrent grant won or
      // the prior capability stopped working while the refused insert was rolling back.
      store.owner(priorId,priorToken);
      if(store.hasAssignment(id))return;
      const binding=hash(JSON.stringify([id,priorId,hash(priorToken),link,ownerHash,intent]));
      const existing=store.db.prepare('SELECT receipt FROM successor_capacity_refusals WHERE binding=?').get(binding);
      if(existing) {
        refusal.successor_refusal=JSON.parse(existing.receipt);
        return;
      }
      const report=store.verificationSettling(priorId)?null:
        store.db.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(priorId);
      const command=store.db.prepare('SELECT receipt FROM owner_submit_commands WHERE request_id=?').get(priorId);
      const old=command?JSON.parse(command.receipt):null;
      // Expose the original recoverable IDs, not carrier credentials, report body, or private admission metadata.
      const original={request_id:priorId,result_receipt_id:report?.receipt_id??null,
        admission_receipt:old?{request_id:old.request_id,status:old.status}:null};
      const receipt={receipt_id:'srf_'+randomUUID(),code:SUCCESSOR_CAPACITY_FULL,request_id:id,link,allocated:false,
        original,at:store.stamp(),retry,
        ...(error.scope?{scope:error.scope}:{}),...(error.subreason?{subreason:error.subreason}:{})};
      store.db.prepare('INSERT INTO successor_capacity_refusals(binding,prior_id,receipt) VALUES(?,?,?)')
        .run(binding,priorId,JSON.stringify(receipt));
      // Do not attach evidence until COMMIT, even when the transaction ran its callback.
      store.afterCommit(()=>{refusal.successor_refusal=receipt;});
    });
  });
  return refusal;
}

// Only a definite submit refusal carries this closed shape back to a requester. Never relay arbitrary error properties.
export function safeSuccessorCapacityRefusal(value) {
  const requestId=id=>typeof id==='string'&&/^[-\w]{8,128}$/.test(id);
  if(!value||value.code!==SUCCESSOR_CAPACITY_FULL||!/^srf_[a-f0-9-]{36}$/.test(value.receipt_id??'')||
    !requestId(value.request_id)||!requestId(value.original?.request_id)||
    !['revision','withdrawing_revision','followup'].includes(value.link)||value.allocated!==false||
    typeof value.at!=='string'||!Number.isFinite(Date.parse(value.at)))return null;
  const original=value.original, admission=original.admission_receipt;
  return {receipt_id:value.receipt_id,code:SUCCESSOR_CAPACITY_FULL,request_id:value.request_id,link:value.link,allocated:false,
    original:{request_id:original.request_id,result_receipt_id:typeof original.result_receipt_id==='string'?original.result_receipt_id.slice(0,128):null,
      admission_receipt:admission?.request_id===original.request_id&&['queued','cancelled'].includes(admission.status)?
        {request_id:admission.request_id,status:admission.status}:null},at:value.at,retry,
    ...(value.scope==='relationship'?{scope:value.scope}:{}),...(value.subreason==='repair_held_capacity'?{subreason:value.subreason}:{})};
}
