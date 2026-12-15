import { once } from 'node:events';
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

// The caller has already bounded the body, validated the route, and resolved the
// authenticated principal. Do not pass its bearer/route secret into the transport.
export async function sdkHttpExchange({rpc,headers,stream=false,signal,dispatch,recoverDispatch,internalErrorFrame,onFrame=()=>{}}){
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
    if(message.id===undefined)return;
    void (async()=>{
      let response;
      try{response=await dispatch(message);}
      catch(error){
        try { response=recoverDispatch?.(message,error); } catch { /* use the standard fallback if recovery itself fails */ }
        if(!response){try{response=internalErrorFrame?.(message,error);}catch{/* standard fallback below */}}
        response??={jsonrpc:'2.0',id:message.id,error:{code:-32603,message:'MCP dispatch did not complete'}};
      }
      if(signal?.aborted)return;
      onFrame(response);
      await sdk.send(response,{relatedRequestId:message.id});
    })().catch(()=>sdk.close().catch(()=>{}));
  };
  await sdk.start();
  const abort=()=>{void sdk.close().catch(()=>{});};
  signal?.addEventListener('abort',abort,{once:true});
  const close=async()=>{signal?.removeEventListener('abort',abort);await sdk.close();};
  try{return {response:await (modern?sdk.handleMessage(rpc,{request}):sdk.handleRequest(request,{parsedBody:rpc})),close};}
  catch(error){await close();throw error;}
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
