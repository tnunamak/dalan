import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {sdkDiscovery} from './mcp-sdk-discovery.mjs';
import {sdkHttpExchange,workerHttpResult} from './mcp-sdk-http.mjs';
const frozen=JSON.parse(readFileSync(new URL('../scripts/fixtures/catalog.golden.json',import.meta.url),'utf8'));
const identity=frozen.initialize.serverInfo;
async function exchange(method,params,headers,index){
  const rpc={jsonrpc:'2.0',id:1,method,params};
  const q=await sdkHttpExchange({rpc,headers,dispatch:async()=>{
    if(index==='error')return {jsonrpc:'2.0',id:1,error:{code:-32602,message:'Safe fixture refusal'}};
    let payload={...frozen[index]};
    delete payload.resultType;
    if(index==='discover')payload=await sdkDiscovery({identity,capabilities:{...frozen.discover.capabilities,tools:{listChanged:true}},params});
    return {jsonrpc:'2.0',id:1,result:workerHttpResult(rpc,headers,payload)};
  }});
  try{assert.equal(q.response.status,200);return await q.response.json();}finally{await q.close();}
}
test('published legacy worker HTTP result is byte-equivalent to the frozen definitions',async()=>{
  for(const [method,params,index] of [
    ['server/discover',{},'discover'],['initialize',{protocolVersion:'2025-11-25'},'initialize'],
    ['tools/list',{},'tools'],['events/list',{},'events'],
  ]){
    const wire=await exchange(method,params,{},index);
    assert.equal(JSON.stringify(wire.result),JSON.stringify(frozen[index]),method);
  }
});
test('modern discovery remains SDK-driven and the error never enters a success envelope',async()=>{
  const headers={'mcp-protocol-version':'2026-07-28'};
  const payload=await exchange('server/discover',{},headers,'discover');
  assert.deepEqual(payload.result.supportedVersions,['2026-07-28']);
  assert.equal(payload.result.capabilities.tools.listChanged,true);
  const error=await exchange('tools/call',{}, {},'error');
  assert.deepEqual(error,{jsonrpc:'2.0',id:1,error:{code:-32602,message:'Safe fixture refusal'}});
});
