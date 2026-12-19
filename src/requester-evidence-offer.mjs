import {SUCCESSOR_CAPACITY_FULL,safeSuccessorCapacityRefusal} from './w4-successor-capacity.mjs';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {acceptabilityOf, REFUSAL_ACCEPTABILITY} from './refusal-acceptability.mjs';
import {requesterLocalContextSelection} from './requester-local-context.mjs';

const maxAssignmentBytes=1024*1024;
const valueFlags=new Set(['--file','--context-file','--worker','--execution']);
const workerName=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
// Match the store's ID grammar. As in the worker CLI, a double dash still starts an option.
const requestId=/^[-\w]{8,128}$/;
const cliRequestId=value=>!value.startsWith('--')&&requestId.test(value);
const subagentId=/^sg_[A-Za-z0-9_-]{22,80}$/;
const codeId=/^[a-z][a-z0-9_]{0,79}$/;
const offerCodes=new Set([...Object.keys(REFUSAL_ACCEPTABILITY),'offer_refused','subagent_offer_unresolved']);
const opaqueDigest=/^[a-f0-9]{64}$/;

function unconfirmedOffer(code,original,reply){
  // The shared local requester knows the canonical submitted intent. Forward
  // only its exact recovery tuple; caller identities always come from the inputs.
  const key=reply?.recovery?.arguments;
  const fingerprint=reply?.recovery?.tool==='dalan_work_recover'&&key?.request_id===original.request_id&&
    key?.subagent_id===original.subagent_id&&typeof key.offer_fingerprint==='string'&&opaqueDigest.test(key.offer_fingerprint)
    ?key.offer_fingerprint:null;
  return {exitCode:1,value:{code,...original,request_certainty:'unconfirmed',
    remedy:fingerprint?'recover_exact_offer':'inspect_original_id',
    error:fingerprint?'No matching receipt was returned. Recover this exact offer before considering any new submission.'
      :'No matching receipt was returned. Inspect the original ID; that alone does not verify this offer. Do not submit it again while the outcome is unknown.',
    recovery:{tool:'dalan_work_recover',arguments:{...original,...(fingerprint?{offer_fingerprint:fingerprint}:{inspect_only:true})}}}};
}
const usage='dalan offer --file ASSIGNMENT.json --context-file RELATIVE.md --worker NAME --execution none|worker --json';

export function parseEvidenceOffer(argv) {
  const options=new Map();
  for(let i=0;i<argv.length;i++){
    const flag=argv[i];
    if(options.has(flag))return null;
    if(flag==='--json'){ options.set(flag,true);continue; }
    if(!valueFlags.has(flag))return null;
    const value=argv[++i];
    if(typeof value!=='string'||!value||value.startsWith('-')||value.includes('\0'))return null;
    options.set(flag,value);
  }
  if(!options.has('--json')||[...valueFlags].some(flag=>!options.has(flag))||
    !['none','worker'].includes(options.get('--execution'))||!workerName.test(options.get('--worker')))return null;
  return {file:options.get('--file'),local_context_file:options.get('--context-file'),worker:options.get('--worker'),execution:options.get('--execution')};
}
const followUsage='dalan follow SUBAGENT_ID PRIOR_REQUEST_ID (--file ASSIGNMENT.json | --request-id ID --brief TEXT) [--context-file RELATIVE.md] --json';
export function parseEvidenceFollow(argv) {
  const [handle,prior,...rest]=argv;
  if(!subagentId.test(handle??'')||!cliRequestId(prior??''))return null;
  const flags=new Map();
  const allowed=new Set(['--file','--request-id','--brief','--context-file','--execution']);
  for(let i=0;i<rest.length;i++){
    const flag=rest[i];
    if(flags.has(flag))return null;
    if(flag==='--json'){flags.set(flag,true);continue;}
    if(!allowed.has(flag))return null;
    const value=rest[++i];
    if(typeof value!=='string'||!value.trim()||value.includes('\0')||
      (flag==='--request-id'?!cliRequestId(value):value.startsWith('-')))return null;
    flags.set(flag,value);
  }
  if(!flags.has('--json')||(flags.has('--execution')&&flags.get('--execution')!=='none'))return null;
  const file=flags.get('--file'), id=flags.get('--request-id'), brief=flags.get('--brief');
  if(file?(id!==undefined||brief!==undefined):(!id||!brief||id===prior))return null;
  return {handle,prior,file,id,brief,local_context_file:flags.get('--context-file'),execution:'none'};
}
function readAssignment(file) {
  const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  try {
    const stat=fs.fstatSync(fd);
    if(!stat.isFile()||stat.size>maxAssignmentBytes)throw new Error('invalid input');
    const bytes=Buffer.alloc(stat.size+1);
    let size=0;
    while(size<bytes.length){
      const count=fs.readSync(fd,bytes,size,bytes.length-size,null);
      if(count===0)break;
      size+=count;
    }
    if(size!==stat.size)throw new Error('input changed');
    const assignment=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,size)));
    if(!assignment||typeof assignment!=='object'||Array.isArray(assignment)||typeof assignment.request_id!=='string'||!requestId.test(assignment.request_id))
      throw new Error('invalid input');
    return assignment;
  } finally {fs.closeSync(fd);}
}

