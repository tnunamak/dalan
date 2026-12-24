#!/usr/bin/env node
// W2b-22 (v3:387): "A disconnected waiter stops observing." A real bridge service is started; a client opens /wait over the
// owner socket and its socket is destroyed. The waiter is released (the status count returns to zero, for the first waiter and for
// a second waiter on the same job), the service writes nothing to the dead response (no stream or socket error is logged, and it
// still answers), and the job itself is NOT cancelled: it is still queued and its owner reads it unchanged.
import assert from 'node:assert/strict';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {test} from 'node:test';

const repo=resolve(new URL('..',import.meta.url).pathname),home=await mkdtemp(join(tmpdir(),'dalan-w2b-waiter-'));
// No agent-session variable may leak in: the job must have no automatic route.
const clean=Object.fromEntries(Object.entries(process.env).filter(([k])=>!/^(CLAUDE|CODEX|T3|DALAN|DOT_)/.test(k)));
const env={...clean,HOME:home,DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_PORT:'0',NODE_ENV:'test'};
const socketPath=join(home,'.local/share/dalan/admin.sock');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// Wait on the state itself. A check that throws (the socket is not accepting yet) means not ready; only the deadline fails.
async function until(check,label,ms=30000) { for(const end=Date.now()+ms;Date.now()<end;) { try { if(await check()) return; } catch {} await sleep(25); } throw new Error(`timed out waiting for ${label}`); }
const call=(path,headers={})=>new Promise((resolveCall,reject)=>{
  const req=http.get({socketPath,path,headers},res=>{let out='';res.on('data',b=>out+=b);res.on('end',()=>resolveCall({status:res.statusCode,body:out}));});
  req.on('error',reject);
});
const waiterCount=async()=>JSON.parse((await call('/status')).body).owner_waiter_count;
function run(argv,input) { return new Promise(r=>{const c=spawn(argv[0],argv.slice(1),{cwd:repo,env,stdio:['pipe','pipe','pipe']});let stdout='',stderr='';c.stdout.on('data',b=>stdout+=b);c.stderr.on('data',b=>stderr+=b);c.on('close',code=>r({code,stdout,stderr}));c.stdin.end(input);}); }

let service,logs='',port;
const stopped=new Promise(r=>{ service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});service.once('close',r); });
service.stdout.on('data',b=>{logs+=b;port=Number(/MCP listening on [^:]+:(\d+)/.exec(logs)?.[1])||port;});
service.stderr.on('data',b=>logs+=b);
async function cleanup() { if(service.exitCode===null){service.kill('SIGTERM');await Promise.race([stopped,sleep(5000)]);if(service.exitCode===null)service.kill('SIGKILL');} await rm(home,{recursive:true,force:true}); }
process.on('exit',()=>{try{service.kill('SIGKILL');}catch{}});

test('a disconnected waiter is released, nothing is written to its dead socket, and the job is not cancelled',async()=>{
  try {
    await until(async()=>port&&existsSync(socketPath)&&(await call('/status')).status===200,'service ready (status answers)');
    const requestId=`req_${randomUUID()}`;
    const submitted=await run([process.execPath,'bin/dalan.mjs','submit','--consumer','owner-digest','--stdin','--json'],JSON.stringify({schema_version:1,request_id:requestId,brief:'waiter disconnect',inputs:[],expected_output:'one',execution_scope:'read-only'}));
    assert.equal(submitted.code,0,submitted.stderr);
    const receiptDir=join(home,'.local/share/dalan/receipts');
    const receipts=await Promise.all((await readdir(receiptDir)).filter(name=>name.endsWith('.json')).map(async f=>JSON.parse(await readFile(join(receiptDir,f),'utf8'))));
    const headers={'x-owner-capability':receipts.find(r=>r.request_id===requestId).token};
    const open=()=>{
      const req=http.get({socketPath,path:`/wait?id=${requestId}&timeout=60`,headers});
      const outcome={ended:false,data:false};
      req.on('response',res=>{outcome.status=res.statusCode;res.on('data',()=>{outcome.data=true;});res.on('end',()=>{outcome.ended=true;});});
      req.on('error',()=>{});
      return {req,outcome};
    };
    assert.equal(await waiterCount(),0);
    // First waiter (the registered one) and a second on the same job (the terminal-waiter path).
    const first=open();
    await until(async()=>(await waiterCount())===1,'first waiter attached');
    const second=open();
    await until(async()=>(await waiterCount())===2,'second waiter attached');
    first.req.destroy(); second.req.destroy();
    await until(async()=>(await waiterCount())===0,'both waiters released after the clients disconnected');
    // The job was only observed, never cancelled by the disconnect.
    const row=await call(`/get?id=${requestId}`,headers);
    assert.equal(row.status,200,row.body);
    assert.equal(JSON.parse(row.body).status,'queued');
    assert.equal(first.outcome.data||second.outcome.data,false,'no bytes were delivered to a disconnected waiter');
    // A later wait attaches normally (the slot is free) and the service still answers.
    const third=open();
    await until(async()=>(await waiterCount())===1,'a new waiter attaches after the disconnect');
    third.req.destroy();
    await until(async()=>(await waiterCount())===0,'third waiter released');
    assert.doesNotMatch(logs,/ERR_STREAM|write after end|ECONNRESET|EPIPE|uncaught|inbound_error/i,'the service wrote nothing to a closed response');
    assert.equal(service.exitCode,null,'the service is still running');
  } finally { await cleanup(); }
});
