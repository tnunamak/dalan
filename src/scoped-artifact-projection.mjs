// A local read may return bytes to its already-authorized caller. There is no
// v1 recipient, credential forwarding, or onward grant on this projection.
export const ONWARD_PROJECTION_UNQUALIFIED='onward_projection_unqualified';
export const NATIVE_HTTP_IDENTITY_MISMATCH='native_http_identity_mismatch';
const outwardKeys=new Set(['onward','recipient','receiver','audience','destination','credential',
  'onward_recipient','onward_credential','recipient_id','recipient_credential','receiver_id',
  'destination_id','export_to','reexport','re_export']);
export const requestsOnwardProjection=keys=>[...keys].some(key=>outwardKeys.has(key.replace(/[A-Z]/g,c=>'_'+c.toLowerCase())));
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
    [...parameters.keys()].some(key=>key!=='work'&&key!=='id')||!/^[-\w]{8,128}$/.test(requestId))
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
