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

const terminalA2aStates=new Set(['completed','failed','rejected','canceled']);
const pendingA2aStates=new Set(['accepted','working','input_required','auth_required']);
const unresolvedCodes=new Set(['adapter_cancel_timeout','adapter_cancel_unresolved']);

export function ownerA2aCancellationView(result,worker,requestId) {
  const exact=worker?.readCancellation(requestId);
  if(!exact)return result;
  const terminal=terminalA2aStates.has(exact.state), pending=pendingA2aStates.has(exact.state);
  const state=terminal||pending||exact.state==='acceptance_unresolved'?exact.state:'cancel_unresolved';
  // Keep the Store's compute_stopped / compute_stop / sandbox_stop intact:
  // they are bridge-side facts, never an assertion about A2A worker compute.
  const remote=exact.compute_stop;
  const attemptedAt=typeof remote?.attempted_at==='string'&&
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(remote.attempted_at)
    ?remote.attempted_at:null;
  const a2a_compute_stop={state:terminal?'already_terminal':pending?'stop_requested':'stop_unknown',
    adapter:'a2a',attempted_at:attemptedAt,evidence:terminal?'a2a_task_terminal:'+state:null,
    reason_code:terminal?'adapter_task_terminal':pending?null:
      unresolvedCodes.has(remote?.reason_code)?remote.reason_code:'adapter_cancel_unresolved'};
  const out={...result,a2a_cancel_state:state,a2a_compute_stop,a2a_compute_stopped:null,
    ...(exact.cancel_request_acknowledged===true?{cancel_request_acknowledged:true}:{})};
  if(typeof result.stop_report==='string')
    out.stop_report=result.stop_report+' The bound A2A task reported '+state+'; remote worker compute stop is not verified.';
  return out;
}
