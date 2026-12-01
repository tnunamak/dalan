import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs, {readFileSync} from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import {createHash, randomUUID} from 'node:crypto';

// The CLI entry point has side effects on load; evaluate only its transport
// and long-poll helpers with a local fake request object and no socket/service.
const source=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
function fakeSocket(io=fs) {
  const req=new EventEmitter();
  let respond, timer, deadline;
  req.end=()=>{};
  req.destroy=error=>req.emit('error',error);
  req.setTimeout=(ms,expire)=>{timer={ms,expire};};
  const requestSource=source.slice(source.indexOf('\nfunction request('),source.indexOf('\nfunction download('));
  const waitSource=source.slice(source.indexOf('\nasync function waitForAssignment('),source.indexOf('\n// Records which request owns each artifact'));
  const downloadSource=source.slice(source.indexOf('\nfunction download('),source.indexOf('\nconst artifactIdPattern='));
  let writes=0;
  const helpers=runInNewContext(requestSource+waitSource+downloadSource+'\n({request,waitForAssignment,download})',{
    socket:'/tmp/synthetic-admin.sock',
    http:{request:(_options,response)=>{respond=response;return req;}},
    adminSocketPathError:()=>null, bridgeNotRunning:error=>error,
    receipt:()=>({token:'fixture-only'}), Buffer, createHash,
    artifactIdPattern:/^art_[-\w]{8,128}$/, path, randomUUID,
    fs:{...io,writeFileSync(...args){writes+=1;io.writeFileSync(...args);}},
    setTimeout:(expire,ms)=>{deadline={expire,ms};}, clearTimeout:()=>{},
  });
  return {...helpers, writes:()=>writes, timer:()=>timer, deadline:()=>deadline, reply(body,{status=200,raw=false,headers={}}={}) {
    const res=new EventEmitter();
    res.statusCode=status;
    res.headers=headers;
    respond(res);
    if(!raw||body)res.emit('data',raw?body:JSON.stringify(body));
    res.emit('end');
  }};
}

test('ordinary admin requests time out on a stalled fake socket by default',async()=>{
  const fake=fakeSocket();
  const pending=fake.request('/status');
  assert.equal(fake.timer()?.ms,30000);
  fake.timer().expire();
  await assert.rejects(pending,{code:'ETIMEDOUT',kind:'transport'});
});

test('assignment wait opts out of the default timeout and resolves only on response',async()=>{
  const fake=fakeSocket();
  const pending=fake.waitForAssignment('fixture',null);
  let received=false;
  pending.then(()=>{received=true;});
  await Promise.resolve();
  assert.equal(fake.timer(),undefined);
  assert.equal(received,false);
  fake.reply({status:'finished'});
  assert.equal((await pending).status,'finished');
});

test('download with an empty or non-JSON 502 rejects without output',async()=>{
  for(const body of ['', 'synthetic upstream detail']){
    const fake=fakeSocket();
    const pending=fake.download('art_fixture_123','unused',{});
    const rejected=assert.rejects(pending,/HTTP 502/);
    assert.doesNotThrow(()=>fake.reply(body,{status:502,raw:true}));
    await rejected;
    assert.equal(fake.writes(),0);
  }
});

test('explicit positive admin timeout is preserved',async()=>{
  const fake=fakeSocket();
  const pending=fake.request('/status','GET',null,{},15);
  assert.equal(fake.timer()?.ms,15);
  fake.timer().expire();
  await assert.rejects(pending,{code:'ETIMEDOUT',kind:'transport'});
});

test('a legacy refill poll leaves finished results untouched when non-consuming reads are unverified',async()=>{
  const calls=[];
  const request=async route=>{
    calls.push(route);
    if(route==='/owner-states') throw Object.assign(new Error('unsupported'),{http_status:404});
    if(route==='/status') return {paused:false};
    if(route.startsWith('/get?')) return {status:'finished'}; // Old servers may consume even with a peek query.
    assert.fail('unexpected route '+route);
  };
  const excerpt=source.slice(source.indexOf('\nconst transient='),source.indexOf('\n// A peek at the owner'));
  const poll=runInNewContext(excerpt+'\nownerStates',{request});
  const legacy={on:false};
  const result=await poll([{id:'fixture',token:'fixture-only'}],legacy);
  assert.deepEqual(JSON.parse(JSON.stringify(result.states)),[{request_id:'fixture',error:'unreadable'}]);
  assert.deepEqual(calls,['/owner-states','/status']);
  await poll([{id:'fixture',token:'fixture-only'}],legacy);
  assert.deepEqual(calls,['/owner-states','/status','/owner-states','/status']);
});

function scratch(t) {
  const dir=fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)),'.dot-worker-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

test('download rejects an exclusive output collision without replacing the file',async t=>{
  const dir=scratch(t), output=path.join(dir,'existing');
  fs.writeFileSync(output,'original');
  const fake=fakeSocket(), bytes=Buffer.from('fixture bytes');
  const pending=fake.download('art_fixture_123',output,{});
  const rejected=assert.rejects(pending,{code:'EEXIST'});
  const headers={'x-artifact-sha256':createHash('sha256').update(bytes).digest('hex')};
  assert.doesNotThrow(()=>fake.reply(bytes,{raw:true,headers}));
  await rejected;
  assert.equal(fs.readFileSync(output,'utf8'),'original');
  assert.deepEqual(fs.readdirSync(dir),['existing']);
});

