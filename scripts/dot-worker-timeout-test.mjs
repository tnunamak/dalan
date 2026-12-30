import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {readFileSync} from 'node:fs';
import {runInNewContext} from 'node:vm';
import {createHash} from 'node:crypto';
import {waitThroughRestart} from '../src/admin-http-client.mjs';
import {adminRequestContext,requesterTransportFields,safeRequesterAdvice} from '../src/requester-advice.mjs';

// The CLI entry point has side effects on load; evaluate only its transport
// and long-poll helpers with a local fake request object and no socket/service.
const source=readFileSync(new URL('../bin/dot-worker.mjs',import.meta.url),'utf8');
function fakeSocket(writeFileSync=()=>{}, {supportMode=false}={}) {
  const req=new EventEmitter();
  let respond, timer; const deadlines=[];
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
    adminRequestContext,requesterTransportFields,safeRequesterAdvice, supportMode, waitThroughRestart, clearTimeout:()=>{},
    setTimeout:(expire,ms)=>{deadlines.push({ms,expire});return deadlines.length;},
    readerQuery:()=>'', warnAnonymousRead:()=>{}, receipt:()=>({token:'fixture-only'}), Buffer, createHash,
    artifactIdPattern:/^art_[-\w]{8,128}$/, fs:{writeFileSync(...args){writes+=1;writeFileSync(...args);}},
  });
  return {...helpers, writes:()=>writes, timer:()=>timer, deadlines, req, start(body,{status=200,raw=false,headers={}}={}) {
    const res=new EventEmitter();
    res.statusCode=status;
    res.headers=headers;
    respond(res);
    if(!raw||body)res.emit('data',raw?body:JSON.stringify(body));
    return res;
  }, reply(body,options={}) {
    const res=this.start(body,options);
    res.emit('end');
    return res;
  }};
}

test('owner-state reads share a single drained wall-clock deadline', async () => {
  const start = source.indexOf('async function ownerStates(');
  const end = source.indexOf('\n// A peek at the owner', start);
  assert.ok(start >= 0 && end > start);
  let clock = 0;
  const calls = [];
  const read = runInNewContext(source.slice(start,end) + '\nownerStates', {
    Date: { now: () => clock },
    performance: { now: () => clock },
    request(route, method, payload, _headers, timeout, wallDeadline) {
      calls.push([route, timeout, wallDeadline, payload.items.length]);
      clock += 600;
      return Promise.resolve({ states: [] });
    },
  });
  const rows = Array.from({ length: 1001 }, (_, index) => ({ id: 'fixture-' + index }));
  await assert.rejects(read(rows, { on: false }, 1000), { code: 'ETIMEDOUT' });
  assert.deepEqual(calls, [
    ['/owner-states', 1000, true, 500],
    ['/owner-states', 400, true, 500],
  ]);
});

test('owner inbox shares one deadline across pages and the legacy status fallback',async()=>{
  const start=source.indexOf('async function ownerStates(');
  const end=source.indexOf('\n// A peek at the owner',start);
  let now=0;
  const calls=[];
  const read=runInNewContext(source.slice(start,end)+'\nownerStates',{
    performance:{now:()=>now},
    request(route,_method,_payload,_headers,timeout,wallDeadline){
      calls.push([route,timeout,wallDeadline]);
      now+=12000;
      if(calls.length===2) throw Object.assign(new Error('unsupported'),{http_status:404});
      return Promise.resolve(route==='/status'?{paused:false}:{states:[]});
    },
  });
  const readResult=await read(Array.from({length:1001},(_,i)=>({id:String(i)})),{on:false});
  assert.equal(readResult.states.length,1001);
  assert.deepEqual(calls,[['/owner-states',30000,true],['/owner-states',18000,true],['/status',6000,true]]);
});

test('answer stdin preserves verbatim UTF-8 and rejects invalid, blank or oversized input',async()=>{
  const start=source.indexOf('async function readAnswerStdin(');
  const end=source.indexOf('\nasync function waitForAssignment(',start);
  assert.ok(start>=0&&end>start);
  const read=runInNewContext(source.slice(start,end)+'\nreadAnswerStdin',{Buffer,TextDecoder,MAX_ANSWER_BYTES:4096});
  const bytes=Buffer.from('\uFEFF  résumé\n  second line\n');
  assert.equal(await read([bytes.subarray(0,1),bytes.subarray(1,8),bytes.subarray(8)]),bytes.toString('utf8'));
  assert.equal((await read([Buffer.alloc(4096,65)])).length,4096);
  await assert.rejects(read([Buffer.alloc(4096,65),Buffer.from('x')]),/4096 UTF-8 byte limit/);
  await assert.rejects(read([Buffer.from([0xff])]),/valid UTF-8/);
  await assert.rejects(read([Buffer.from('  \n')]),/must not be blank/);
});

test('ordinary admin requests time out on a stalled fake socket by default',async()=>{
  const fake=fakeSocket();
  const pending=fake.request('/status');
  assert.equal(fake.timer()?.ms,30000);
  fake.timer().expire();
  await assert.rejects(pending,{code:'owner_response_unavailable',request_certainty:'not_sent',kind:'transport'});
});

