// A local read may return bytes to its already-authorized caller. There is no
// v1 recipient, credential forwarding, or onward grant on this projection.
export const ONWARD_PROJECTION_UNQUALIFIED='onward_projection_unqualified';
export const NATIVE_HTTP_IDENTITY_MISMATCH='native_http_identity_mismatch';
// The bytes are not the ones that were sealed. Sent only to a caller that has proved the job is its own.
export const ARTIFACT_INTEGRITY_FAILURE='artifact_integrity_failure';
const outwardKeys=new Set(['onward','recipient','receiver','audience','destination','credential',
  'onward_recipient','onward_credential','recipient_id','recipient_credential','receiver_id',
  'destination_id','export_to','reexport','re_export',
  'to','forward','forward_to','share','share_with','send_to','deliver_to']);
const normalizeOutwardKey=key=>key.replace(/-/g,'_')
  .replace(/([a-z0-9])([A-Z])/g,'$1_$2').replace(/([A-Z]+)([A-Z][a-z])/g,'$1_$2')
  .toLowerCase().replace(/^_+/,'');
// Inspect nested argument/_meta objects too: {options:{recipient:...}} names
// the same onward send as a top-level recipient, and 'Recipient' must not
// normalize past the set. Only keys are inspected, never string values. A
// bare key list (the HTTP query shape) is still accepted. The server-side
// work/id binding remains the real fence; this rejects the request in form.
export function requestsOnwardProjection(input,seen=new Set()){
  if(typeof input==='string')return outwardKeys.has(normalizeOutwardKey(input));
  if(!input||typeof input!=='object'||seen.has(input))return false;
  seen.add(input);
  if(Array.isArray(input))
    return input.some(value=>value&&typeof value==='object'&&requestsOnwardProjection(value,seen));
  if(typeof input[Symbol.iterator]==='function')
    return [...input].some(value=>requestsOnwardProjection(value,seen));
  return Object.entries(input).some(([key,value])=>outwardKeys.has(normalizeOutwardKey(key))||
    (value&&typeof value==='object'&&requestsOnwardProjection(value,seen)));
}
export function artifactProjectionRefusal(code) {
  const detail=code===ONWARD_PROJECTION_UNQUALIFIED
    ?'Artifact readback cannot send to another recipient or carry an onward credential.'
    :'The native artifact read did not confirm the exact work and artifact on its local HTTP response.';
  return Object.assign(new Error(detail),{code});
}

// Legacy local reads still use their own /artifact?id=… + original owner
// capability. Work-bound native reads have a closed, distinct query shape.
export function workArtifactProjection(parameters,method) {
  if(requestsOnwardProjection(parameters.keys()))throw artifactProjectionRefusal(ONWARD_PROJECTION_UNQUALIFIED);
  if(!parameters.has('work'))return null;
  const requestId=parameters.get('work');
  if(method!=='GET'||parameters.getAll('work').length!==1||parameters.getAll('id').length!==1||
    [...parameters.keys()].some(key=>!['work','id','part'].includes(key))||parameters.getAll('part').length>1||!/^[-\w]{8,128}$/.test(requestId))
    throw artifactProjectionRefusal(NATIVE_HTTP_IDENTITY_MISMATCH);
  return {requestId,artifactId:parameters.get('id')};
}

// A wrong or missing artifact is the same typed mismatch once the original
// work was authenticated. This never authenticates or reads a second job.
export function bindWorkArtifact({projection,authenticate,find}) {
  authenticate(projection.requestId);
  const row=find(projection.artifactId);
  if(row?.request_id!==projection.requestId)throw artifactProjectionRefusal(NATIVE_HTTP_IDENTITY_MISMATCH);
  return row;
}

export function matchesArtifactProjection(reply,requestId,artifactId) {
  return reply?.requestId===requestId&&reply?.artifactId===artifactId;
}
