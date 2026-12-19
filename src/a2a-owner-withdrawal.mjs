// Called only after owner authentication. This driver never opens a task or
// schedules a poll. It serializes owner withdrawals for a job so a concurrent
// retry cannot revoke the exact claim before the first adapter receipt lands.
export function createOwnerWithdrawal({store,getWorker,log=()=>{}}) {
  const running=new Map();
  return function withdraw(requestId,reason,command,ownerCapability,authorize=()=>store.owner(requestId,ownerCapability)) {
    const run=async()=>{
      authorize();
      const worker=getWorker();
      const row=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(requestId);
      if(worker&&row?.status==='claimed'&&!store.isProtocolJob(requestId)){
        // The local withdrawal must already be eligible. Keyed protocol and
        // queued-only withdrawals continue down their existing separate paths.
        store.assertNoUncertainDelivery(requestId);
        try { await worker.cancelBeforeWithdrawal({requestId,ownerCapability}); }
        catch(error) {
          // A remote error never keeps the owner from revoking local authority
          // and is not proof that the adapter stopped or failed to stop.
          log({kind:'a2a_owner_cancel_unconfirmed',request_id:requestId,
            reason:typeof error?.code==='string'&&/^a2a_[a-z_]+$/.test(error.code)?error.code:'adapter_cancel_unresolved'});
        }
      }
      authorize(); // The owner must still be authorized after the adapter await.
      return ownerA2aCancellationView(store.cancel(requestId,reason,command,ownerCapability),worker,requestId);
    };
    const previous=running.get(requestId);
    const current=previous?previous.then(run,run):run();
    running.set(requestId,current);
    return current.finally(()=>{if(running.get(requestId)===current)running.delete(requestId);});
  };
}

export function ownerA2aCancellationView(result,worker,requestId) {
  const exact=worker?.readCancellation(requestId);
  if(!exact)return result;
  const out={...result,a2a_cancel_state:exact.state,compute_stop:exact.compute_stop,
    compute_stopped:exact.compute_stop.state==='stopped_verified'&&exact.compute_stopped===true,
    ...(exact.cancel_request_acknowledged===true?{cancel_request_acknowledged:true}:{})};
  if(typeof result.stop_report==='string')
    out.stop_report='Withdrawn locally. The bound A2A task reported '+exact.state+'; worker compute stop is not verified.';
  return out;
}