test('artifact download has an absolute deadline and discards oversized responses',async t=>{
  const dir=scratch(t), output=path.join(dir,'output');
  const stalled=fakeSocket();
  const pending=stalled.download('art_fixture_123',output,{});
  assert.equal(stalled.deadline()?.ms,30000);
  stalled.deadline().expire();
  await assert.rejects(pending,/timed out/);
  const oversized=fakeSocket(), bytes=Buffer.from('fixture bytes');
  const rejected=assert.rejects(oversized.download('art_fixture_123',output,{}),/too large/);
  oversized.reply(bytes,{raw:true,headers:{'content-length':String(64*1024*1024+1),'x-artifact-sha256':createHash('sha256').update(bytes).digest('hex')}});
  await rejected;
  assert.deepEqual(fs.readdirSync(dir),[]);
});

function receiptHelpers(dir,io=fs) {
  const receiptSource=source.slice(source.indexOf('\nfunction receiptPath('),source.indexOf('\nfunction operator('));
  const producerSource=source.slice(source.indexOf('\nfunction producerReceipts('),source.indexOf('\n// A failure worth retrying'));
  return runInNewContext(receiptSource+producerSource+'\n({receipt,receiptPath,writeReceipt,producerReceipts})',{
    fs:io, path, createHash, randomUUID, receipts:dir, process, cli:'dalan',
  });
}

test('new job receipt becomes visible only after its complete write',t=>{
  const dir=scratch(t), id='fixture_1';
  let visibleDuringWrite;
  const io={...fs};
  for(const write of ['writeSync','writeFileSync']) io[write]=(...args)=>{
    visibleDuringWrite=fs.existsSync(helpers.receiptPath(id));
    return fs[write](...args);
  };
  const helpers=receiptHelpers(dir,io);
  assert.equal(helpers.writeReceipt(id,'fixture-only',{},'none').request_id,id);
  assert.equal(visibleDuringWrite,false);
  assert.deepEqual(fs.readdirSync(dir),[path.basename(helpers.receiptPath(id))]);
});

test('owner receipt lookup rejects a file with public permissions',t=>{
  const helpers=receiptHelpers(scratch(t)), id='fixture_1';
  helpers.writeReceipt(id,'fixture-only',{},'none');
  fs.chmodSync(helpers.receiptPath(id),0o644);
  assert.throws(()=>helpers.receipt(id),/private|0600/);
});

test('producer receipt lookup sees replacements and deletions',t=>{
  const helpers=receiptHelpers(scratch(t)), id='fixture_1', cache=new Map();
  helpers.writeReceipt(id,'first',{},'none');
  assert.equal(helpers.producerReceipts(null,cache)[0].token,'first');
  fs.unlinkSync(helpers.receiptPath(id));
  helpers.writeReceipt(id,'second',{},'none');
  assert.equal(helpers.producerReceipts(null,cache)[0].token,'second');
  fs.unlinkSync(helpers.receiptPath(id));
  assert.equal(helpers.producerReceipts(null,cache).length,0);
});

test('submit reports a missing file option value before reading a path',()=>{
  const cli=fileURLToPath(new URL('../bin/dot-worker.mjs',import.meta.url));
  const out=spawnSync(process.execPath,[cli,'submit','--file','--json'],{encoding:'utf8',timeout:3000});
  assert.match(out.stderr,/--file requires a value/);
});

test('wait rejects arguments from the other wait mode before contacting the bridge',t=>{
  const home=scratch(t), env={...process.env,HOME:home,DALAN_HOME:home};
  const cli=fileURLToPath(new URL('../bin/dot-worker.mjs',import.meta.url));
  for(const [args,error] of [
    [['fixture_1','--max-queued','1'],/--max-queued.*--drained/],
    [['fixture_1','--drained','--producer-thread','!'],/--drained.*request ID/],
  ]) {
    const out=spawnSync(process.execPath,[cli,'wait',...args],{env,encoding:'utf8',timeout:3000});
    assert.match(out.stderr,error);
  }
});

test('drain wait keeps its elapsed budget when the wall clock jumps forward',async()=>{
  let wall=0, elapsed=0, polls=0;
  class Clock extends Date { static now(){return wall;} }
  const excerpt=source.slice(source.indexOf('\nasync function waitDrained('),source.indexOf('\nasync function main('));
  const wait=runInNewContext(excerpt+'\nwaitDrained',{
    producerId:()=> 'fixture', option:flag=>flag==='--timeout'?'1':null,
    process:{pid:42,env:{DOT_DRAINED_INTERVAL_MS:'10'},once(){}},
    fs:{mkdirSync(){}}, drainedDir:'unused', drainedPidfile:()=> 'unused',
    takeSlot:()=>null, liveWaiter:()=>false, randomBytes:()=>Buffer.alloc(8), Date:Clock,
    performance:{now:()=>elapsed},
    setTimeout:(resume,ms)=>{elapsed+=ms;resume();},
    producerReceipts:()=>[], terminal:new Set(),
    ownerStates:async()=>{polls++;wall+=10000;return {states:[]};},
    decideDrained:()=>polls===2?{status:'drained'}:null,
  });
  assert.equal((await wait()).status,'drained');
});
