import fs from 'node:fs';
import path from 'node:path';
import { captureLocalAttachment } from './local-attachment-capture.mjs';
import { sensitivePolicyPaths } from './submission-policy.mjs';

const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest=/^[a-f0-9]{64}$/;
const repo=/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const fail=(local_code,message)=>{throw Object.assign(new Error(message),{local_code});};
const invalid=()=>fail('invalid_attachment_arguments','use attachment preview --repo OWNER/REPO --base SHA --path FILE [--path FILE ...] [--worker NAME]; attachment send --work ID --file JOB.json --worker NAME --repo OWNER/REPO --base SHA --path FILE [--path FILE ...] --confirm-manifest SHA256 --confirm-recipient PRINCIPAL [--expires-in-hours N]; attachment revoke --work ID; or attachment status --work ID');
// The send default; the bridge caps it at its artifact retention, which it reports with the recipient.
export const LOCAL_ATTACHMENT_DEFAULT_EXPIRES_HOURS=24;
const separateWork='For a separate request, use only an already-published commit and worker you have explicitly approved, or narrowly chosen text context that policy allows and you explicitly approve.';
function previewGuidance(selected_count,omitted_count){
  const status=selected_count===0?'empty_selection':omitted_count>0?'partial_selection':'preview_only';
  const review=status==='empty_selection'?'No changed files were selected. Review your selection locally before previewing again.'
    :status==='partial_selection'?'Some paths were omitted. Review which paths were withheld locally; do not broaden the selection to bypass policy.'
    :'Review what is selected locally.';
  return {status,selected_count,omitted_count,
    next_step:'Nothing was sent. This preview gives no worker access. '+review+' A manifest is not permission to share. '+separateWork};
}
const sendFlags=['--work','--file','--worker','--repo','--base','--dir','--path','--confirm-manifest','--confirm-recipient','--expires-in-hours'];
// preview returns at once; send, revoke and status return a promise. bridge.request(route,method,payload) is the
// operator-authenticated owner socket; bridge.ownerToken(id,body) saves the owner receipt like submit does.
export function localAttachmentCommand(argv,{cwd=process.cwd(),capture=captureLocalAttachment,readPolicy=sensitivePolicyPaths,routeAvailable=false,recipient=null,bridge=null,readFile=file=>fs.readFileSync(file),now=()=>Date.now()}={}) {
  const [action,...args]=argv;
  if(!['preview','send','revoke','status'].includes(action))invalid();
  const options=new Map(),paths=[];
  const allowed=action==='preview'?['--repo','--base','--dir','--path','--worker']:action==='send'?sendFlags:['--work'];
  for(let i=0;i<args.length;i++){
    const flag=args[i];
    if(flag==='--json'){if(options.has(flag))invalid();options.set(flag,true);continue;}
    if(!allowed.includes(flag)||options.has(flag))invalid();
    const value=args[++i];
    if(!value||value.startsWith('-')||/[\x00-\x1f\x7f]/.test(value))invalid();
    if(flag==='--path'){paths.push(value);continue;}
    options.set(flag,value);
  }
  if(action!=='preview'&&!/^[-\w]{8,128}$/.test(options.get('--work')??''))invalid();
  if(action==='revoke'||action==='status') {
    if(!bridge)unavailable();
    const work=options.get('--work');
    return action==='revoke'?bridge.request('/local-attachments/revoke','POST',{work})
      :bridge.request(`/local-attachments/status?work=${encodeURIComponent(work)}`,'GET');
  }
  const publishedBase=options.get('--base'),name=options.get('--repo');
  if(!oid.test(publishedBase??'')||!repo.test(name??'')||!paths.length)invalid();
  if(action==='send')return send(options,paths,{cwd,capture,readPolicy,bridge,readFile,now});
  const prepared=freeze({cwd,capture,readPolicy},options,paths,'local_attachment_preview_failed');
  const {manifest,manifest_sha256}=prepared;
  // Deliberately return an explicit metadata projection; do not print the patch or the local filesystem root.
  return {status:'preview',sent:false,send_available:routeAvailable===true,repo:name,published_base:publishedBase,
    manifest_sha256,patch_bytes:prepared.patch.length,
    // The principal to pass as --confirm-recipient, when the caller named a worker this bridge can send to.
    ...(options.has('--worker')&&recipient?.principal?{worker:options.get('--worker'),recipient_principal:recipient.principal}:{}),
    guidance:previewGuidance(manifest.entries.length,manifest.omissions.length),
    selected:manifest.entries.map(({path,disposition})=>({path,disposition})),
    omitted:manifest.omissions.map(({path,reason})=>({path,reason}))};
}

