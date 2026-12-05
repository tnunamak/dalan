import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {EventEmitter} from 'node:events';
import {syncBuiltinESMExports} from 'node:module';
import {test} from 'node:test';
import {handleFrame} from './mcp-stdio.mjs';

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

test('two exact owner waits keep their job identity across timeout and interruption',async t=>{
  const waits=new Map(), prior=childProcess.spawn;
  childProcess.spawn=(_file,args)=>{
    const child=new EventEmitter();
    child.stdin=new EventEmitter();child.stdin.end=()=>{};
    child.stdout=new EventEmitter();child.stderr=new EventEmitter();
    child.kill=s=>{child.emit('close',null,s);return true;};
    assert.equal(args[1],'wait');
    waits.set(args[2],child);
    return child;
  };
  syncBuiltinESMExports();
  t.after(()=>{childProcess.spawn=prior;syncBuiltinESMExports();});
  const wait=(id,key,signal)=>handleFrame({jsonrpc:'2.0',id:key,method:'tools/call',
    params:{name:'dalan_wait',arguments:{request_id:id,timeout_seconds:1}}},{signal});
  const a='req_first_fixture',b='req_other_fixture', abort=new AbortController();
  const pa=wait(a,1),pb=wait(b,2,abort.signal);
  waits.get(a).stdout.emit('data','{"status":"timeout"}\n');
  waits.get(a).emit('close',124,null);
  abort.abort();
  assert.deepEqual((await pa).result.structuredContent,{status:'timeout',request_id:a});
  const interrupted=(await pb).result.structuredContent;
  assert.equal(interrupted.request_id,b);assert.equal(interrupted.cancellation_requested,false);
  const after=wait(a,3);
  waits.get(a).stdout.emit('data','{"status":"question","blocker_text":"Pick one."}\n');
  waits.get(a).emit('close',3,null);
  assert.equal((await after).result.structuredContent.request_id,a);
  const wrong=wait(a,4);
  waits.get(a).stdout.emit('data',JSON.stringify({status:'finished',request_id:b,report_result:'must not escape'}));
  waits.get(a).emit('close',0,null);
  const wrongReply=(await wrong).result;
  assert.equal(wrongReply.isError,true);
  assert.equal(wrongReply.structuredContent.code,'wait_identity_mismatch');
  assert(!JSON.stringify(wrongReply).includes('must not escape'));
});
