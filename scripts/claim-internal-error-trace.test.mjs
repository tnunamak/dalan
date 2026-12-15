import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {sdkHttpExchange} from '../src/mcp-sdk-http.mjs';
import {claimInternalErrorFrame,recordClaimInternalError,snapshotClaimQueue} from '../src/claim-internal-error.mjs';
const id='req_claim_trace_fixture',principal={worker:'dot',subject:'subject-secret-value'};
function fixture(){
  const store=new Store(':memory:');
  store.submit({schema_version:1,request_id:id,brief:'Claim trace fixture',inputs:[],execution_scope:'read-only',expected_output:'result'},{mode:'none'},null,'owner');
  return store;
}
const rpc={jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'claim',arguments:{request_id:id,claimant:'fixture'}}};
test('claim dispatch throwing past the tool catch yields -32603 trace_id with before/after snapshots and no secret',async()=>{
  const store=fixture(),rows=[];
  try{
    const args=rpc.params.arguments,room=()=>({free_lanes:3,ready:[{request_id:id}]});
    // The before-snapshot runs on every claim: it must not use the full store.get projection.
    const get=store.get;store.get=()=>{throw new Error('snapshot must not call store.get');};
    const before=snapshotClaimQueue({store,principal,args,room});
    store.get=get;
    const exchange=await sdkHttpExchange({rpc,headers:{'mcp-protocol-version':'2026-07-28'},
      dispatch(){throw new TypeError('boom Bearer [redacted secret]');},
      recoverDispatch(){throw new Error('recovery unavailable');},
      internalErrorFrame:(message,error)=>claimInternalErrorFrame(message.id,recordClaimInternalError({
        log:row=>rows.push(row),principal,args,before,
        after:snapshotClaimQueue({store,principal,args,room}),error,transport:'http'}))});
    let frame;try{frame=await exchange.response.json();}finally{await exchange.close();}
    assert.equal(frame.error.code,-32603);
    assert.ok(frame.error.data.trace_id);
    assert.match(frame.error.message,new RegExp(frame.error.data.trace_id));
    assert.equal(rows.length,1);
    assert.equal(rows[0].kind,'claim_internal_error');
    assert.equal(rows[0].trace_id,frame.error.data.trace_id);
    assert.deepEqual(rows[0].request_ids,[id]);
    assert.equal(rows[0].before.assignments[0].status,'queued');
    assert.equal(rows[0].after.assignments[0].status,'queued');
    assert.equal(rows[0].before.free_lanes,3);
    assert.equal(rows[0].before.queued_count,1);
    assert.ok(rows[0].subject_hash&&!JSON.stringify(rows[0]).includes(principal.subject));
    assert.ok(!JSON.stringify(rows[0]).includes('abcdefghijklmnopqrstuvwxyz0123456789'));
    assert.match(rows[0].error.stack,/TypeError/);
  }finally{store.db.close();}
});
test('typed claim refusal records nothing',async()=>{
  const rows=[];
  const exchange=await sdkHttpExchange({rpc,headers:{'mcp-protocol-version':'2026-07-28'},
    dispatch:async message=>({jsonrpc:'2.0',id:message.id,result:{isError:true,content:[{type:'text',text:'assignment not found'}]}}),
    internalErrorFrame:(message,error)=>{rows.push(error);return claimInternalErrorFrame(message.id,'unused');}});
  let frame;try{frame=await exchange.response.json();}finally{await exchange.close();}
  assert.equal(frame.result.isError,true);
  assert.equal(rows.length,0);
});
