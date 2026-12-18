// The private requester Get/wait surfaces already have open-status replies.
// A report in the Store is not a requester result while its check is open.
export function pendingRequesterGet(store,row,{operatorPeek=false,owner,offerFingerprint=null}) {
  const id=row.request_id;
  if(operatorPeek||store.requesterResultStatus(id,row.status)!=='checking') return null;
  const membership=store.db.prepare('SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?').get(id);
  const recovery=store.readW2Inbox(id,owner);
  return {request_id:id,status:'checking',report:null,
    ...(membership?{subagent_id:membership.subagent_id}:{}),...(recovery?{w2_return:recovery}:{}),
    ...(offerFingerprint!==null?{offer_identity_verified:true}:{})};
}

export function requesterWaitDisposition(store,row,note) {
  const visible=store.requesterResultStatus(row.request_id,row.status);
  const checking=visible==='checking';
  const status=['finished','cancelled'].includes(visible)?visible:/^\s*QUESTION:/im.test(note??'')?'question':
    checking&&!note?'timeout':'blocker';
  return {status,checking,report:status==='finished'?row.report:null};
}
