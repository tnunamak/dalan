import { ownerAccessError } from './requester-advice.mjs';

// This projection has no effect on fetch, consumption, settlement or report
// retention. Do not wrap Store.get: it powers reads that can take in a result.
export function inspectOwnerOffer(store,{requestId,subagentId,token}) {
  if(typeof subagentId!=='string'||!/^sg_[A-Za-z0-9_-]{22,80}$/.test(subagentId))
    throw ownerAccessError('assignment not found');
  store.owner(requestId,token);
  const row=store.db.prepare(`SELECT a.status FROM assignments a JOIN continuing_subagent_jobs j USING(request_id)
    WHERE a.request_id=? AND j.subagent_id=?`).get(requestId,subagentId);
  if(!row)throw ownerAccessError('assignment not found');
  return {request_id:requestId,subagent_id:subagentId,status:row.status,inspection:'status_only'};
}
