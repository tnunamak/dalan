import fs from 'node:fs';

const maxAssignmentBytes=1024*1024;
const valueFlags=new Set(['--file','--context-file','--worker','--execution']);
const workerName=/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const requestId=/^\w[-\w]{7,127}$/;
const subagentId=/^sg_[A-Za-z0-9_-]{22,80}$/;
const codeId=/^[a-z][a-z0-9_]{0,79}$/;
const usage='dalan offer --file ASSIGNMENT.json --context-file RELATIVE.md --worker NAME --execution none --json';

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
    options.get('--execution')!=='none'||!workerName.test(options.get('--worker')))return null;
  return {file:options.get('--file'),local_context_file:options.get('--context-file'),worker:options.get('--worker'),execution:'none'};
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
}={}) {
  const flags=parseEvidenceOffer(argv);
  if(!flags)return {exitCode:2,value:{code:'invalid_offer_arguments',error:usage,request_certainty:'not_sent'}};
  let assignment;
  try { assignment=read(flags.file); } catch {
    return {exitCode:2,value:{code:'invalid_work_assignment',error:'Select a readable ordinary assignment JSON file.',request_certainty:'not_sent'}};
  }
  let result;
  try {
    result=await work('dalan_work_offer',{
      assignment,local_context_file:flags.local_context_file,require_local_context:true,
      worker:flags.worker,execution:flags.execution,
    });
  } catch {
    return {exitCode:1,value:{code:'work_receipt_unconfirmed',error:'The owner route did not return a receipt. Look up the original request before retrying.',request_certainty:'unconfirmed'}};
  }
  const reply=result?.structuredContent;
  if(result?.isError===true){
    const code=codeId.test(reply?.code??'')?reply.code:'offer_refused';
    const request_certainty=['not_sent','declined'].includes(reply?.request_certainty)?reply.request_certainty:'unconfirmed';
    const limitMessage=code==='context_too_large'&&/^Select Markdown or text up to [\d,]+ UTF-8 bytes\. No request was submitted\.$/.test(reply.error);
    const error=limitMessage?reply.error:request_certainty==='unconfirmed'?
      'The offer did not return a verified receipt. Look up the original request before retrying.':
      'The offer was refused. No new work was created.';
    return {exitCode:1,value:{code,request_certainty,error}};
  }
  if(reply?.request_id!==assignment.request_id||!subagentId.test(reply?.subagent_id??'')){
    return {exitCode:1,value:{code:'work_receipt_unconfirmed',error:'The owner route did not return matching IDs. Look up the original request before retrying.',request_certainty:'unconfirmed'}};
  }
  return {exitCode:0,value:{request_id:reply.request_id,subagent_id:reply.subagent_id,
    ...(codeId.test(reply.status??'')?{status:reply.status}:{}),
    ...(workerName.test(reply.selected_worker??'')?{selected_worker:reply.selected_worker}:{}),
    ...(['saved','unavailable'].includes(reply.cli_receipt)?{cli_receipt:reply.cli_receipt}:{}),
    ...(reply.duplicate===true?{duplicate:true}:{})}};
}

export async function requesterEvidenceOfferMain(argv) {
  const {exitCode,value}=await requesterEvidenceOffer(argv);
  (exitCode===0?process.stdout:process.stderr).write(JSON.stringify(value)+'\n');
  process.exitCode=exitCode;
}
