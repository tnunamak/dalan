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

import fs from 'node:fs';
import path from 'node:path';
import { ownerToken } from '../src/owner-capability.mjs';
import { defaultPath, ownerReceiptFile } from '../src/paths.mjs';
import { createTaskRoute } from '../src/mcp-tasks.mjs';

const id='withdraw-fixture';
const token='disposable-fictional-receipt';
const taskId=id+'.'+ownerToken(token,'mcp-task:'+id).slice(0,32);
const base={request_id:id,status:'queued',created_at:'2026-01-01T00:00:00Z'};

async function cancel(t, rows, receipt) {
  const home=fs.mkdtempSync(path.join(process.env.TMPDIR,'native-withdraw-'));
  const old=process.env.DALAN_HOME;
  process.env.DALAN_HOME=home;
  t.after(()=>{
    if(old===undefined)delete process.env.DALAN_HOME;
    else process.env.DALAN_HOME=old;
    fs.rmSync(home,{recursive:true,force:true});
  });
  const receipts=defaultPath(home,'.local/share/dot-bridge/receipts');
  fs.mkdirSync(receipts,{recursive:true});
  fs.writeFileSync(ownerReceiptFile(receipts,id),JSON.stringify({request_id:id,token}));
  const reads=[];
  let writes=0;
  const route=createTaskRoute({
    readJob:async (...args)=>{ reads.push(args); return {value:rows.shift()}; },
    withdraw:async candidate=>{ assert.equal(candidate,id); writes++; return {structuredContent:receipt}; },
  });
  const execute=()=>route.request('tasks/cancel',{taskId},{});
  return {execute,reads,writes:()=>writes};
}

test('an exact unresolved withdrawal preserves uncertainty and points only to the original read',async t=>{
  const f=await cancel(t,[base],{request_id:id,disposition:'acceptance_unresolved'});
  const result=await f.execute();
  assert.equal(result.status,'working');
  assert.match(result.statusMessage,/acceptance_unresolved/);
  assert.match(result.statusMessage,/dalan_result.*withdraw-fixture/);
  assert.doesNotMatch(result.statusMessage,/already accepted|dalan_cancel|retry|resubmit/);
  assert.equal(f.writes(),1);
  assert.deepEqual(f.reads,[[id,{peek:true}]]);
});

test('an owner read of a claimed unresolved offer does not claim acceptance or issue a withdrawal',async t=>{
  const f=await cancel(t,[{...base,status:'claimed',offer:{state:'unresolved'}}]);
  assert.match((await f.execute()).statusMessage,/acceptance_unresolved/);
  assert.equal(f.writes(),0);
});

test('a wrong-id result cannot claim withdrawal; fallback also checks exact read identity',async t=>{
  const f=await cancel(t,[base,{...base,request_id:'different-fixture',status:'finished'}],
    {request_id:'different-fixture',disposition:'withdrawn_while_queued'});
  await assert.rejects(f.execute(),/matching task status/);
  assert.equal(f.writes(),1);
  assert.deepEqual(f.reads,[[id,{peek:true}],[id,{peek:true}]]);
});

test('a matching accepted withdrawal and matching withdrawn receipt retain prior behavior',async t=>{
  const f=await cancel(t,[base,base],{request_id:id,disposition:'already_accepted'});
  assert.match((await f.execute()).statusMessage,/already accepted/);
  const g=await cancel(t,[base],{request_id:id,disposition:'withdrawn_while_queued'});
  assert.deepEqual(await g.execute(),{resultType:'complete'});
});

test('typed admission requires the closed route, HTTP status, code and explicit certainty',async()=>{
  const {admissionRefusalEvidence}=await import('../src/admin-http-client.mjs');
  const {requesterErrorFields}=await import('../src/requester-advice.mjs');
  const options={mutationSent:true,action:'submit'};
  const meta={code:'t3_metadata_timeout',request_certainty:'declined',error:'raw metadata must not echo'};
  const fields=(route, status, body)=>requesterErrorFields({
    kind:'http',http_status:status,request_certainty:body.request_certainty,
    verdict:body.verdict,reasons:body.reasons,...admissionRefusalEvidence(route,status,body),
  },options);
  assert.deepEqual(admissionRefusalEvidence('/submit',503,meta,'GET'),{});
  assert.deepEqual(admissionRefusalEvidence('/submit-preview',503,meta,'POST'),{});
  assert.deepEqual(admissionRefusalEvidence('/submit',503,meta,'POST'),{code:meta.code,action:'submit'});
  const known=fields('/submit',503,meta);
  assert.equal(known.code,meta.code);
  assert.equal(known.request_certainty,'declined');
  assert.doesNotMatch(known.error,/raw metadata/);
  for(const [route,status,body] of [
    ['/other',503,meta],['/submit',502,meta],['/submit',503,{...meta,request_certainty:undefined}],
    ['/submit',503,{...meta,request_certainty:'unconfirmed'}],
  ]) assert.equal(fields(route,status,body).request_certainty,'unconfirmed');
  const defer={code:'admission_deferred',verdict:'defer',request_certainty:'declined',
    reasons:[{code:'queue_full'}],retry_after_seconds:300};
  assert.equal(fields('/submit',409,defer).retry_after_seconds,300);
  for(const hint of [0,59,3601,60.5,'300'])assert.equal(fields('/submit',409,{...defer,retry_after_seconds:hint}).retry_after_seconds,undefined);
  const unknown=fields('/submit',409,{...defer,request_certainty:undefined});
  assert.equal(unknown.request_certainty,'unconfirmed');
  assert.equal(unknown.retry_after_seconds,undefined);
  assert.equal(fields('/other',409,defer).retry_after_seconds,undefined);
});