test('support status timeout and socket failure report a generic error without the socket diagnostic',async()=>{
  const stalled=fakeSocket(undefined,{supportMode:true});
  const timedOut=assert.rejects(stalled.request('/status'),{message:'support status unavailable'});
  stalled.timer().expire();
  await timedOut;

  const fake=fakeSocket(undefined,{supportMode:true});
  const pending=fake.request('/status');
  assert.equal(fake.timer()?.ms,30000);
  const rejected=assert.rejects(pending,{message:'support status unavailable'});
  fake.req.emit('error',Object.assign(new Error('synthetic private socket location'),{code:'ECONNREFUSED',syscall:'connect'}));
  await rejected;
});

test('assignment wait has its own time plus 20 seconds instead of the default timeout, and resolves only on response',async()=>{
  const fake=fakeSocket();
  const pending=fake.waitForAssignment('fixture',null);
  let received=false;
  pending.then(()=>{received=true;});
  await Promise.resolve();
  assert.equal(fake.timer(),undefined);
  assert.deepEqual(fake.deadlines.map(row=>row.ms),[320000]);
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

test('download says by code that the file is not the sealed one, and passes no other code on',async()=>{
  for(const [code,local_code] of [['artifact_integrity_failure','artifact_integrity_failure'],['bridge_quiescing','bridge_quiescing'],['some_other_code',undefined]]){
    const fake=fakeSocket(),pending=fake.download('art_fixture_123','unused',{});
    fake.reply({code,error:'synthetic refusal'},{status:400});
    const error=await pending.then(()=>assert.fail('no file'),e=>e);
    assert.equal(error.message,'synthetic refusal');assert.equal(error.local_code,local_code);
  }
  const fake=fakeSocket(),pending=fake.download('art_fixture_123','unused',{});
  fake.reply(Buffer.from('other bytes'),{raw:true,headers:{'x-artifact-sha256':'0'.repeat(64)}});
  await assert.rejects(pending,{message:'artifact digest mismatch',local_code:'artifact_integrity_failure'});
  assert.equal(fake.writes(),0);
});

test('explicit positive admin timeout is preserved',async()=>{
  const fake=fakeSocket();
  const pending=fake.request('/status','GET',null,{},15);
  assert.equal(fake.timer()?.ms,15);
  fake.timer().expire();
  await assert.rejects(pending,{code:'owner_response_unavailable',request_certainty:'not_sent',kind:'transport'});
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
  const poll=runInNewContext(excerpt+'\nownerStates',{request,performance});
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

// A download that never settles is a hang, not a pass: bound every wait below.
const settleWithin=(pending,ms=200)=>Promise.race([pending,new Promise((_,reject)=>setTimeout(()=>reject(new Error('download did not settle')),ms))]);
const settlements=pending=>{let count=0;pending.then(()=>{count+=1;},()=>{count+=1;});return ()=>count;};

test('download response error or abort rejects once without output, 200 and non-200',async()=>{
  for(const status of [200,502]) for(const event of ['error','aborted']){
    const fake=fakeSocket();
    const pending=fake.download('art_fixture_123','unused',{});
    const settled=settlements(pending);
    const failure=Object.assign(new Error('synthetic stream failure'),{code:'ECONNRESET'});
    const res=fake.start(Buffer.from('partial'),{status,raw:true});
    assert.doesNotThrow(()=>res.emit(event,event==='error'?failure:undefined));
    await assert.rejects(settleWithin(pending),event==='error'?{code:'ECONNRESET',kind:'transport'}:{message:/aborted/,kind:'transport'});
    assert.doesNotThrow(()=>res.emit('end'));
    await Promise.resolve();
    assert.equal(settled(),1);
    assert.equal(fake.writes(),0);
    assert.equal(fake.timer()?.ms,0,'timeout cleared after settlement');
  }
});

test('stalled download stream times out once without output, 200 and non-200',async()=>{
  for(const status of [200,502]){
    const fake=fakeSocket();
    const pending=fake.download('art_fixture_123','unused',{});
    const settled=settlements(pending);
    const res=fake.start(Buffer.from('partial'),{status,raw:true});
    assert.equal(fake.timer()?.ms,30000);
    fake.timer().expire();
    await assert.rejects(settleWithin(pending),{code:'ETIMEDOUT',kind:'transport'});
    assert.doesNotThrow(()=>res.emit('end'));
    await Promise.resolve();
    assert.equal(settled(),1);
    assert.equal(fake.writes(),0);
    assert.equal(fake.timer()?.ms,0,'timeout cleared after settlement');
  }
});

test('successful download clears its timeout and ignores a later response error',async()=>{
  const fake=fakeSocket();
  const bytes=Buffer.from('fixture bytes');
  const pending=fake.download('art_fixture_123','out',{});
  const settled=settlements(pending);
  const headers={'x-artifact-sha256':createHash('sha256').update(bytes).digest('hex')};
  const res=fake.reply(bytes,{raw:true,headers});
  const result=await settleWithin(pending);
  assert.equal(result.bytes,bytes.length);
  assert.equal(fake.writes(),1);
  assert.equal(fake.timer()?.ms,0,'timeout cleared after success');
  assert.doesNotThrow(()=>res.emit('error',new Error('late synthetic failure')));
  await Promise.resolve();
  assert.equal(settled(),1);
  assert.equal(fake.writes(),1);
});
