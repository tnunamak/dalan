import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createWorkerInstructionRelease,releaseMetadataKey} from './worker-release-instructions.mjs';
import {createWorkerListenBoundary,isWorkerListen} from './mcp-worker-listen.mjs';
const version='2026-07-28',identity={name:'dalan',version:'0.9.12'};
const principal={subject:'worker-dot-fixture',issuer:'fixture',worker:'dot'};
const headers={'accept':'application/json, text/event-stream','content-type':'application/json',
  'mcp-protocol-version':version,'mcp-method':'subscriptions/listen'};
const rpc={jsonrpc:'2.0',id:1,method:'subscriptions/listen',params:{
  _meta:{'io.modelcontextprotocol/protocolVersion':version,'io.modelcontextprotocol/clientInfo':{name:'fixture',version:'1'},
    'io.modelcontextprotocol/clientCapabilities':{}},notifications:{toolsListChanged:true}
}};
async function frames(response,n){
  const reader=response.body.getReader(), decoder=new TextDecoder();
  const out=[];let remainder='';
  try{
    while(out.length<n){
      const v=await reader.read();if(v.done)break;
      remainder+=decoder.decode(v.value,{stream:true});
      let end;
      while((end=remainder.indexOf('\n\n'))!==-1){
        const data=remainder.slice(0,end).split('\n').filter(l=>l.startsWith('data:')).map(l=>l.slice(5).trim()).join('\n');
        remainder=remainder.slice(end+2);if(data)out.push(JSON.parse(data));
      }
    }
    return out;
  }finally{await reader.cancel();}
}
test('official SDK stream delivers ack first then known catalog change; activation-only replay keeps the same catalog event',{timeout:2000},async()=>{
  const db=new DatabaseSync(':memory:');
  const old=createWorkerInstructionRelease(db,{version:identity.version,tools:[]});
  const cached={...rpc,params:{...rpc.params,_meta:{...rpc.params._meta,[releaseMetadataKey]:old.metadata}}};
  async function read(activation){
    const release=createWorkerInstructionRelease(db,{version:identity.version,tools:[{name:'claim',inputSchema:{type:'object'}}],activation});
    const listen=createWorkerListenBoundary({identity,workerRelease:release,maxStreamMs:500});
    const out=await listen({rpc:cached,headers,principal,stillAuthorized:async p=>p===principal});
    try{
      assert.equal(out.response.status,200);
      assert.match(out.response.headers.get('content-type'),/text\/event-stream/);
      const [ack,note]=await frames(out.response,2);
      assert.equal(ack.method,'notifications/subscriptions/acknowledged');
      assert.equal(note.method,'notifications/tools/list_changed');
      assert.equal(ack.params._meta['io.modelcontextprotocol/subscriptionId'],note.params._meta['io.modelcontextprotocol/subscriptionId']);
      const stamp=note.params._meta[releaseMetadataKey];
      assert.equal(stamp.release_id,release.metadata.release_id);
      assert(!JSON.stringify(note).includes('worker-dot-fixture'));
      assert(!JSON.stringify(note).includes('Read the assignment scope'));
      assert.equal(release.status(['dot']).workers[0].acknowledged_at,null);
      return stamp.event_id;
    }finally{await out.close();}
  }
  try{
    assert.equal(isWorkerListen(rpc,headers),true);
    assert.equal(isWorkerListen(rpc,{...headers,'mcp-protocol-version':'2025-11-25'}),false);
    const a=await read('activation-a');
    assert.equal(await read('activation-a'),a);
    assert.equal(await read('activation-b'),a);
  }finally{db.close();}
});
test('wrong principal is rejected and revocation after ACK does not publish late data',{timeout:2000},async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const release=createWorkerInstructionRelease(db,{version:identity.version,tools:[],activation:'activation-a'});
    const boundary=createWorkerListenBoundary({identity,workerRelease:release,maxStreamMs:60});
    const denied=await boundary({rpc,headers,principal,stillAuthorized:async()=>false});
    assert.equal(denied.response.status,403);
    const keeper=setTimeout(()=>{},1000);
    let verified=0;
    try{
      const revoked=await boundary({rpc,headers,principal,stillAuthorized:async()=>++verified===1});
      const out=await frames(revoked.response,2);
      assert.equal(out.filter(f=>f.method==='notifications/subscriptions/acknowledged').length,1);
      assert(!out.some(f=>f.method==='notifications/tools/list_changed'));
      await revoked.close();
    }finally{clearTimeout(keeper);}
  }finally{db.close();}
});
test('maxActive cap rejects with 503 while a listener is open and frees the slot on close',{timeout:2000},async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const release=createWorkerInstructionRelease(db,{version:identity.version,tools:[],activation:'activation-a'});
    const boundary=createWorkerListenBoundary({identity,workerRelease:release,maxActive:1,maxStreamMs:500});
    const first=await boundary({rpc,headers,principal,stillAuthorized:async()=>true});
    assert.equal(first.response.status,200);
    const capped=await boundary({rpc,headers,principal,stillAuthorized:async()=>true});
    assert.equal(capped.response.status,503);
    await capped.close();
    await first.close();
    const reopened=await boundary({rpc,headers,principal,stillAuthorized:async()=>true});
    assert.equal(reopened.response.status,200);
    await reopened.close();
  }finally{db.close();}
});
test('maxStreamMs timeout closes the stream and frees the active slot',{timeout:2000},async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const release=createWorkerInstructionRelease(db,{version:identity.version,tools:[],activation:'activation-a'});
    const boundary=createWorkerListenBoundary({identity,workerRelease:release,maxActive:1,maxStreamMs:40});
    const keeper=setTimeout(()=>{},1000);
    try{
      const opened=await boundary({rpc,headers,principal,stillAuthorized:async()=>true});
      assert.equal(opened.response.status,200);
      const out=await frames(opened.response,10);
      assert(out.some(f=>f.method==='notifications/subscriptions/acknowledged'));
      const reopened=await boundary({rpc,headers,principal,stillAuthorized:async()=>true});
      assert.equal(reopened.response.status,200);
      await reopened.close();
    }finally{clearTimeout(keeper);}
  }finally{db.close();}
});
test('abort before open delivers no catalog frame and leaves the boundary usable',{timeout:2000},async()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const release=createWorkerInstructionRelease(db,{version:identity.version,tools:[{name:'claim',inputSchema:{type:'object'}}],activation:'activation-a'});
    const boundary=createWorkerListenBoundary({identity,workerRelease:release,maxActive:1,maxStreamMs:60});
    const controller=new AbortController();controller.abort();
    const keeper=setTimeout(()=>{},1000);
    try{
      let opened=null,failure=null;
      try{opened=await boundary({rpc,headers,principal,signal:controller.signal,stillAuthorized:async()=>true});}
      catch(error){failure=error;}
      if(opened){
        const out=await frames(opened.response,10);
        assert(!out.some(f=>f.method==='notifications/tools/list_changed'));
        await opened.close();
      }else assert(failure);
      const reopened=await boundary({rpc,headers,principal,stillAuthorized:async()=>true});
      assert.equal(reopened.response.status,200);
      await reopened.close();
    }finally{clearTimeout(keeper);}
  }finally{db.close();}
});
