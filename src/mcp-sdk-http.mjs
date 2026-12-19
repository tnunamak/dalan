import { once } from 'node:events';
import { createHash } from 'node:crypto';
import {PerRequestHTTPServerTransport,WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/server';

// Malformed input must not acquire a different meaning via the replacement character.
// Preserve a BOM as text, as the old decoder did; JSON parsing continues to decide it.
const mcpBodyDecoder = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true});
export function decodeMcpRequestBody(bytes) {
  try { return mcpBodyDecoder.decode(bytes); }
  catch { return null; }
}

export function isModernWorkerHttp(rpc,headers){
  return rpc.method!=='initialize'&&(rpc.params?._meta?.['io.modelcontextprotocol/protocolVersion']==='2026-07-28'||
    headers?.['mcp-protocol-version']==='2026-07-28');
}

// The old public worker HTTP surface shipped an envelope and fixed
// serialized discovery order before SDK adoption. Keep that wire stable
// without touching the local stdio dialect or modern SDK discovery.
export function workerHttpResult(rpc,headers,result) {
  if(rpc.method==='server/discover'&&!isModernWorkerHttp(rpc,headers)){
    const {ttlMs,cacheScope,supportedVersions,capabilities,_meta}=result;
    const {listChanged: _modernListener,...tools}=capabilities.tools??{};
    return {resultType:'complete',ttlMs,cacheScope,supportedVersions,capabilities:{...capabilities,tools},_meta};
  }
  return {resultType:'complete',...result};
}

// Explicit cancellation arrives as a separate HTTP POST, so in-flight
// requests need a registry the cancel POST can reach, as stdio's ownerWaits
// does for one connection. A request is scoped by the transport session the
// bridge verified for this principal; a request with no verified session is
// scoped by a hash of its authorization header plus any session id it claimed
// (never stored or logged raw). So one principal cannot cancel another's
// request by reusing its id, and two sessions of one principal never cancel
// each other's request 1. Unscoped callers (local/tests) share the empty scope.
const httpInflight=new Map();
const httpRequestKey=(scope,id)=>scope+'\0'+typeof id+':'+id;
const digest=value=>createHash('sha256').update(value).digest('hex');
const headerOf=(headers,name)=>typeof headers?.get==='function'?headers.get(name)
  :headers?.[name]??headers?.[name.replace(/(^|-)(\w)/g,(_,p,c)=>p+c.toUpperCase())];
function requestScope(headers,session){
  if(typeof session==='string'&&session)return 's:'+digest(session);
  const claimed=[headerOf(headers,'authorization'),headerOf(headers,'mcp-session-id')].map(v=>typeof v==='string'?v:'');
  return claimed.some(Boolean)?'a:'+digest(claimed.join('\0')):'';
}

// Abort the in-flight requests a notifications/cancelled names, within the caller's own scope only.
export function cancelHttpRequest({requestId,headers,session}){
  if(typeof requestId!=='string'&&typeof requestId!=='number')return 0;
  const key=httpRequestKey(requestScope(headers,session),requestId);
  const controllers=[...(httpInflight.get(key)??[])];
  httpInflight.delete(key);
  for(const controller of controllers)controller.abort();
  return controllers.length;
}

const cancellableHttpId=id=>typeof id==='string'||typeof id==='number';
export const cancellableHttpRequestCount=rpc=>(Array.isArray(rpc)?rpc:[rpc])
  .filter(m=>cancellableHttpId(m?.id)&&typeof m.method==='string').length;

