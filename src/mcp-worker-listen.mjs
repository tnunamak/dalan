import {releaseMetadataKey} from './worker-release-instructions.mjs';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createMcpHandler,InMemoryServerEventBus,Server} from '@modelcontextprotocol/server';

const version='2026-07-28';
const flag='io.modelcontextprotocol/protocolVersion';
const method='subscriptions/listen';
export const isWorkerListen=(rpc,headers)=>rpc?.method===method&&
  rpc.params?._meta?.[flag]===version&&headers?.['mcp-protocol-version']===version;

export function createWorkerListenBoundary({identity,workerRelease,maxActive=32,maxStreamMs=60_000}){
  let active=0;
  return async function open({rpc,headers,principal,signal,stillAuthorized}){
    if(principal?.local||!principal?.subject||!principal.worker||await stillAuthorized(principal)!==true)
      return {response:new Response(null,{status:403}),close:async()=>{}};
    if(active>=maxActive)return {response:new Response(null,{status:503}),close:async()=>{}};
    active++;
    const sdkBus=new InMemoryServerEventBus();
    const listenIdentity='listen_'+randomUUID();
    const ended=new AbortController();
    const abort=()=>ended.abort();
    let handler,closed=false,timer;
    const close=async()=>{
      if(closed)return;closed=true;active--;ended.abort();clearTimeout(timer);
      signal?.removeEventListener('abort',abort);
      await handler?.close();
    };
    signal?.addEventListener('abort',abort,{once:true});
    if(signal?.aborted)ended.abort();
    const bus={
      publish:e=>sdkBus.publish(e),
      subscribe(listener){
        const off=sdkBus.subscribe(listener);
        // SDK emits the subscription ACK and installs the filter first.
        queueMicrotask(async()=>{
          try{
            if(ended.signal.aborted||rpc.params?.notifications?.toolsListChanged!==true||
              await stillAuthorized(principal)!==true||ended.signal.aborted)return;
            await workerRelease.replayCatalogEvent(principal,{sessionId:listenIdentity,toolsListChanged:true,cachedRelease:rpc.params?._meta?.[releaseMetadataKey]},async frame=>{
              if(ended.signal.aborted)throw Error('listener closed');
              sdkBus.publish({kind:'tools_list_changed',params:frame.params});
            });
          }catch{ /* the stream has no evidence of refresh; client may reconnect */ }
        });
        return off;
      }
    };
    handler=createMcpHandler(()=>new Server(identity,{supportedProtocolVersions:[version],
      capabilities:{tools:{listChanged:true}}}),{legacy:'reject',bus,maxSubscriptions:1,keepAliveMs:15000});
    timer=setTimeout(()=>void close().catch(()=>{}),maxStreamMs);timer.unref?.();
    try{
      const safeHeaders=new Headers();
      for(const name of ['accept','content-type','mcp-protocol-version','mcp-method'])
        if(typeof headers?.[name]==='string')safeHeaders.set(name,headers[name]);
      const request=new Request('http://mcp.internal.invalid/',{method:'POST',headers:safeHeaders,signal:ended.signal});
      return {response:await handler.fetch(request,{parsedBody:rpc}),close};
    }catch(error){await close();throw error;}
  };
}
export async function writeWorkerListen(res,{response,close},signal){
  let reader;
  try{
    if(res.destroyed||signal?.aborted)return;
    res.writeHead(response.status,{...Object.fromEntries(response.headers),'cache-control':'no-store'});
    reader=response.body?.getReader();
    while(reader&&!signal?.aborted){
      const item=await reader.read();
      if(item.done||res.destroyed||signal?.aborted)break;
      if(!res.write(item.value))await once(res,'drain',{signal});
    }
    if(!res.destroyed&&!signal?.aborted)res.end();
  }finally{
    await close();
    await reader?.cancel().catch(()=>{});
  }
}
