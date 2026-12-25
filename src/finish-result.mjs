import {redactSecrets} from './redaction.mjs';
const PILE_REVIEW_FOOTER='Only supplied pinned evidence reviewed; no commands, tests, edits, or releases.';
const FIX='send concrete result text or an appropriate blocked report, then call finish again with the same claim_id';
const BLOCKED_CODES=new Set(['pin_unavailable','patch_does_not_apply','scope_denied','brief_unclear','tests_not_runnable','needs_decision','other']);
const BLOCKED_FIX=`Start summary with reason: patch_does_not_apply, hunks rejected at the pin (replace the example with your reason and non-empty detail). Codes: ${[...BLOCKED_CODES].join(', ')}. Then call finish again with the same claim_id.`;
class FinishResultInputError extends Error {
  // callError: the call itself was malformed (a field finish does not take), so the reply is an MCP error result.
  // A client that reads only isError must never take it for an accepted finish. The retry fields stay in structuredContent.
  constructor(code,action=FIX,{callError=false}={}) {
    super(JSON.stringify({error:code,message:action}));
    this.code=code;
    this.action=action;
    this.callError=callError;
  }
}
// The field name comes from the worker, and this structured reply does not pass the server's error redaction:
// echo it only when it looks like a field name and redaction leaves it unchanged.
const echoedFieldName=field=>/^[A-Za-z0-9_.-]{1,64}$/.test(field)&&redactSecrets(field).redacted===0?field:'that field';
export function finishUnknownFieldError(field) {
  const name=echoedFieldName(field);
  const action=field==='epoch'
    ?'finish takes no epoch; your claim_id already names the epoch. Call finish again with the same claim_id and without epoch. No result was stored, and your claim is still open.'
    :`finish takes no ${name}. Call finish again with the same claim_id and without ${name}. No result was stored, and your claim is still open.`;
  return new FinishResultInputError('finish_unknown_field',action,{callError:true});
}
// Internal commit fence, never a serialized result field.
export const FINISH_ATTACHMENT_COMMIT_FENCE=Symbol('finish attachment commit fence');
export const FINISH_ATTACHMENT_LIMITS=Object.freeze({count:64,perFileBytes:8*1024*1024,totalBytes:64*1024*1024});
export function invalidFinishOutcome() {
  return new FinishResultInputError('invalid_finish_outcome',
    'Use completed, blocked, or failed for an ordinary finish. No result was stored by this call.',
    {callError:true});
}
export function finishAttachmentUnavailable() {
  return new FinishResultInputError('finish_attachment_unavailable',
    'A declared upload could not be verified for this finish. No report was stored. Check the attachment and call finish again with the same claim_id.');
}
const exactReason=summary=>{
  const match=/^reason: ([a-z_]+),? ([\s\S]+)$/.exec(summary);
  return match&&BLOCKED_CODES.has(match[1])&&match[2].trim()&&!match[2].trimStart().startsWith(',')?{code:match[1],summary}:null;
};
// A known code with other punctuation (`scope_denied: ...`, `Reason: scope_denied - ...`) still says that reason. Read as
// `other`, a refusal by policy could pass the job on to another worker.
const nearReason=summary=>{
  const match=/^\s*(?:reason\s*:\s*)?([a-z_]+)(?:\s*[,:;]|[.-](?=\s)|\s+[\u2013\u2014-])[\s,:;.\u2013\u2014-]*([\s\S]+)$/i.exec(summary), code=match?.[1].toLowerCase();
  return BLOCKED_CODES.has(code)&&match[2].trim()?{code,summary:`reason: ${code}, ${match[2]}`}:null;
};
const readReason=summary=>typeof summary==='string'?exactReason(summary)??nearReason(summary):null;
export function blockedReportReason(summary) {
  return readReason(summary)?.code??null;
}
// What a worker says in its own words counts as its reason: only a report that says nothing is turned back. The words come from
// the summary, or else from the first line of the result.
export function blockedSummary(summary,result) {
  const read=readReason(summary);
  if(read) return read.summary;
  const words=text=>typeof text==='string'?text.replace(/^[\s,]+/,''):'';
  const said=words(summary)||[...words(result).split('\n')[0].trimEnd()].slice(0,300).join('');
  return said?`reason: other, ${said}`:summary;
}
export function checkBlockedReportReason(outcome,summary) {
  if(outcome==='blocked'&&!blockedReportReason(summary))
    throw new FinishResultInputError('blocked_reason_required',BLOCKED_FIX);
}
export function finishResultWorkerReply(error) {
  if(!(error instanceof FinishResultInputError)) return null;
  const refused={ok:false,status:'refused',terminal:false,error_code:error.code,action:error.action,retry_same_claim:true};
  return {content:[{type:'text',text:JSON.stringify(refused)}],structuredContent:refused,isError:error.callError};
}
export function checkFinishResult(result,summary,{allowExplicitEmpty=false,allowLegacyReplay=false}={}) {
  const problem=code=>new FinishResultInputError(code);
  if(typeof result!=='string') throw problem(result===undefined?'finish_result_required':'invalid_finish_result');
  const normalized=result.replace(/\r\n/g,'\n').trim();
  if(!normalized&&!(allowExplicitEmpty&&result===''&&typeof summary==='string'&&summary.trim()))
    throw problem('finish_result_required');
  if(!allowLegacyReplay&&((normalized==='undefined'&&(typeof summary!=='string'||!summary.trim()||summary.trim()==='undefined'))||
    normalized==='undefined\n\n'+PILE_REVIEW_FOOTER))throw problem('finish_result_required');
}
