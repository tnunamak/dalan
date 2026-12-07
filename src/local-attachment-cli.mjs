import path from 'node:path';
import { captureLocalAttachment } from './local-attachment-capture.mjs';
import { sensitivePolicyPaths } from './submission-policy.mjs';

const oid=/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const digest=/^[a-f0-9]{64}$/;
const repo=/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/;
const fail=(local_code,message)=>{throw Object.assign(new Error(message),{local_code});};
const invalid=()=>fail('invalid_attachment_arguments','use attachment preview --repo OWNER/REPO --base SHA --path FILE [--path FILE ...], or attachment send --work ID --confirm-manifest SHA256');
export function localAttachmentCommand(argv,{cwd=process.cwd(),capture=captureLocalAttachment,readPolicy=sensitivePolicyPaths}={}) {
  const [action,...args]=argv;
  if(!['preview','send'].includes(action))invalid();
  const options=new Map(),paths=[];
  const allowed=action==='preview'?['--repo','--base','--dir','--path']:['--work','--confirm-manifest'];
  for(let i=0;i<args.length;i++){
    const flag=args[i];
    if(flag==='--json'){if(options.has(flag))invalid();options.set(flag,true);continue;}
    if(!allowed.includes(flag)||options.has(flag))invalid();
    const value=args[++i];
    if(!value||value.startsWith('-')||/[\x00-\x1f\x7f]/.test(value))invalid();
    if(flag==='--path'){paths.push(value);continue;}
    options.set(flag,value);
  }
  if(action==='send'){
    if(!/^[-\w]{8,128}$/.test(options.get('--work')??'')||!digest.test(options.get('--confirm-manifest')??''))invalid();
    // No compatible owner/recipient route is advertised in this build. Never turn this into normal submit.
    fail('local_attachment_send_unavailable','This bridge does not support sending local attachments. Nothing was read or sent.');
  }
  const publishedBase=options.get('--base'),name=options.get('--repo');
  if(!oid.test(publishedBase??'')||!repo.test(name??'')||!paths.length)invalid();
  const policy=readPolicy();
  if(!policy||policy.error||!Array.isArray(policy.paths))fail('local_attachment_policy_unavailable','The local attachment policy could not be read. Nothing was sent.');
  let prepared;
  try {
    prepared=capture({checkout:path.resolve(cwd,options.get('--dir')??'.'),repo:name,publishedBase,paths,
      policy:{excludedPaths:policy.paths,credentialPathTerms:[]}});
  } catch(e) {
    fail(/^attachment_[a-z_]+$/.test(e.code??'')?e.code:'local_attachment_preview_failed','Could not freeze the selected local changes. Nothing was sent.');
  }
  const {manifest,manifest_sha256}=prepared;
  // Deliberately return an explicit metadata projection; do not print the patch or the local filesystem root.
  return {status:'preview',sent:false,send_available:false,repo:name,published_base:publishedBase,
    manifest_sha256,patch_bytes:prepared.patch.length,
    selected:manifest.entries.map(({path,disposition})=>({path,disposition})),
    omitted:manifest.omissions.map(({path,reason})=>({path,reason}))};
}