const unavailable=()=>fail('local_attachment_send_unavailable','This bridge does not support sending local attachments. Nothing was read or sent. No fallback was attempted. '+separateWork);
function freeze({cwd,capture,readPolicy},options,paths,failure) {
  const policy=readPolicy();
  if(!policy||policy.error||!Array.isArray(policy.paths))fail('local_attachment_policy_unavailable','The local attachment policy could not be read. Nothing was sent.');
  try {
    return capture({checkout:path.resolve(cwd,options.get('--dir')??'.'),repo:options.get('--repo'),publishedBase:options.get('--base'),paths,
      policy:{excludedPaths:policy.paths,credentialPathTerms:[]}});
  } catch(e) {
    fail(/^attachment_[a-z_]+$/.test(e.code??'')?e.code:failure,'Could not freeze the selected local changes. Nothing was sent.');
  }
}
// Captures before and after reading the job and the recipient; both must equal the manifest the caller confirmed.
async function send(options,paths,deps) {
  const confirmed=options.get('--confirm-manifest'),principal=options.get('--confirm-recipient'),worker=options.get('--worker'),file=options.get('--file');
  const hours=options.has('--expires-in-hours')?Number(options.get('--expires-in-hours')):LOCAL_ATTACHMENT_DEFAULT_EXPIRES_HOURS;
  if(!digest.test(confirmed??'')||!principal||!worker||!file||!Number.isSafeInteger(hours)||hours<1)invalid();
  if(!deps.bridge)unavailable();
  const changed=()=>fail('attachment_snapshot_changed','The selected local changes differ from the confirmed manifest. Nothing was sent. Preview again and confirm the new manifest.');
  if(freeze(deps,options,paths,'local_attachment_send_failed').manifest_sha256!==confirmed)changed();
  let job;
  try { job=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(deps.readFile(file))); } catch { fail('invalid_attachment_job','The job file is not a JSON job. Nothing was sent.'); }
  if(!job||typeof job!=='object'||Array.isArray(job)||job.request_id!==options.get('--work'))fail('invalid_attachment_job','The job file request_id must equal --work. Nothing was sent.');
  const {recipient,max_expires_in_ms:maxMs}=await deps.bridge.request(`/local-attachments/recipient?worker=${encodeURIComponent(worker)}`,'GET');
  if(recipient?.principal!==principal)fail('attachment_recipient_mismatch','The worker principal differs from the confirmed recipient. Nothing was sent.');
  if(Number.isSafeInteger(maxMs)&&hours*3600000>maxMs)fail('attachment_invalid_expiry','The expiry is longer than this bridge keeps attachments. Nothing was sent.');
  const prepared=freeze(deps,options,paths,'local_attachment_send_failed');
  if(prepared.manifest_sha256!==confirmed)changed();
  const {manifest,manifest_sha256,patch}=prepared;
  const owner_token=await deps.bridge.ownerToken(job.request_id,job);
  const reply=await deps.bridge.request('/local-attachments/submit','POST',{assignment:job,worker,owner_token,delivery:'none',execution:'host',
    manifest,manifest_sha256,patch_base64:Buffer.from(patch).toString('base64'),
    approval:{recipient,manifest_sha256,patch_sha256:manifest.patch_sha256,expires_at:deps.now()+hours*3600000}});
  const bound=reply?.local_attachment;
  return {status:'sent',sent:true,request_id:job.request_id,worker,recipient_principal:recipient.principal,
    manifest_sha256,binding_sha256:bound?.binding_sha256??null,expires_at:bound?.expires_at??null,
    ...(reply?.duplicate?{duplicate:true}:{}),
    selected:manifest.entries.map(({path,disposition})=>({path,disposition})),
    omitted:manifest.omissions.map(({path,reason})=>({path,reason}))};
}
