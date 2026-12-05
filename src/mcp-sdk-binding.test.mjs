import {readFileSync} from 'node:fs';
import {Readable} from 'node:stream';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Client} from '@modelcontextprotocol/client';
import {StdioClientTransport} from '@modelcontextprotocol/client/stdio';
import Ajv from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import {main} from './mcp-stdio.mjs';
import {sdkHttpExchange} from './mcp-sdk-http.mjs';
import {sdkDiscovery} from './mcp-sdk-discovery.mjs';
const version='2026-07-28', method='server/discover';
const meta={'io.modelcontextprotocol/protocolVersion':version,
  'io.modelcontextprotocol/clientInfo':{name:'strict-fixture',version:'1.0.0'},'io.modelcontextprotocol/clientCapabilities':{}};
const discover={jsonrpc:'2.0',id:1,method,params:{_meta:meta}};
const schema=JSON.parse(readFileSync(new URL('../test-fixtures/mcp-schema/2026-07-28/schema.json',import.meta.url)));
const ajv=new Ajv({strict:false});addFormats(ajv);
const definitions=schema.$defs??schema.definitions??schema;
const validator=ajv.compile({...schema,$ref:schema.$defs?'#/$defs/DiscoverResultResponse':
  (schema.definitions?'#/definitions/DiscoverResultResponse':'#/DiscoverResultResponse')});
function verify(frame){assert(validator(frame),JSON.stringify(validator.errors));assert.equal(frame.result.cacheScope,'private');assert.equal(frame.result.ttlMs,0);}
function rpc(id,method,params={}){return {jsonrpc:'2.0',id,method,params};}
async function stdio(messages,{requesterWork,maxFrameBytes}={}){
  const out=[];
  await main({input:Readable.from(messages.map(x=>Buffer.from(typeof x==='string'?x:JSON.stringify(x)+'\n'))),
    output:{write(text){out.push(JSON.parse(text));}},requesterWork,maxFrameBytes});
  return out;
}

test('strict vendored discovery schema on both bindings, not a CallToolResult',async()=>{
  const [frame]=await stdio([discover]);verify(frame);
  assert.ok(frame.result.capabilities.extensions['io.modelcontextprotocol/tasks']);
  assert.equal(definitions.DiscoverResultResponse!==undefined,true);
  const {response,close}=await sdkHttpExchange({rpc:discover,headers:{'mcp-protocol-version':version},
    dispatch:async m=>({jsonrpc:'2.0',id:m.id,result:await sdkDiscovery({
      identity:{name:'dalan',version:'0.9.12'},capabilities:{tools:{},events:{}},params:m.params,
    })})});
  try{assert.equal(response.status,200);const publicFrame=await response.json();verify(publicFrame);
    assert.equal(publicFrame.result.capabilities.extensions?.['io.modelcontextprotocol/tasks'],undefined);
  }finally{await close();}
});
for(const mode of ['legacy','auto'])test('official strict stdio client '+mode,async()=>{
  const client=new Client({name:'strict-fixture',version:'1.0.0'},{versionNegotiation:{mode}});
  const cwd=new URL('..',import.meta.url).pathname;
  const transport=new StdioClientTransport({command:process.execPath,args:['bin/dalan.mjs','mcp'],cwd,
    env:{DALAN_NO_FOLLOW:'1'}});
  try {
    await client.connect(transport,{timeout:4000});
    const {tools}=await client.listTools();
    assert(tools.some(t=>t.name==='dalan_work_recover'));
    assert.equal(tools.some(t=>t.name==='dalan_delegate'),mode==='auto');
  } finally {await client.close();}
});
test('legacy initialize never carries a resultType; required missing Tasks creates no work',async()=>{
  let calls=0;
  const a=rpc(1,'initialize',{protocolVersion:'2025-11-25',_meta:meta});
  const b=rpc(2,'tools/call',{name:'dalan_work_offer',arguments:{assignment:{request_id:'fixture-original'},require_native_tasks:true},_meta:meta});
  const output=await stdio([a,b],{requesterWork:()=>{calls++;throw Error('should not run');}});
  assert.equal(output.find(x=>x.id===1).result.protocolVersion,'2025-11-25');
  assert.equal(output.find(x=>x.id===1).result.resultType,undefined);
  assert.equal(output.find(x=>x.id===2).error.code,-32021);assert.equal(calls,0);
});
test('SDK frame transport keeps the bounded admission fence and can continue after oversized input',async()=>{
  const a=JSON.stringify(rpc(1,'ping'));
  const output=await stdio([' '.repeat(a.length+4)+a+'\n',a+'\r\n'],{maxFrameBytes:a.length});
  assert.equal(output[0].error.code,-32600);
  assert.deepEqual(output[1],{jsonrpc:'2.0',id:1,result:{}});
});
test('SDK stream delivers ordinary result and signals closure',async()=>{
  const rpcInput=rpc(50,'ping');
  const {response,close}=await sdkHttpExchange({rpc:rpcInput,stream:true,dispatch:async m=>({jsonrpc:'2.0',id:m.id,result:{ok:true}})});
  try{assert.match(response.headers.get('content-type'),/text\/event-stream/);assert.match(await response.text(),/"ok":true/);}finally{await close();}
});


test('SDK HTTP disconnect cannot publish a later result frame',async()=>{
  let publish=0,started;
  const startedPromise=new Promise(w=>{started=w;});
  const ac=new AbortController();
  let resolveDispatch;
  const dispatchPromise=new Promise(w=>{resolveDispatch=w;});
  const inFlight=sdkHttpExchange({rpc:rpc(42,'ping',{_meta:meta}),headers:{'mcp-protocol-version':version},
    signal:ac.signal,dispatch:()=>{started();return dispatchPromise;},onFrame:()=>publish++});
  await startedPromise;
  const caught=assert.rejects(inFlight);
  ac.abort();
  await caught;
  resolveDispatch({jsonrpc:'2.0',id:42,result:{}});
  await new Promise(r=>setImmediate(r));
  assert.equal(publish,0);
});
