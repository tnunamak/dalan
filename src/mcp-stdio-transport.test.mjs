import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {test} from 'node:test';
import {createRequesterWorkRoute,handleFrame} from './mcp-stdio.mjs';
import {createHash} from 'node:crypto';
import {Store} from './store.mjs';

function startWait(t,{seconds=1,signal}={}) {
  const child = new EventEmitter();
  child.stdin = new EventEmitter();
  child.stdin.end = () => {};
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  const kills = [];
  child.kill = signal => {
    kills.push(signal);
    child.emit('close', null, signal);
    return true;
  };
  const spawn = childProcess.spawn;
  childProcess.spawn = (_file, args) => {
    assert.deepEqual(args.slice(1), ['wait', 'req_transport_fixture', '--timeout', String(seconds), '--json']);
    return child;
  };
  syncBuiltinESMExports();
  t.after(() => {
    childProcess.spawn = spawn;
    syncBuiltinESMExports();
  });
  const pending = handleFrame({
    jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: {name: 'dalan_wait', arguments: {request_id: 'req_transport_fixture', timeout_seconds: seconds}},
  },{signal});
  return {child, pending, kills};
}

test('a child deadline wins over parseable output already received', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,pending,kills} = startWait(t);
  child.stdout.emit('data', '{"status":"timeout"}\n');
  child.stderr.emit('data', '{"error":"partial diagnostic"}\n');
  t.mock.timers.tick(31_000);
  const {result} = await pending;
  assert.deepEqual(kills, ['SIGKILL']);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.code, 'cli_deadline');
  assert.equal(result.structuredContent?.retryable, true);
  assert.match(result.structuredContent?.error ?? '', /did not answer within 31s/);
});

test('a child exec failure is a distinct non-retryable tool error', async t => {
  const {child,pending,kills} = startWait(t);
  child.emit('error', Object.assign(new Error('fixture executable missing'), {code:'ENOENT'}));
  const {result} = await pending;
  assert.deepEqual(kills, []);
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.code, 'cli_exec_failed');
  assert.equal(result.structuredContent?.retryable, false);
});

test('a completed wait returning timeout is a normal tool result', async t => {
  const {child,pending,kills} = startWait(t);
  child.stdout.emit('data', '{"status":"timeout","request_id":"req_transport_fixture"}\n');
  child.emit('close', 124, null);
  const {result} = await pending;
  assert.deepEqual(kills, []);
  assert.equal(result.isError, undefined);
  assert.deepEqual(result.structuredContent, {status:'timeout',request_id:'req_transport_fixture'});
});

test('an explicit 1800 second owner wait outlives the old clamp and returns a question immediately',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {child,pending,kills}=startWait(t,{seconds:1800});
  t.mock.timers.tick(1_799_999);
  assert.deepEqual(kills,[]);
  child.stdout.emit('data','{"status":"question","request_id":"req_transport_fixture","blocker_text":"Choose."}\n');
  child.emit('close',3,null);
  const {result}=await pending;
  assert.equal(result.structuredContent.status,'question');
  assert.deepEqual(kills,[]);
});
test('explicit wait uses an 1830-second process deadline and has ordinary terminal early return',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {pending,kills}=startWait(t,{seconds:1800});
  t.mock.timers.tick(1_829_999);assert.deepEqual(kills,[]);
  t.mock.timers.tick(1);
  const {result}=await pending;
  assert.equal(result.structuredContent.code,'cli_deadline');
  assert.deepEqual(kills,['SIGKILL']);
});
test('interruption aborts only the original wait; same-handle recovery remains an ordinary read',async t=>{
  const controller=new AbortController();
  const {pending,kills}=startWait(t,{seconds:1800,signal:controller.signal});
  controller.abort();
  const {result}=await pending;
  assert.deepEqual(kills,['SIGTERM']);
  assert.equal(result.structuredContent.code,'wait_interrupted');
  assert.equal(result.structuredContent.cancellation_requested,false);
  assert.equal(result.structuredContent.request_id,'req_transport_fixture');
  const handle='sg_inert_transport_fixture_handle';
  let recovered=0;
  await handleFrame({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'dalan_work_recover',
    arguments:{request_id:'req_transport_fixture',subagent_id:handle}}},{requesterWork:(name,args)=>{
    recovered++;
    assert.equal(name,'dalan_work_recover');
    assert.deepEqual(args,{request_id:'req_transport_fixture',subagent_id:handle});
    return {content:[{type:'text',text:'original fixture result'}]};
  }});
  assert.equal(recovered,1);
});
test('terminal owner receipt can return before the long deadline',async t=>{
  const {child,pending,kills}=startWait(t,{seconds:1800});
  child.stdout.emit('data','{"status":"finished","request_id":"req_transport_fixture","report_result":"exact fixture"}\n');
  child.emit('close',0,null);
  assert.equal((await pending).result.structuredContent.report_result,'exact fixture');
  assert.deepEqual(kills,[]);
});

