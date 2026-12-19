#!/usr/bin/env node
// sendWebhook must settle within a total deadline even when the receiver keeps the response open by trickling
// bytes (V02). The 10 s socket-inactivity timeout never fires for a receiver that sends one byte every 2 s, so
// one such subscriber used to hold the serialized delivery drain and starve every other subscriber.
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { timingSafeEqual } from 'node:crypto';
import dns from 'node:dns/promises';
import strictAssert from 'node:assert/strict';
import https from 'node:https';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.DOT_BRIDGE_ALLOW_PRIVATE_WEBHOOKS='1';
const {sendWebhook}=await import('../src/webhooks.mjs');
const assert=(x,m)=>{if(!x)throw new Error(m);};
const secret='whsec_'+Buffer.alloc(32,7).toString('base64');
const listen=server=>new Promise(resolve=>server.listen(0,'127.0.0.1',()=>resolve(server.address().port)));
const sockets=new Set(),track=server=>{server.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});return server;};

async function verifyUnusedEventBody() {
  const server=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const code=readFileSync(new URL('../src/webhooks.mjs',import.meta.url),'utf8').split('export const WEBHOOK_DEADLINE_MS')[1];
  function section(begin,end) {
    const start=server.indexOf(begin), stop=server.indexOf(end,start);
    strictAssert.ok(start>=0&&stop>start,'registered fixture must still reach the production branch');
    return server.slice(start,stop);
  }
  const eventCode=section('const sentAt=Date.now(),sentMono=performance.now();','\n            }\n          }\n        }\n      } catch(e)');
  const subscribeCode=section('async function subscribe(p,principal) {','\n// Errors written by Dalan');
  const fake=(statusCode)=>{
    let deadline,answer,requests=0,closed=0;
    const response=new EventEmitter();
    Object.assign(response,{statusCode});
    const transport={
      Agent:class {destroy(){closed++;}},
      request(_url,_options,callback){
        requests++;const req=new EventEmitter();
        req.end=()=>{answer=()=>callback(response);};req.destroy=err=>req.emit('error',err);return req;
      },
    };
    const send=Function('http','https','destination','signature','setTimeout','clearTimeout','unqualifiedTls',
      'const WEBHOOK_DEADLINE_MS'+code.replace(/^export /gm,'')+'\nreturn sendWebhook;')(
      transport,transport,async()=>({url:new URL('https://fixture.invalid/'),hostname:'fixture.invalid'}),
      ()=> 'fixture-signature',fn=>{deadline=fn;return 1;},()=>{deadline=null;},new Set());
    return {send,async headers(){await new Promise(resolve=>setImmediate(resolve));answer();},
      body(text){response.emit('data',Buffer.from(text));response.emit('end');},
      expire:()=>deadline?.(),requests:()=>requests,closed:()=>closed};
  };
  function eventAttempt(f) {
    const records=[], traces=[], statuses=[], ack={};
    const invoke=Function('sendWebhook','sub','store','item','phaseTrace','ackLedger','ack','log',
      'return async()=>{let positiveAckObserved=false,ackDurablyRecorded=false,state,reason;\n'+eventCode+
      '\nreturn {state,reason,ackDurablyRecorded};};')(
      f.send,{url:'https://fixture.invalid/',id:'sub_fixture',worker:'dot'},
      {subscriptionSecret:()=> 'fixture',eventResult:(_id,status)=>statuses.push(status)},
      {id:'msg_fixture',body:'{}'}, {wake:entry=>traces.push(entry)},
      {record:value=>records.push(value)},ack,()=>{});
    return {attempt:invoke(),records,traces,statuses,ack};
  }
  const event=fake(202);
  const delivered=eventAttempt(event);
  const observed=delivered.attempt.then(value=>value,error=>({error:error.message}));
  await event.headers();
  event.expire();
  strictAssert.deepEqual(await observed,{state:'delivered',reason:'',ackDurablyRecorded:true});
  strictAssert.deepEqual(delivered.records,[delivered.ack]);
  strictAssert.deepEqual(delivered.statuses,[202]);
  strictAssert.equal(delivered.traces[0].state,'delivered');
  strictAssert.equal(event.requests(),1);
  strictAssert.equal(event.closed(),1);

  const unavailable=fake(503), failed=eventAttempt(unavailable);
  await unavailable.headers();
  strictAssert.equal(unavailable.closed(),0,'ordinary failure still waits for the response body');
  unavailable.body('try later');
  strictAssert.deepEqual(await failed.attempt,{state:'failed',reason:'HTTP 503',ackDurablyRecorded:false});
  strictAssert.deepEqual(failed.records,[]);
  strictAssert.deepEqual(failed.statuses,[503]);
  strictAssert.equal(failed.traces[0].state,'failed');

  const challenge=fake(200), verified=[], challengeBytes=Buffer.alloc(24,1);
  const subscribe=Function('sendWebhook','validEventParams','str','validSecret','subId','randomBytes','randomUUID',
    'workerWakeBodyRefusal','timingSafeEqual','WEBHOOK_TRANSPORT_UNSUPPORTED','log','store',subscribeCode+'\nreturn subscribe;')(
    challenge.send,()=>true,value=>value,()=>true,()=> 'sub_fixture',()=>challengeBytes,()=> 'fixture',
    ()=>null,timingSafeEqual,'fixture_unsupported',()=>{},{subscribe:(...args)=>verified.push(args)});
  const registration=subscribe({delivery:{url:'https://fixture.invalid/',secret:'fixture'}},{subject:'fixture',worker:'dot'});
  await challenge.headers();
  strictAssert.equal(challenge.closed(),0,'verification must not accept headers before reading the challenge');
  strictAssert.deepEqual(verified,[]);
  challenge.body(JSON.stringify({challenge:challengeBytes.toString('base64url')}));
  strictAssert.equal((await registration).id,'sub_fixture');
  strictAssert.equal(verified.length,1);
}
await verifyUnusedEventBody();

