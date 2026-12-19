import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import * as acp from '../src/acp-bridge.mjs';
import { createRequesterWorkRoute, handleFrame } from '../src/mcp-stdio.mjs';
import { WORK_CONTRACT_VERSION } from '../src/contract-versions.mjs';

const id='contract_original_work', other='contract_foreign_work', handle='sg_'+'A'.repeat(32), token='fixture-owner';
const plainConsumer='owner-digest';
function oracle(t) {
  const store=new Store(':memory:');
  t.after(()=>store.db.close());
  store.db.prepare('INSERT INTO continuing_subagents VALUES(?,?,?,?)').run(handle,'fixture-owner-binding','dot',null);
  for(const request_id of [id,other]) {
    store.submit({schema_version:1,request_id,brief:'Inert contract replay',inputs:[],
      expected_output:'Inert text',execution_scope:'read-only'},{mode:'none'},null,token);
    if(request_id===id)store.db.prepare('INSERT INTO continuing_subagent_jobs(subagent_id,request_id) VALUES(?,?)').run(handle,id);
    const claim=store.claim(request_id,'fixture-local-subject');
    store.finish(request_id,claim.claim_id,'completed','Inert summary','Inert result '+request_id);
  }
  const view=work=>({...store.get(work),owner_report_exact:true,...(work===id?{subagent_id:handle}:{})});
  const make=({get=view,use=(id,data)=>store.recordUse(id,data.subagent_id,data.use,data.reason)}={})=>{
    const call=async(route,options)=>{
      assert.equal(options.token,token);
      const request=new URL(route,'http://fixture.invalid');
      if(request.pathname==='/get')return get(request.searchParams.get('id'));
      assert.equal(request.pathname,'/use');
      return use(options.payload.id,options.payload);
    };
    const requesterWork=createRequesterWorkRoute({call,credential:()=>token,savedOwnerCredential:()=>token});
    const callTool=async(name,args)=>{
      const frame=await handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}},{requesterWork});
      assert.equal(frame.error,undefined);
      return frame.result;
    };
    return {callTool,readAcp:(request=id)=>acp.readAcpOwnerResult((route,rid)=>call(route,{token}),request,{readers:[plainConsumer]})};
  };
  return {store,view,make};
}

test('native ACP and reconnecting plain MCP observe the same original Store finish, without a new identity',async t=>{
  const {store,make}=oracle(t);
  const discarded=await make().readAcp();
  const poll=await make().callTool('dalan_work_recover',{request_id:id,consumer:plainConsumer});
  const reconnect=await make().readAcp();
  assert.equal(poll.isError,undefined);
  assert.equal(poll.structuredContent.request_id,id);
  assert.equal(poll.structuredContent.report.receipt_id,discarded.report.receipt_id);
  assert.equal(reconnect.report.receipt_id,discarded.report.receipt_id);
  assert.equal(reconnect.report.result,poll.structuredContent.report.result);
  assert.equal(store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(id).n,1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM assignments').get().n,2,'only the initial fixture jobs exist');
});

test('neither route may present foreign nested or top-level completion evidence',async t=>{
  const {view,make}=oracle(t);
  for(const forged of [view(other),{...view(id),report:view(other).report}]){
    const route=make({get:()=>forged});
    await assert.rejects(()=>route.readAcp(),/original work receipt/);
    const reply=await route.callTool('dalan_work_recover',{request_id:id,consumer:plainConsumer});
    assert.equal(reply.isError,true);
    assert.equal(reply.structuredContent.code,'work_receipt_unconfirmed');
    assert.equal(reply.structuredContent.report,undefined);
  }
  assert.throws(()=>acp.requireAcpOwnerResult(view(id),id,view(other).report.receipt_id),/original work receipt/);
  assert.equal(acp.requireAcpOwnerResult(view(id),id,view(id).report.receipt_id).request_id,id);
});

test('a lost use response replays its original contract receipt; mismatched operations never count as success',async t=>{
  const {store,make}=oracle(t);
  const args={subagent_id:handle,request_id:id,use:'useful_no_change',reason:'verified in the fixture'};
  const lost=await make({use:(id,payload)=>{
    store.recordUse(id,payload.subagent_id,payload.use,payload.reason);
    throw new Error('lost transport response');
  }}).callTool('dalan_work_use',args);
  assert.equal(lost.isError,true);
  const original=store.db.prepare('SELECT recorded_at FROM requester_use_receipts WHERE request_id=?').get(id).recorded_at;
  const exact=await make().callTool('dalan_work_use',args);
  assert.equal(exact.structuredContent.duplicate,true);
  assert.equal(exact.structuredContent.recorded_at,original);
  assert.equal(exact.structuredContent.contract_version,WORK_CONTRACT_VERSION);
  for (const changed of [{use:'accepted'},{reason:'another operation'},{contract_version:999}]) {
    const mismatched=await make({use:()=>({...exact.structuredContent,...changed})}).callTool('dalan_work_use',args);
    assert.equal(mismatched.isError,true);
    assert.equal(mismatched.structuredContent.code,'work_receipt_unconfirmed');
    assert.equal(mismatched.structuredContent.request_certainty,'unconfirmed');
  }
  assert.equal(store.db.prepare('SELECT count(*) n FROM requester_use_receipts WHERE request_id=?').get(id).n,1);
});
