import {createHash} from 'node:crypto';
import {canonicalJson} from '../packages/job-core/protocol/canonical.mjs';
import {createArtifactDownloadGuard} from './protocol-artifact-commands.mjs';

const bindingFields=['relationship_side','principal','route','adapter_binding','address'];
const invalid=code=>{throw Object.assign(new Error(code),{code});};
const sha=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const chunkSize=18*1024;
function exact(value) {
  if(!value||!bindingFields.every(key=>typeof value[key]==='string'&&value[key]&&value[key].length<=512&&
    !/[\x00-\x1f\x7f]/.test(value[key])))invalid('attachment_recipient_unavailable');
  return Object.fromEntries(bindingFields.map(k=>[k,value[k]]));
}
// No route constructor can self-attest. Both callbacks look up independent trusted facts;
// do not use request bodies or a requester result-delivery address for either lookup.
// The private owner artifact adapter must not expose its staged bytes on a public artifact URL.
export function createLocalAttachmentArtifactGateway({
  transaction,snapshots,registeredDestination,authenticatedDestination,
  downloadGuard=createArtifactDownloadGuard(),
}) {
  function configured() {
    if([transaction,registeredDestination,authenticatedDestination,downloadGuard,
      snapshots?.seal,snapshots?.read,snapshots?.authorizeRead,snapshots?.verify].some(f=>typeof f!=='function'))
      invalid('attachment_recipient_unavailable');
  }
  function route(work) {
    if(typeof work!=='string'||!work)invalid('attachment_recipient_unavailable');
    return exact(registeredDestination(work));
  }
  function match(actual,expected) {
    if(canonicalJson(exact(actual))!==canonicalJson(expected))invalid('attachment_audience_mismatch');
  }
  function seal(options) {
    configured();
    return transaction(()=>{
      const registered=route(options.work);
      match(options.approval?.recipient,registered); // no checkout read or upload for unsupported routes
      const receipt=snapshots.seal(options);
      match(route(options.work),registered);
      return receipt;
    });
  }
  function read({work,actor,claim_id,epoch,binding_sha256,offset=0,patch_sha256}) {
    configured();
    if(!digest(binding_sha256)||!Number.isSafeInteger(offset)||offset<0||offset%chunkSize!==0||
        (offset!==0&&!digest(patch_sha256))||(patch_sha256!==undefined&&!digest(patch_sha256)))
      invalid('attachment_invalid_artifact_read');
    return transaction(()=>{
      const expected=route(work);
      const context={work,actor,claim_id,epoch};
      const recheck=()=>{
        match(route(work),expected);
        match(authenticatedDestination(context),expected);
        const current=snapshots.authorizeRead(context);
        if(current.binding_sha256!==binding_sha256)invalid('attachment_artifact_mismatch');
      };
      recheck();
      const selected=snapshots.read(context);
      if(selected.binding_sha256!==binding_sha256||
         (patch_sha256!==undefined&&patch_sha256!==selected.manifest.patch_sha256))
        invalid('attachment_artifact_mismatch');
      const bytes=selected.bytes, patchHash=selected.manifest.patch_sha256;
      downloadGuard({bytes,sha256:patchHash,id:binding_sha256,requestId:work});
      if(offset>bytes.length||(offset===bytes.length&&offset>0))invalid('attachment_invalid_artifact_read');
      const end=Math.min(offset+chunkSize,bytes.length);
      // Omitted names are owner-only; publish just the count with a separately
      // identified worker manifest. The receipt still binds the exact owner manifest.
      const {omissions,...visible}=selected.manifest;
      const manifest={...visible,omitted_count:omissions.length};
      const metadata=Buffer.from(canonicalJson(manifest));
      const manifestHash=sha(metadata);
      downloadGuard({bytes:metadata,sha256:manifestHash,id:binding_sha256,requestId:work});
      recheck(); // after storage/scanner work, before releasing even metadata
      return {binding_sha256,manifest,manifest_sha256:manifestHash,
        owner_manifest_sha256:sha(Buffer.from(canonicalJson(selected.manifest))),sha256:patchHash,
        size:bytes.length,offset,next_offset:end===bytes.length?null:end,data_base64:bytes.subarray(offset,end).toString('base64')};
    });
  }
  function verify(options) {
    configured();
    return transaction(()=>{
      const expected=route(options.work);
      const receipt=snapshots.verify(options);
      match(route(options.work),expected);
      return {...receipt,assertCallerUnchanged(){
        match(route(options.work),expected);
        return receipt.assertCallerUnchanged();
      }};
    });
  }
  return {seal,read,verify};
}
