const prefix='/owner/v1/';
export const ownerOperations=Object.freeze({
  '/owner/v1/status':{method:'GET',legacy:'/status'},
  '/owner/v1/job':{method:'GET',legacy:'/get'},
  '/owner/v1/job/wait':{method:'GET',legacy:'/wait'},
  '/owner/v1/job/submit':{method:'POST',legacy:'/submit'},
  '/owner/v1/job/preview':{method:'POST',legacy:'/submit-preview'},
  '/owner/v1/job/submit-w2':{method:'POST',legacy:'/submit',w2Consent:true},
  '/owner/v1/job/preview-w2':{method:'POST',legacy:'/submit-preview',w2Consent:true},
  '/owner/v1/job/withdraw':{method:'POST',legacy:'/cancel-if-queued'},
});
const versioned=new WeakSet();
export function ownerOperation(path,method){
  if(!path.startsWith(prefix))return null;
  const row=ownerOperations[path];
  if(!row)return {status:404};
  return method===row.method?{...row,path}:{status:405,allow:row.method};
}
export const bindOwnerProblemResponse=res=>versioned.add(res);
export const isOwnerProblemResponse=(res,status)=>versioned.has(res)&&status>=400;
const descriptions={
  'owner-not-found':{status:404,title:'Owner resource not found',detail:'The named resource is unavailable under the supplied owner capability.'},
  'unsupported-method':{status:405,title:'HTTP method not allowed',detail:'Use the documented method for this versioned owner operation.'},
  'owner-store-unavailable':{status:503,title:'Owner store unavailable',detail:'The operation did not return a receipt. Reconcile the original request before retrying.'},
  'bridge-quiescing':{status:503,title:'Bridge paused for restart',detail:'Retry after the bridge reopens.'},
  'invalid-owner-request':{status:400,title:'Owner request rejected',detail:'Check the documented inputs. If the operation was previously attempted, recover its original receipt before retrying.'},
  'admission-deferred':{status:409,title:'Admission deferred',detail:'This attempt did not queue work. Follow any retry interval and check readiness before trying again.'},
};
export function ownerProblem(status,raw={}){
  const hidden=['owner_access_unavailable','unknown_request','owner_unattributable'].includes(raw.code)||typeof raw.error==='string'&&/^(?:invalid owner capability|assignment not found|artifact not found|message not found|not found)$/i.test(raw.error);
  const key=raw.code==='bridge_quiescing'?'bridge-quiescing':hidden||status===404?'owner-not-found':status===405?'unsupported-method':
    status>=500?'owner-store-unavailable':status===409&&raw.verdict==='defer'&&raw.request_certainty==='declined'?'admission-deferred':'invalid-owner-request';
  // Fixed strings only: do not expose submitted text, keys, URL/query, or
  // enough refusal detail to distinguish wrong-owner from unknown. The sole
  // extension is the existing, bounded estimate for a definite no-store defer.
  const retry=key==='admission-deferred'?raw.retry_after_seconds:null;
  return {type:'urn:dalan:owner-problem:'+key,...descriptions[key],
    ...(Number.isSafeInteger(retry)&&retry>=60&&retry<=3600?{retry_after_seconds:retry}:{})};
}
export function tryWriteOwnerProblem(res,status,value){
  if(!isOwnerProblemResponse(res,status))return false;
  const problem=ownerProblem(status,value),text=JSON.stringify(problem);
  res.writeHead(problem.status,{'content-type':'application/problem+json','cache-control':'no-store','content-length':Buffer.byteLength(text)});
  res.end(text);
  return true;
}

// Per-item projection for the private /owner-states route. Preserve the
// uniform refusal for unavailable/deleted owner records; internal failures
// must not tell a polling steward to stop looking for this job permanently.
export const OWNER_DENIAL_CLASSIFICATION = 'owner_denial_v1';
export function readOwnedState(store, requestId, capability, readRow) {
  try {
    store.owner(requestId, capability);
  } catch (error) {
    const unavailable = error?.owner_access_unavailable === true || error?.code === 'TOMBSTONE' || error?.code === 'deleted';
    return unavailable
      ? { request_id: requestId, error: 'not_owned', classification: OWNER_DENIAL_CLASSIFICATION }
      : { request_id: requestId, error: 'temporarily_unavailable' };
  }
  try { return readRow(requestId); }
  catch { return { request_id: requestId, error: 'temporarily_unavailable' }; }
}
