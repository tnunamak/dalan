// The private requester Get/wait surfaces already have open-status replies.
// A report in the Store is not a requester result while its check is open.
export function pendingRequesterGet(store,row,{operatorPeek=false,offerFingerprint=null}) {
  const id=row.request_id;
  if(operatorPeek||store.requesterResultStatus(id,row.status)!=='checking') return null;
  const membership=store.db.prepare('SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?').get(id);
  // Feed only the identity ACP needs to keep polling. W2 recovery is read separately once settled.
  return {request_id:id,target_worker:row.target_worker,status:'checking',report:null,
    ...(membership?{subagent_id:membership.subagent_id}:{}),
    ...(offerFingerprint!==null?{offer_identity_verified:true}:{})};
}

export function requesterWaitDisposition(store,row,note) {
  const visible=store.requesterResultStatus(row.request_id,row.status);
  const checking=visible==='checking';
  const status=checking?'timeout':['finished','cancelled'].includes(visible)?visible:
    /^\s*QUESTION:/im.test(note??'')?'question':'blocker';
  return {status,checking,report:status==='finished'?row.report:null};
}

// ACP's requester row is authoritative; also refuse raw finished evidence
// explicitly labeled pending before any artifact read or materialization.
export const isRequesterResultChecking=row=>row?.status==='checking'||
  (row?.status==='finished'&&row.report?.delegated_result?.verification?.reason==='verification_pending');