// The caller has already bounded the body, validated the route, and resolved the
// authenticated principal. Do not pass its bearer/route secret into the transport.
// dispatch receives a second argument: a signal aborted by client disconnect
// or by an explicit notifications/cancelled for that request id.
export async function sdkHttpExchange({rpc,headers,session,stream=false,signal,dispatch,recoverDispatch,internalErrorFrame,onFrame=()=>{}}){
  signal?.throwIfAborted();
  const scopes=[requestScope(headers,session)];
  const registrations=[];
  // A batch holds several requests; cancelling one must not end the exchange its siblings still answer on.
  const requestCount=cancellableHttpRequestCount(rpc);
  let cancelled=false,endCancelled;
  // The SDK transport never settles handleRequest once it is closed under a pending request, so a cancelled exchange ends here.
  const cancelEnded=new Promise(resolve=>{endCancelled=resolve;});
  const disconnected=Symbol('http exchange disconnected');
  let endDisconnected;
  const disconnectEnded=new Promise(resolve=>{endDisconnected=()=>resolve(disconnected);});
  const unregister=entry=>{
    for(const key of entry.keys){
      const controllers=httpInflight.get(key);
      controllers?.delete(entry.controller);
      if(controllers&&!controllers.size)httpInflight.delete(key);
    }
  };
  // The SDK's legacy streamable transport will reject the 2026 header by
  // design. The per-request transport is its modern binding.
  const header=headers?.['mcp-protocol-version'];
  const modern=isModernWorkerHttp(rpc,headers);
  const sdk=modern?new PerRequestHTTPServerTransport({classification:{era:'modern',revision:'2026-07-28'},
    responseMode:stream?'sse':'auto',keepAliveMs:0}):new WebStandardStreamableHTTPServerTransport({enableJsonResponse:!stream});
  const normalized=new Headers({accept:'application/json, text/event-stream','content-type':'application/json'});
  if(!modern&&typeof header==='string')normalized.set('mcp-protocol-version',header);
  const request=new Request('http://mcp.internal.invalid/',{method:'POST',headers:normalized,signal});
  sdk.onmessage=message=>{
    if(signal?.aborted)return;
    if(message.id===undefined){
      if(message.method==='notifications/cancelled')cancelHttpRequest({requestId:message.params?.requestId,headers,session});
      return;
    }
    let entry=null,frameSent=false;
    if(cancellableHttpId(message.id)){
      entry={keys:scopes.map(scope=>httpRequestKey(scope,message.id)),controller:new AbortController()};
      for(const key of entry.keys){
        if(!httpInflight.has(key))httpInflight.set(key,new Set());
        httpInflight.get(key).add(entry.controller);
      }
      registrations.push(entry);
      entry.controller.signal.addEventListener('abort',()=>{
        if(requestCount<=1){cancelled=true;endCancelled();void close().catch(()=>{});return;}
        // Emit the cancelled frame now: dispatch may ignore the signal or
        // settle only after long uninterruptible work, and JSON mode would
        // otherwise hold siblings' responses until it settles. frameSent
        // (claimed synchronously) suppresses dispatch's later frame.
        if(frameSent||signal?.aborted)return;
        frameSent=true;
        const response={jsonrpc:'2.0',id:message.id,error:{code:-32800,message:'Request cancelled'}};
        onFrame(response);
        void sdk.send(response,{relatedRequestId:message.id}).catch(()=>sdk.close().catch(()=>{}));
        unregister(entry);
      },{once:true});
    }
    const requestSignal=entry?(signal?AbortSignal.any([signal,entry.controller.signal]):entry.controller.signal):signal;
    void (async()=>{
      let response;
      try{response=await dispatch(message,requestSignal);}
      catch(error){
        try { response=recoverDispatch?.(message,error); } catch { /* use the standard fallback if recovery itself fails */ }
        if(!response){try{response=internalErrorFrame?.(message,error);}catch{/* standard fallback below */}}
        response??={jsonrpc:'2.0',id:message.id,error:{code:-32603,message:'MCP dispatch did not complete'}};
      }
      if(frameSent)return; // cancelled frame already emitted on abort
      if(requestSignal?.aborted){
        // An explicit cancel inside a batch is answered with an error frame so its siblings' responses still go out.
        if(!(entry&&requestCount>1&&entry.controller.signal.aborted&&!signal?.aborted))return;
        response={jsonrpc:'2.0',id:message.id,error:{code:-32800,message:'Request cancelled'}};
      }
      frameSent=true;
      onFrame(response);
      await sdk.send(response,{relatedRequestId:message.id});
    })().catch(()=>sdk.close().catch(()=>{})).finally(()=>{if(entry)unregister(entry);});
  };
  let closed;
  const close=()=>{
    if(closed)return closed;
    signal?.removeEventListener('abort',abort);
    for(const entry of registrations)unregister(entry);
    closed=sdk.close();
    return closed;
  };
  const abort=()=>{
    // The legacy SDK's JSON handler can keep waiting for app dispatch after
    // its transport is closed. Settle our exchange independently of that
    // app promise; its existing abort fence still suppresses any late frame.
    endDisconnected();
    void close().catch(()=>{});
  };
  try{
    await sdk.start();
    signal?.throwIfAborted();
    signal?.addEventListener('abort',abort,{once:true});
    const handled=modern?sdk.handleMessage(rpc,{request}):sdk.handleRequest(request,{parsedBody:rpc});
    handled.catch(()=>{});
    const response=await Promise.race([handled,cancelEnded.then(()=>null),disconnectEnded]);
    if(response===disconnected)signal.throwIfAborted();
    // A cancelled request gets no response frame; ending its exchange with 202 mirrors the cancel POST itself.
    if(response===null)return {response:new Response(null,{status:202}),close};
    return {response,close};
  }
  catch(error){
    await close().catch(()=>{});
    signal?.throwIfAborted();
    // A cancelled request gets no response frame; ending its exchange with
    // 202 mirrors the cancel POST itself instead of surfacing a transport error.
    if(cancelled)return {response:new Response(null,{status:202}),close};
    throw error;
  }
}

