import assert from 'node:assert/strict';
import net from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import * as ports from './test-support/port.mjs';
const {fixtureListening,listenFixtureLoopback,reservedPort}=ports;

async function listen(server, port) {
  const ready = once(server, 'listening');
  server.listen(port, '127.0.0.1');
  await ready;
}

test('retry an occupied actual bind without first making a disposable probe listener', async t => {
  const blocker = net.createServer(), contender = net.createServer();
  t.after(async () => {
    for (const server of [contender, blocker]) if (server.listening)
      await new Promise(resolve => server.close(resolve));
  });
  // The first randomly chosen candidate must be the already bound port.
  // All tracing captures only this private fixture's calls to listen().
  t.mock.method(Math,'random',() => 0);
  const occupied = await reservedPort({start: async port => await listen(blocker, port)});
  const attempted = [], calls = [];
  const original = net.Server.prototype.listen;
  t.mock.method(net.Server.prototype, 'listen', function (port, ...args) {
    calls.push(port);
    return original.call(this,port,...args);
  });
  const found = await reservedPort({low:occupied.port,attempts:20,start:async port => {
    attempted.push(port);
    await listen(contender, port);
  }});
  assert.equal(attempted[0],occupied.port,'the real bind reaches the planted conflict');
  assert.equal(attempted.at(-1),found.port,'the final real bind supplies the port');
  assert.notEqual(found.port,occupied.port);
  assert.deepEqual(calls,attempted,'no separate bind-close probe');
  assert.equal(contender.address().port,found.port);
});


test('accept the actual port-zero banner, retry only the exact pre-ready bind failure', async t=>{
  const blocker=net.createServer(), occupied=await listenFixtureLoopback(blocker);
  t.after(()=>new Promise(resolve=>blocker.close(resolve)));
  const child=(code,...args)=>{
    const proc=spawn(process.execPath,['-e',code,...args],{stdio:['ignore','pipe','pipe']});
    const done=once(proc,'close');
    t.after(async()=>{if(proc.exitCode===null&&proc.signalCode===null)proc.kill('SIGKILL');await done;});
    return proc;
  };
  const listener=`const s=require('node:net').createServer();s.listen(+process.argv[1],'127.0.0.1',
    ()=>console.log('MCP listening on 127.0.0.1:'+s.address().port));`;
  await assert.rejects(fixtureListening(child(listener,String(occupied)),{port:occupied}),{code:'EADDRINUSE'});
  await assert.rejects(fixtureListening(child("console.error('Previous diagnostic EADDRINUSE');process.exitCode=1;"),{port:occupied}),
    error=>error.code!=='EADDRINUSE'&&/Previous diagnostic/.test(error.message));
  const wrongPort=occupied===65535?occupied-1:occupied+1;
  await assert.rejects(fixtureListening(child(listener,String(occupied)),{port:wrongPort}),
    error=>error.code!=='EADDRINUSE'&&/EADDRINUSE/.test(error.message));
  const proc=child(listener,'0');
  const actual=await fixtureListening(proc);
  const rival=net.createServer();
  await assert.rejects(listen(rival,actual),{code:'EADDRINUSE'});
});

test('a mismatched listening banner kills and detaches only its fake child before rejecting',async()=>{
  const {EventEmitter}=await import('node:events');
  const child=new EventEmitter();
  child.stdout=new EventEmitter();
  child.stderr=new EventEmitter();
  child.exitCode=child.signalCode=null;
  const killed=[];
  const ignored=()=>{};
  child.stdout.on('data',ignored);
  child.kill=signal=>{killed.push(signal);return true;};
  const started=fixtureListening(child,{port:22000});
  child.stdout.emit('data','MCP listening on 127.0.0.1:22001\n');
  await assert.rejects(started,/fixture bound 22001, expected 22000/);
  assert.deepEqual(killed,['SIGKILL']);
  assert.deepEqual(child.stdout.listeners('data'),[ignored]);
  assert.equal(child.stderr.listenerCount('data'),0);
});

test('bounded fixed-issuer retries spread across the candidate range with no repeat',async t=>{
  t.mock.method(Math,'random',()=>0);
  const tried=[];
  const limit=5;
  const result=await reservedPort({attempts:limit,start:async port=>{
    tried.push(port);
    if(tried.length<limit)throw Object.assign(Error('synthetic bind collision'),{code:'EADDRINUSE'});
    return 'ready';
  }});
  assert.equal(result.value,'ready');
  assert.equal(result.port,tried.at(-1));
  assert.equal(new Set(tried).size,limit);
  assert.ok(Math.max(...tried)-Math.min(...tried)>limit*4,'retries are not a walk along the occupied block');
});
