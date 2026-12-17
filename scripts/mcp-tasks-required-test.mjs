// A requester that requires native MCP Tasks must be refused before any job is created, on every requester route.
// The only requester MCP route is the local stdio one (`dalan mcp`); the HTTP /mcp route serves workers.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {handleFrame} from '../src/mcp-stdio.mjs';
import {requesterClientProfile,REQUESTER_CLIENTS} from '../src/requester-client-profile.mjs';

const VERSION='io.modelcontextprotocol/protocolVersion',CAPS='io.modelcontextprotocol/clientCapabilities';
const TASKS={extensions:{'io.modelcontextprotocol/tasks':{}}};
const meta=caps=>({[VERSION]:'2026-07-28',[CAPS]:caps});
const assignment={request_id:'req_tasks_required_1'};
function route(clientProfile){
  const created=[];
  const requesterWork=(name,args)=>{created.push([name,args]);return {request_id:args.assignment?.request_id,status:'queued'};};
  const call=(method,params)=>handleFrame({jsonrpc:'2.0',id:1,method,params},{requesterWork,clientProfile});
  return {created,call};
}
const requireTasks=name=>({name,arguments:{assignment,require_native_tasks:true}});
const offerTools=['dalan_work_offer','dalan_work_follow','dalan_work_correct'];
const CAPABILITIES={extensions:{'io.modelcontextprotocol/tasks':{}}};

test('no Tasks negotiated: required Tasks is refused with the capability and creates no work',async()=>{
  const {created,call}=route();
  for(const name of offerTools){
    for(const params of [{...requireTasks(name),_meta:meta({})},requireTasks(name)]){
      const r=await call('tools/call',params);
      assert.equal(r.error.code,-32021,name);
      assert.deepEqual(r.error.data.requiredCapabilities,CAPABILITIES);
    }
  }
  const delegate=await call('tools/call',{name:'dalan_delegate',arguments:{assignment},_meta:meta({})});
  assert.equal(delegate.error.code,-32021);
  assert.deepEqual(delegate.error.data.requiredCapabilities,CAPABILITIES);
  assert.equal((await call('tasks/get',{taskId:'x',_meta:meta({})})).error.code,-32021);
  assert.equal(created.length,0);
});

test('a profile that never offers Tasks refuses with the explicit ordinary-tool choices',async()=>{
  for(const row of REQUESTER_CLIENTS.filter(x=>x.tasks==='off')){
    const {created,call}=route(requesterClientProfile(row.id));
    // Even a client that declares the extension is refused: the profile is the explicit choice.
    for(const caps of [{},TASKS]){
      const r=await call('tools/call',{...requireTasks('dalan_work_offer'),_meta:meta(caps)});
      assert.equal(r.error.code,-32021,row.id);
      assert.match(r.error.message,/dalan_submit and dalan_wait or dalan_result/);
      assert.deepEqual(r.error.data.requiredCapabilities,CAPABILITIES,row.id);
      assert.equal(r.error.data.reason,'requester_profile_tasks_off',row.id);
    }
    assert.equal(created.length,0,row.id);
  }
});

test('legacy session: task methods get the typed -32021 refusal, not method not found',async()=>{
  const {created,call}=route();
  for(const method of ['tasks/get','tasks/update','tasks/cancel']){
    const r=await call(method,{taskId:'x'});
    assert.equal(r.error.code,-32021,method);
    assert.deepEqual(r.error.data.requiredCapabilities,CAPABILITIES,method);
  }
  assert.equal(created.length,0);
});

test('negotiated Tasks: ordinary tools never silently stand in for dalan_delegate',async()=>{
  const {created,call}=route();
  const r=await call('tools/call',{...requireTasks('dalan_work_offer'),_meta:meta(TASKS)});
  assert.equal(r.error.code,-32602);
  assert.match(r.error.message,/dalan_delegate/);
  assert.equal(created.length,0);
});

test('an explicit ordinary choice works without Tasks',async()=>{
  const {created,call}=route();
  const plain=await call('tools/call',{name:'dalan_work_offer',arguments:{assignment},_meta:meta({})});
  assert.equal(plain.error,undefined);
  assert.equal(created.length,1);
  assert.equal(created[0][0],'dalan_work_offer');
  // dalan_submit has no Tasks flag: the requirement is rejected, not ignored.
  const submit=await call('tools/call',{name:'dalan_submit',arguments:{require_native_tasks:true},_meta:meta({})});
  assert.equal(submit.result.isError,true);
  assert.match(submit.result.content[0].text,/unknown argument "require_native_tasks"/);
  assert.equal(created.length,1);
});
