// v3 Amendment 12: a worker may be told it can push a branch and open a draft pull request under its own access,
// only when the owner's per-worker setting is on and the job asked for it (see the rest of the rule in the guidance gate).
// This part of the module checks the ask itself at submit. It never publishes anything.

const refuse=(code,message)=>Object.assign(new Error(`${code}: ${message}`),{code});
export const WORKER_SELF_PUSH_CODES=Object.freeze(['worker_push_invalid','worker_push_not_requester','worker_push_not_owner','worker_push_changed','worker_push_misplaced','worker_push_route_unsupported','worker_published_reserved_ref','worker_published_invalid']);

// The wire value: absent, or a boolean. Anything else is refused before the job is stored.
export function parseWorkerPushAsk(value) {
  if(value===undefined) return undefined;
  if(typeof value!=='boolean') throw refuse('worker_push_invalid','worker_push must be true or false');
  return value;
}

// Who is asking: the holder of the operator key sets it on an owner job; any other submitter is the requester of its own job.
export const workerPushAsker=operatorPresented=>operatorPresented?'owner':'requester';

// Submit-time refusal, before any guidance exists. stored is the ask already recorded for this request (null for a new one).
// Only the job's own asker may name the field: a different asker, or a changed value, on an existing job is refused.
export function checkWorkerPushAsk({wanted,asker,stored,assignment,routed=false,existing=false}) {
  if(assignment&&typeof assignment==='object'&&Object.hasOwn(assignment,'worker_push'))
    throw refuse('worker_push_misplaced','worker_push is a field of the submit request, not of the assignment text');
  if(wanted===undefined) return null;
  if(routed) throw refuse('worker_push_route_unsupported','a routed policy job has no requester of its own, so it cannot ask for worker push');
  if(stored&&stored.asked_by!==asker)
    throw refuse(stored.asked_by==='owner'?'worker_push_not_owner':'worker_push_not_requester',
      stored.asked_by==='owner'?'only the owner can set worker_push on an owner job':'only the requester can set worker_push on its own job');
  // A retry of an existing job cannot add, drop or flip the ask.
  if(existing&&(wanted===true)!==Boolean(stored)) throw refuse('worker_push_changed','worker_push cannot be changed after the job was submitted');
  return wanted===true?{asked_by:asker}:null;
}
