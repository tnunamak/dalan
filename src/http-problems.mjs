import http from 'node:http';
// RFC 9457 problem documents for the worker, admin, public and watchdog HTTP faces.
// The owner face has its own fixed-string problems (owner-http-problems.mjs).
// JSON-RPC bodies (MCP, A2A) keep their protocol-defined envelope and never pass through here.
export const PROBLEM_TYPE_PREFIX='urn:dalan:problem:';
export const PROBLEM_CONTENT_TYPE='application/problem+json';
const core=['type','title','status'];
export function isProblemCandidate(status,value){
  return status>=400&&value!==null&&typeof value==='object'&&!Array.isArray(value)&&value.jsonrpc===undefined;
}
// Every legacy member (error, code, reason, request_certainty, ...) is kept unchanged, so existing clients keep working.
// A legacy member that collides with a problem member of a different meaning moves to legacy_<name>.
export function problemDocument(status,value){
  const title=http.STATUS_CODES[status]??'Error';
  const code=typeof value.code==='string'&&/^[A-Za-z0-9_.-]{1,80}$/.test(value.code)?value.code.toLowerCase().replaceAll('_','-'):null;
  const detail=typeof value.detail==='string'?value.detail:typeof value.error==='string'?value.error:typeof value.reason==='string'?value.reason:title;
  const out={type:PROBLEM_TYPE_PREFIX+(code??`http-${status}`),title,status,detail};
  for(const [key,member] of Object.entries(value)){
    if(key==='detail')continue;
    if(core.includes(key)){if(member!==out[key])out['legacy_'+key]=member;continue;}
    out[key]=member;
  }
  return out;
}
export function writeProblem(res,status,value,extraHeaders={}){
  const body=JSON.stringify(problemDocument(status,value));
  res.writeHead(status,{'content-type':PROBLEM_CONTENT_TYPE,'content-length':Buffer.byteLength(body),...extraHeaders});
  res.end(body);
}