test('a different requester instance recovers the exact durable job after the first wait disconnects',async t=>{
  const store=new Store(':memory:');t.after(()=>store.db.close());
  const request_id='req_transport_fixture', owner='synthetic-owner-only';
  const activity=[];
  const open=()=>createRequesterWorkRoute({
    credential:()=>owner,
    async call(url,{method,token,payload}){
      const route=new URL(url,'http://fixture.invalid');
      activity.push(method+' '+route.pathname);
      if(route.pathname==='/subagent')return store.subagentHistory(route.searchParams.get('id'),token);
      if(route.pathname==='/submit'){
        const a=payload.assignment;
        // Real immutable Store row; only the socket/admin transport is inert.
        return store.submit(a,{mode:'none'},null,token,false,null,'normal',null,a,null,undefined,'none','none',
          null,null,payload.command_key,null,null,null,null,null,null,null,false,{id:payload.subagent_id});
      }
      if(route.pathname==='/get'){
        const key=route.searchParams.get('id');store.owner(key,token);
        const link=store.db.prepare('SELECT subagent_id FROM continuing_subagent_jobs WHERE request_id=?').get(key);
        return {...store.get(key),...link,owner_report_exact:true};
      }
      throw Error('unexpected owner mutation');
    }
  });
  const frame=(seq,name,args,requesterWork)=>handleFrame({jsonrpc:'2.0',id:seq,method:'tools/call',
    params:{name,arguments:args}},{requesterWork});
  const a={request_id,schema_version:1,brief:'Read one inert fixture.',inputs:[],expected_output:'One observation.',execution_scope:'read-only'};
  const first=open();
  const offered=await frame(1,'dalan_work_offer',{assignment:a,execution:'none'},first);
  const subagent_id=offered.result.structuredContent.subagent_id;
  assert.match(subagent_id,/^sg_/);
  const stop=new AbortController(), wait=startWait(t,{seconds:1800,signal:stop.signal});
  stop.abort();
  assert.deepEqual(wait.kills,['SIGTERM']);
  const interrupted=(await wait.pending).result.structuredContent;
  assert.equal(interrupted.code,'wait_interrupted');assert.equal(interrupted.cancellation_requested,false);
  assert.equal(store.get(request_id).status,'queued');
  assert.equal(store.get(request_id).cancelled_at,null);
  const next=open();
  assert.notEqual(next,first);
  const pending=await frame(2,'dalan_work_recover',{request_id,subagent_id},next);
  assert.equal(pending.result.structuredContent.status,'queued');
  const grant=store.claim(request_id,'fixture-worker');
  const original='Original observation ☕\r\n  end\n';
  const receipt=store.finish(request_id,grant.claim_id,'completed','finished',original);
  const recovered=await frame(3,'dalan_work_recover',{request_id,subagent_id},next);
  const result=recovered.result.structuredContent;
  assert.equal(result.subagent_id,subagent_id);assert.equal(result.request_id,request_id);
  assert.equal(result.report.receipt_id,receipt.receipt_id);
  const digest=x=>createHash('sha256').update(x,'utf8').digest('hex');
  assert.equal(digest(result.report.result),digest(original));
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM assignments').get().n,1);
  assert.deepEqual(activity,['GET /subagent','POST /submit','GET /get','GET /get']);
});