export async function writeSdkHttpExchange(res,exchange,{signal,stream=false,beforeEnd=()=>{}}={}){
  const {response,close}=exchange;
  let timer,bytes=0;
  let reader;
  const write=async chunk=>{
    if(signal?.aborted||res.destroyed)return;
    bytes+=Buffer.byteLength(chunk);
    if(!res.write(chunk))await once(res,'drain',{signal});
  };
  try{
    if(signal?.aborted||res.destroyed)return;
    const streaming=stream&&response.headers.get('content-type')?.startsWith('text/event-stream');
    const headers=Object.fromEntries(response.headers);
    // The SDK's in-memory stream cannot choose this HTTP socket's lifetime.
    delete headers.connection;
    if(streaming)headers['cache-control']='no-cache, no-transform';
    res.writeHead(response.status,headers);
    if(streaming){
      const heartbeat=()=>{if(!res.destroyed&&!signal?.aborted&&!res.writableNeedDrain){bytes+=13;res.write(': keepalive\n\n');}};
      heartbeat();
      timer=setInterval(heartbeat,20_000);timer.unref?.();
    }
    reader=response.body?.getReader();
    // SDK validation failures can be serialized without invoking onmessage.
    // Keep only a bounded numeric observation. The response text may contain caller data.
    const errorChunks=!response.ok&&headers['content-type']?.startsWith('application/json')?[]:null;
    const maxErrorBytes=4096;
    if(reader){
      for(;;){
        const {done,value}=await reader.read();
        if(done||signal?.aborted||res.destroyed)break;
        if(errorChunks&&bytes+value.byteLength<=maxErrorBytes) errorChunks.push(Buffer.from(value));
        await write(value);
      }
    }
    let sdkErrorCode;
    if(errorChunks?.length&&bytes<=maxErrorBytes) {
      try {
        const frame=JSON.parse(Buffer.concat(errorChunks).toString('utf8'));
        if(frame?.jsonrpc==='2.0'&&Number.isSafeInteger(frame.error?.code)) sdkErrorCode=frame.error.code;
      } catch { /* an incomplete or non-RPC body has no code */ }
    }
    beforeEnd(bytes,sdkErrorCode);
    if(!res.destroyed&&!signal?.aborted)res.end();
  } finally{
    clearInterval(timer);
    await reader?.cancel().catch(()=>{});
    await close();
  }
}