export async function requesterEvidenceOffer(argv, {
  work=async (name,args)=>(await import('./mcp-stdio.mjs')).localRequesterWork(name,args),
  read=readAssignment,
  follow=false,
  correct=false,
}={}) {
  const linked=follow||correct;
  const flags=linked?parseEvidenceFollow(argv):parseEvidenceOffer(argv);
  if(!flags||(correct&&flags.local_context_file))return {exitCode:2,value:{code:correct?'invalid_active_correction_arguments':follow?'invalid_follow_arguments':'invalid_offer_arguments',error:correct?'dalan correct-active SUBAGENT_ID PRIOR_REQUEST_ID (--file ASSIGNMENT.json | --request-id ID --brief TEXT) --json':follow?followUsage:usage,request_certainty:'not_sent',remedy:'correct_request'}};
  if(flags.local_context_file!==undefined) {
    try { requesterLocalContextSelection(flags.local_context_file); }
    catch(error) {
      return {exitCode:2,value:{code:error.code,error:'Select a relative Markdown or text file under the configured local root. No request was submitted.',request_certainty:'not_sent'}};
    }
  }
  let assignment;
  try {
    assignment=flags.file?read(flags.file):{schema_version:1,request_id:flags.id,brief:flags.brief,inputs:[],execution_scope:'read-only',expected_output:'A plain-text answer.'};
    if(typeof assignment?.request_id!=='string'||!requestId.test(assignment.request_id))throw new Error('invalid request_id');
    if(linked&&assignment.request_id===flags.prior)throw new Error('same request');
    if(!linked&&flags.execution==='worker'&&assignment.execution_scope!=='implementation')
      return {exitCode:2,value:{code:'implementation_scope_required',error:'Use --execution worker only for an explicitly authorized implementation assignment.',request_certainty:'not_sent',remedy:'correct_request'}};
  } catch {
    return {exitCode:2,value:{code:'invalid_work_assignment',error:'Select a readable ordinary assignment JSON file.',request_certainty:'not_sent',remedy:'correct_request'}};
  }
  // These are the caller's original inputs, not IDs or instructions from an
  // unverified reply. A handle identifies work; it does not authorize a read.
  const original={request_id:assignment.request_id,
    subagent_id:linked?flags.handle:'sg_'+createHash('sha256').update(assignment.request_id).digest('base64url')};
  let result;
  try {
    result=await work(correct?'dalan_work_correct':follow?'dalan_work_follow':'dalan_work_offer',{
      assignment,...(correct?{}:{execution:flags.execution}),
      ...(linked?{
        subagent_id:flags.handle,prior_request_id:flags.prior,
        ...(flags.local_context_file?{local_context_file:flags.local_context_file,require_local_context:true}:{}),
      }:{worker:flags.worker,local_context_file:flags.local_context_file,require_local_context:true}),
    });
  } catch {
    return unconfirmedOffer('work_receipt_unconfirmed',original);
  }
  const reply=result?.structuredContent;
  if(result?.isError===true){
    const code=offerCodes.has(reply?.code)?reply.code:'offer_refused';
    const request_certainty=['not_sent','declined'].includes(reply?.request_certainty)?reply.request_certainty:'unconfirmed';
    const refusal=linked&&code===SUCCESSOR_CAPACITY_FULL&&request_certainty==='declined'?safeSuccessorCapacityRefusal(reply.successor_refusal):null;
    if(refusal?.request_id===assignment.request_id&&refusal.original.request_id===flags.prior)
      return {exitCode:1,value:{code,request_certainty,error:'The linked job received no settlement reservation. The original remains recoverable.',successor_refusal:refusal}};
    if(request_certainty==='unconfirmed')return unconfirmedOffer(code,original,reply);
    const cause=offerCodes.has(reply?.cause_code)?reply.cause_code:code;
    const limitMessage=code==='context_too_large'&&/^Select Markdown or text up to [\d,]+ UTF-8 bytes\. No request was submitted\.$/.test(reply.error);
    const remedy=cause==='subagent_offer_unresolved'?'resolve_prior_offer':
      acceptabilityOf(cause)==='yes_after_fix'?'correct_request':'review_refusal';
    return {exitCode:1,value:{code,...(cause===code?{}:{cause_code:cause}),request_certainty,remedy,
      error:limitMessage?reply.error:'The offer was refused. No new work was created.'}};
  }
  if(reply?.request_id!==assignment.request_id||!subagentId.test(reply?.subagent_id??'')||(linked&&reply.subagent_id!==flags.handle)||
    (correct&&(reply.withdraw_prior!==true||reply.require_active_prior!==true||reply.prior_request_id!==flags.prior))){
    return unconfirmedOffer('work_receipt_unconfirmed',original);
  }
  return {exitCode:0,value:{request_id:reply.request_id,subagent_id:reply.subagent_id,
    ...(codeId.test(reply.status??'')?{status:reply.status}:{}),
    ...(workerName.test(reply.selected_worker??'')?{selected_worker:reply.selected_worker}:{}),
    ...(['saved','unavailable'].includes(reply.cli_receipt)?{cli_receipt:reply.cli_receipt}:{}),
    ...(reply.cli_receipt==='unavailable'?{receipt_recovery:{
      tool:'dalan_work_recover',arguments:{request_id:reply.request_id,subagent_id:reply.subagent_id},
      instruction:'The bridge accepted this work, but the local CLI receipt was not saved. Keep both IDs and recover this exact work from the same authorized requester. Do not submit again.',
    }}:{}),
    ...(correct?{prior_request_id:flags.prior,withdraw_prior:true,require_active_prior:true}:{}),
    ...(reply.duplicate===true?{duplicate:true}:{})}};
}

export async function requesterEvidenceOfferMain(argv,options) {
  const {exitCode,value}=await requesterEvidenceOffer(argv,options);
  (exitCode===0?process.stdout:process.stderr).write(JSON.stringify(value)+'\n');
  process.exitCode=exitCode;
}
