import path from 'node:path';
import fs from 'node:fs';
import { verifyRecoveredLocalAttachmentResult } from './local-attachment-result.mjs';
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

/** Receipt-only recovery is local; optional verification reads three explicitly named retained files. */
export async function localAttachmentResultCommand(argv,{cwd=process.cwd(),recover}={}) {
  const usage='use attachment result --work ID [--dir CHECKOUT --manifest FILE --input-patch FILE --delta FILE] [--json]';
  const bad=()=>fail('invalid_attachment_arguments',usage);
  const options=new Map();
  for(let i=0;i<argv.length;i++){
    const flag=argv[i];
    if(!['--work','--dir','--manifest','--input-patch','--delta','--json'].includes(flag)||options.has(flag))bad();
    const value=flag==='--json'?true:argv[++i];
    if(value!==true&&(!value||value.startsWith('-')||/[\x00-\x1f\x7f]/.test(value)))bad();
    options.set(flag,value);
  }
  const work=options.get('--work'),files=['--dir','--manifest','--input-patch','--delta'];
  const verify=files.some(flag=>options.has(flag));
  if(!/^[-\w]{8,128}$/.test(work??'')||(verify&&!files.every(flag=>options.has(flag))))bad();
  if(typeof recover!=='function')fail('attachment_result_unavailable','No accepted attachment result is available.');
  const recovered=await recover(work);
  if(!recovered?.receipt?.accepted)fail('attachment_result_unavailable','No accepted attachment result is available.');
  if(!verify)return {work,receipt:recovered.receipt,verified:false,applied:false};
  const read=(flag)=>{
    const fd=fs.openSync(path.resolve(cwd,options.get(flag)),fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
    try {
      const stat=fs.fstatSync(fd);
      if(!stat.isFile()||stat.size>4*1024*1024)fail('attachment_result_file_unavailable','A retained result file could not be read safely.');
      const data=Buffer.alloc(stat.size+1);
      let n=0;
      while(n<data.length){
        const added=fs.readSync(fd,data,n,data.length-n,null);
        if(!added)break;
        n+=added;
      }
      if(n!==stat.size)fail('attachment_result_file_unavailable','A retained result file could not be read safely.');
      return data.subarray(0,n);
    } finally {fs.closeSync(fd);}
  };
  try {
    const result=verifyRecoveredLocalAttachmentResult(recovered,{checkout:path.resolve(cwd,options.get('--dir')),
      manifest:JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(read('--manifest'))),
      sealedPatch:read('--input-patch'),outputDelta:read('--delta')});
    return {work,verified:true,...result};
  } catch(error) {
    fail(/^attachment_[a-z_]+$/.test(error.local_code??error.code??'')?error.local_code??error.code:'attachment_result_file_unavailable',
      'Could not verify the original attachment and worker result. Nothing was applied.');
  }
}