const trickle=track(http.createServer((req,res)=>{req.resume();res.writeHead(200,{'content-type':'text/plain'});const t=setInterval(()=>res.write('x'),100);res.on('close',()=>clearInterval(t));}));
const idempotencyKeys=[];
const normal=track(http.createServer((req,res)=>{idempotencyKeys.push(req.headers['idempotency-key']);req.resume();res.writeHead(200,{'content-type':'application/json'});res.end('{"ok":true}');}));
const aborted=track(http.createServer((req,res)=>{req.resume();res.writeHead(200,{'content-length':'100'});res.write('abc');setTimeout(()=>res.destroy(),30);}));
try {
 const trickleUrl=`http://127.0.0.1:${await listen(trickle)}/hook`,normalUrl=`http://127.0.0.1:${await listen(normal)}/hook`;
 const outcome=await Promise.race([
  sendWebhook(trickleUrl,secret,'msg_1','sub_1','{}',{deadlineMs:700}).then(r=>({settled:'resolved',r}),e=>({settled:'rejected',e})),
  new Promise(resolve=>setTimeout(()=>resolve({settled:'never'}),10000).unref()),
 ]);
 assert(outcome.settled==='rejected',`trickling receiver: expected rejection at the deadline, got ${outcome.settled}`);
 assert(outcome.e.message==='timeout',`trickling receiver: expected timeout, got ${outcome.e.message}`);
 const ok=await sendWebhook(normalUrl,secret,'msg_2','sub_2','{}',{deadlineMs:700});
 assert(ok.status===200&&ok.body==='{"ok":true}','normal receiver must still resolve with status and body');
 const retry=await sendWebhook(normalUrl,secret,'msg_2','sub_2','{}',{deadlineMs:700});
 assert(retry.status===200&&idempotencyKeys[0]==='msg_2'&&idempotencyKeys[1]===idempotencyKeys[0],
   'receiver acceptance followed by a lost ACK must reuse the event id as its idempotency key');
 const abortedUrl=`http://127.0.0.1:${await listen(aborted)}/hook`;
 const interrupted=await Promise.race([
  sendWebhook(abortedUrl,secret,'msg_3','sub_3','{}',{deadlineMs:700}).then(()=>({settled:'resolved'}),e=>({settled:'rejected',e})),
  new Promise(resolve=>setTimeout(()=>resolve({settled:'never'}),3000).unref()),
 ]);
 assert(interrupted.settled==='rejected',`aborted response: expected rejection at the deadline, got ${interrupted.settled}`);
 assert(interrupted.e.message==='timeout','aborted response must settle even after the request is destroyed');
 const lookup=dns.lookup;
 try {
  dns.lookup=()=>new Promise(()=>{});
  const stalled=await Promise.race([
   sendWebhook('http://stalled.invalid/hook',secret,'msg_4','sub_4','{}',{deadlineMs:100}).then(()=>({settled:'resolved'}),e=>({settled:'rejected',e})),
   new Promise(resolve=>setTimeout(()=>resolve({settled:'never'}),1000).unref()),
  ]);
  assert(stalled.settled==='rejected'&&stalled.e.message==='timeout','stalled DNS lookup must reach the deadline');
 } finally {dns.lookup=lookup;}
 // Every transport proof stays on loopback; the production resolver is never called for these names.
 const dir=mkdtempSync(join(tmpdir(),'dalan-webhook-tls-'));
 const keyPath=join(dir,'key.pem'), certPath=join(dir,'cert.pem');
 const goodName='approved.example.test', wrongName='different.example.test';
 const previousLookup=dns.lookup;
 const previousEnv=Object.fromEntries(['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy','DALAN_ALLOW_PRIVATE_WEBHOOKS','DOT_BRIDGE_ALLOW_PRIVATE_WEBHOOKS'].map(k=>[k,process.env[k]]));
 const seen=[];
 let redirectServer, tlsServer, restoreProxy;
 try {
  let targetHits=0;
  redirectServer=track(http.createServer((req,res)=>{
   req.resume();
   if(req.url==='/redirect') {
    res.writeHead(307,{location:'/unexpected-target'}); res.end();
   } else { targetHits++; res.writeHead(200); res.end(); }
  }));
  const redirectPort=await listen(redirectServer);
  const redirect=await sendWebhook('http://127.0.0.1:'+redirectPort+'/redirect',secret,'msg_redirect','sub_1','{}');
  strictAssert.equal(redirect.status,307);
  strictAssert.equal(targetHits,0,'a redirect must not trigger another request');
  console.log('PASS 307 returns the original status without redirecting');

  execFileSync('openssl',['req','-config','/dev/null','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256','-nodes',
   '-days','2','-subj','/CN='+goodName,'-addext','subjectAltName=DNS:'+goodName,'-keyout',keyPath,'-out',certPath],{stdio:'pipe'});
  const cert=readFileSync(certPath);
  tlsServer=track(https.createServer({key:readFileSync(keyPath),cert},(req,res)=>{
   seen.push({host:req.headers.host,sni:req.socket.servername,local:req.socket.localAddress});
   req.resume(); res.writeHead(200); res.end('{}');
  }));
  const tlsPort=await listen(tlsServer);
  const lookupNames=[];
  dns.lookup=async (hostname,options)=>{
   strictAssert.ok([goodName,wrongName].includes(hostname),'only the approved fixture names may be resolved');
   strictAssert.deepEqual(options,{all:true});
   lookupNames.push(hostname);
   return [{address:'127.0.0.1',family:4}];
  };
  const call=(name,id)=>sendWebhook('https://'+name+':'+tlsPort+'/hook',secret,id,'sub_1','{}',{testOnlyCa:cert,deadlineMs:1800});
  strictAssert.equal((await call(goodName,'msg_tls')).status,200);
  strictAssert.deepEqual(lookupNames,[goodName],'the socket must not resolve the destination again');
  strictAssert.deepEqual(seen,[{host:goodName+':'+tlsPort,sni:goodName,local:'127.0.0.1'}]);
  await strictAssert.rejects(call(wrongName,'msg_wrong_tls'),{code:'WEBHOOK_TRANSPORT_UNSUPPORTED'});
  strictAssert.equal(seen.length,1,'TLS identity failure prevents the HTTP request');
  console.log('PASS vetted address is used once, Host and SNI are bound, wrong TLS identity is refused');

  for(const k of ['http_proxy','https_proxy','all_proxy','no_proxy']) delete process.env[k];
  for(const k of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY']) process.env[k]='http://127.0.0.1:1';
  process.env.NO_PROXY='';
  // On Node releases with the built-in feature, actively enable it for the global agents:
  // setting the variables alone would not prove isolation from a configured global proxy.
  if(typeof http.setGlobalProxyFromEnv==='function') restoreProxy=http.setGlobalProxyFromEnv();
  strictAssert.equal((await call(goodName,'msg_proxy')).status,200);
  strictAssert.equal(seen.length,2);
  strictAssert.deepEqual(lookupNames,[goodName,wrongName,goodName]);
  console.log('PASS dead proxy settings do not change the direct route');

  delete process.env.DALAN_ALLOW_PRIVATE_WEBHOOKS;
  delete process.env.DOT_BRIDGE_ALLOW_PRIVATE_WEBHOOKS;
  await strictAssert.rejects(call(goodName,'msg_unsupported'),{message:'non-public callback address'});
  strictAssert.equal(seen.length,2,'a rejected egress decision cannot start delivery');
  console.log('PASS a non-public address is refused (retryable) and sends nothing');
 } finally {
  restoreProxy?.();
  dns.lookup=previousLookup;
  for(const [k,v] of Object.entries(previousEnv)) {
   if(v===undefined) delete process.env[k]; else process.env[k]=v;
  }
  redirectServer?.close();
  tlsServer?.close();
  rmSync(dir,{force:true,recursive:true});
 }
 console.log('PASS sendWebhook enforces a total deadline');
} finally { for(const s of sockets) s.destroy(); trickle.close(); normal.close(); aborted.close(); }
