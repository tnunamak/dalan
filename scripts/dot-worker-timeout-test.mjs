import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import fs, {readFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {runInNewContext} from 'node:vm';
import {createHash, randomUUID} from 'node:crypto';

// The CLI entry point has side effects on load; evaluate only its transport
// and long-poll helpers with a local fake request object and no socket/service.
const source=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
function fakeSocket(writeFileSync=()=>{}) {
  const req=new EventEmitter();
  let respond, timer;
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
    artifactIdPattern:/^art_[-\w]{8,128}$/, fs:{writeFileSync(...args){writes+=1;writeFileSync(...args);}},
  });
  return {...helpers, writes:()=>writes, timer:()=>timer, reply(body,{status=200,raw=false,headers={}, aborted=false}={}) {
    const res=new EventEmitter();
    res.statusCode=status;
    res.headers=headers;
    respond(res);
    if(!raw||body)res.emit('data',Buffer.from(raw?body:JSON.stringify(body)));
    if(aborted) {
      res.emit('aborted');
      res.emit('error',new Error('connection reset'));
    } else res.emit('end');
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
  assert.deepEqual(calls,['/owner-states','/status','/status']);
});

test('download rejects an exclusive output collision without throwing from response end',async()=>{
  const collision=Object.assign(new Error('already exists'),{code:'EEXIST'});
  let written;
  const fake=fakeSocket((...args)=>{written=args;throw collision;});
  const bytes=Buffer.from('fixture bytes');
  const pending=fake.download('art_fixture_123','existing',{});
  const rejected=assert.rejects(pending,{code:'EEXIST'});
  const headers={'x-artifact-sha256':createHash('sha256').update(bytes).digest('hex')};
  assert.doesNotThrow(()=>fake.reply(bytes,{raw:true,headers}));
  await rejected;
  assert.equal(fake.writes(),1);
  assert.equal(written[0],'existing');
  assert.equal(written[1].toString(),'fixture bytes');
  assert.equal(written[2].flag,'wx');
  assert.equal(written[2].mode,0o600);
});

test('an interrupted artifact response rejects without throwing or creating an output file',async()=>{
  const fake=fakeSocket();
  const pending=fake.download('art_fixture_123','unused',{});
  const rejected=assert.rejects(pending,/abort|connection reset/i);
  assert.doesNotThrow(()=>fake.reply('partial bytes',{raw:true,aborted:true}));
  await rejected;
  assert.equal(fake.writes(),0);
});

test('download keeps a complete error message in the bounded response prefix',async()=>{
  const fake=fakeSocket();
  const pending=fake.download('art_fixture_123','unused',{});
  const rejected=assert.rejects(pending,/fixture detail/);
  fake.reply('{"error":"fixture detail"}'+' '.repeat(9000),{status:502,raw:true});
  await rejected;
  assert.equal(fake.writes(),0);
});

test('a failed receipt write leaves its final path absent and can be retried',t=>{
  const receipts=fs.mkdtempSync(path.join(os.tmpdir(),'dalan-receipt-'));
  t.after(()=>fs.rmSync(receipts,{recursive:true,force:true}));
  function partialWrite(fd, data, ...options) {
    fs.writeSync(fd,data.slice(0,8),...options);
    throw Object.assign(new Error('fixture disk full'),{code:'ENOSPC'});
  }
  const io={...fs,writeSync:partialWrite,writeFileSync:partialWrite};
  const receiptSource=source.slice(source.indexOf('function receiptPath('),source.indexOf('function operator('));
  const {receiptPath,writeReceipt}=runInNewContext(receiptSource+'\n({receiptPath,writeReceipt})',{
    fs:io,receipts,path,createHash,randomUUID,process,
  });
  const id='req_disk_full';
  assert.throws(()=>writeReceipt(id,'fixture-token','{}','none'),{code:'ENOSPC'});
  assert.equal(fs.existsSync(receiptPath(id)),false);
  assert.deepEqual(fs.readdirSync(receipts),[]);
  Object.assign(io,{writeSync:fs.writeSync,writeFileSync:fs.writeFileSync});
  assert.equal(writeReceipt(id,'fixture-token','{}','none').token,'fixture-token');
  assert.equal(writeReceipt(id,'other-token','{}','none').token,'fixture-token');
});
