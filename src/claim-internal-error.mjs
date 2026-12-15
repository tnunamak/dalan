import {createHash,randomUUID} from 'node:crypto';
import {safeDiagnostic} from './diagnostic.mjs';

// Diagnostic for a claim tools/call that ends as JSON-RPC -32603. Snapshots are
// read-only and catch-and-drop: they must never fail or slow the claim itself.
export function claimRequestIds(args){
  return typeof args?.request_id==='string'&&args.request_id?[args.request_id]:[];
}
export function snapshotClaimQueue({store,principal,args,room}={}){
  try{
    const assignments=claimRequestIds(args).map(request_id=>{
      try{
        if(!store?.hasAssignment(request_id)||!store.mayAct(principal.worker,request_id))
          return {request_id,status:'unknown',claim:null};
        // Primary-key reads only: this runs before every claim, so never the full store.get projection.
        const row=store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(request_id);
        const claim=store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(request_id);
        return {request_id,status:row?.status??'unknown',
          claim:claim?{state:claim.state,claim_id:claim.claim_id,epoch:claim.epoch,lease_expires_at:(typeof store.leaseExpiresAt==='function'?store.leaseExpiresAt(claim):claim.lease_deadline_at)??null,worker:claim.worker}:null};
      }catch{return {request_id,status:'unknown',claim:null};}
    });
    let free_lanes=null,queued_count=null;
    try{const r=room?.();if(r){free_lanes=r.free_lanes??null;queued_count=r.ready?.length??r.ready_queued??null;}}catch{/* drop */}
    return {assignments,free_lanes,queued_count};
  }catch{return {assignments:[],free_lanes:null,queued_count:null};}
}
export function recordClaimInternalError({log,principal,args,before,after,error,transport}={}){
  const trace_id=randomUUID();
  try{
    const stack=typeof error?.stack==='string'?error.stack.split('\n').slice(0,6).join('\n'):'';
    log?.({kind:'claim_internal_error',trace_id,at:new Date().toISOString(),transport:transport??null,
      worker:principal?.worker??null,
      subject_hash:principal?.subject?createHash('sha256').update(String(principal.subject)).digest('hex').slice(0,32):null,
      tool:'claim',request_ids:claimRequestIds(args),before:before??null,after:after??null,
      error:{name:safeDiagnostic(error?.name??'Error',120),
        message:safeDiagnostic(error?.message??error,500),
        stack:safeDiagnostic(stack,2000)}});
  }catch{/* diagnostic must never mask the original error */}
  return trace_id;
}
export function claimInternalErrorFrame(id,trace_id,message='MCP dispatch did not complete'){
  return {jsonrpc:'2.0',id,error:{code:-32603,message:`${message} (trace_id ${trace_id})`,data:{trace_id}}};
}
