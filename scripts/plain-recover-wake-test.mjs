// A woken turn that sent plain work reads it with dalan_work_recover and a request ID alone. The MCP route sends the stored
// consumer as the reader to the real bridge's /get, and the real Store records exactly one receipt for it, whatever the
// woken process's own environment says. Real Store and real bridge process.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {Store} from '../src/store.mjs';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const tmp=fs.mkdtempSync(path.join(process.env.TMPDIR??os.tmpdir(),'dalan-w2-plainrecover-'));
process.on('exit',()=>fs.rmSync(tmp,{recursive:true,force:true}));
const job=id=>({schema_version:1,request_id:id,brief:'fetch fixture',inputs:[],expected_output:'one result',execution_scope:'read-only'});

async function bridgeUp(prepare) {
  const home=path.join(tmp,'home'); fs.mkdirSync(path.join(home,'.local/share/dalan'),{recursive:true,mode:0o700});
  const env={...process.env,HOME:home,NO_COLOR:'1',DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',
    DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DALAN_HOST_CHECKS:'0'};
  for(const k of ['DALAN_HOME','DALAN_WORKERS_FILE','CLAUDE_CODE_SESSION_ID','CODEX_THREAD_ID','DALAN_CONSUMER']) delete env[k];
  const dbFile=path.join(home,'.local/share/dalan/bridge.db');
  const prepared=new Store(dbFile); prepare(prepared); prepared.db.close();
  const service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
  let output='', errors='';
  await new Promise((resolve,reject)=>{
    service.stdout.on('data',b=>{ output+=b; if(output.includes('admin socket')) resolve(); });
    service.stderr.on('data',b=>{ errors+=b; });
    service.on('exit',()=>reject(new Error(`server exited early: ${errors}`)));
  });
  const socket=path.join(home,'.local/share/dalan/admin.sock');
  const call=(route,capability='owner-x')=>new Promise((resolve,reject)=>{
    const req=http.request({socketPath:socket,path:route,method:'GET',headers:{'x-owner-capability':capability}},res=>{
      let text=''; res.on('data',b=>{ text+=b; }); res.on('end',()=>resolve({status:res.statusCode,body:text}));
    });
    req.on('error',reject); req.end();
  });
  const stop=()=>new Promise(resolve=>{ service.once('exit',resolve); service.kill('SIGTERM'); setTimeout(()=>service.kill('SIGKILL'),3000).unref(); });
  const receipts=id=>{ const s=new Store(dbFile); try { return s.consumptionFor(id).map(r=>r.consumer); } finally { s.db.close(); } };
  return {call,stop,receipts};
}


test('plain recovery through the real /get records one receipt for the stored consumer, not the woken environment',async()=>{
  const id='req_plainrecover_01', consumer='session:claude:woken-1';
  delete process.env.CLAUDE_CODE_SESSION_ID; delete process.env.CODEX_THREAD_ID; delete process.env.DALAN_CONSUMER;
  const bridge=await bridgeUp(store=>{
    const t=new Date().toISOString();
    store.submit(job(id),'none',null,'owner-x',false,null,'normal',null,undefined,null,'dot',null,'none',null,null,null,null,null,null,null,null,null,null,undefined,undefined,false,undefined,null,consumer);
    store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
    store.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(id,'dot','claim_p',t);
    store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id,'claim_p','report_p',t);
  });
  try {
    const route=token=>createRequesterWorkRoute({
      credential:()=>{ throw new Error('plain recover must not derive a handle credential'); },
      savedOwnerCredential:()=>token,
      call:async(raw,{token:t})=>{ const r=await bridge.call(raw,t); if(r.status>=400) throw Object.assign(new Error(r.body),{status:r.status}); return JSON.parse(r.body); },
    });
    const invoke=(r,args)=>handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'dalan_work_recover',arguments:args}},{requesterWork:r});
    const refused=await invoke(route('owner-wrong'),{request_id:id,consumer});
    assert.doesNotMatch(JSON.stringify(refused),/"summary":"s"/);
    assert.deepEqual(bridge.receipts(id),[],'a refused read records nothing');
    const first=await invoke(route('owner-x'),{request_id:id,consumer});
    assert.equal(first.result?.structuredContent?.request_id,id,JSON.stringify(first));
    assert.deepEqual(bridge.receipts(id),[consumer]);
    await invoke(route('owner-x'),{request_id:id,consumer});
    assert.deepEqual(bridge.receipts(id),[consumer],'a second read adds no second receipt');
    // The woken process's own environment names a different session. It still gets no receipt: the stored consumer is the only reader.
    const other='woken-env-2';
    process.env.CLAUDE_CODE_SESSION_ID=other;
    try { await invoke(route('owner-x'),{request_id:id,consumer}); } finally { delete process.env.CLAUDE_CODE_SESSION_ID; }
    assert.deepEqual(bridge.receipts(id),[consumer],'a conflicting woken environment records no receipt of its own');
    assert.ok(!bridge.receipts(id).includes(`session:claude:${other}`));
  } finally { await bridge.stop(); }
});

test('a consumer argument that is not a valid name is refused with a typed error and reads nothing',async()=>{
  const id='req_plainrecover_02';
  const bridge=await bridgeUp(store=>{
    const t=new Date().toISOString();
    store.submit(job(id),'none',null,'owner-x',false,null,'normal',null,undefined,null,'dot',null,'none',null,null,null,null,null,null,null,null,null,null,undefined,undefined,false,undefined,null,'session:claude:woken-1');
    store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
    store.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(id,'dot','claim_q',t);
    store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id,'claim_q','report_q',t);
  });
  try {
    const route=createRequesterWorkRoute({credential:()=>{ throw new Error('no handle'); },savedOwnerCredential:()=>'owner-x',
      call:async(raw,{token:t})=>{ const r=await bridge.call(raw,t); if(r.status>=400) throw Object.assign(new Error(r.body),{status:r.status}); return JSON.parse(r.body); }});
    const res=await handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'dalan_work_recover',arguments:{request_id:id,consumer:'not a valid name'}}},{requesterWork:route});
    assert.match(JSON.stringify(res),/invalid_consumer/,JSON.stringify(res));
    assert.doesNotMatch(JSON.stringify(res),/"summary":"s"/);
    assert.deepEqual(bridge.receipts(id),[]);
  } finally { await bridge.stop(); }
});

test('a woken turn reads an open question and a finished result with dalan_work_recover alone (the wake prompt carries neither)',async()=>{
  const asked='req_plainrecover_q1', done='req_plainrecover_r1', consumer='session:claude:woken-2';
  const bridge=await bridgeUp(store=>{
    const t=new Date().toISOString();
    for(const id of [asked,done]) store.submit(job(id),'none',null,'owner-x',false,null,'normal',null,undefined,null,'dot',null,'none',null,null,null,null,null,null,null,null,null,null,undefined,undefined,false,undefined,null,consumer);
    store.db.prepare("UPDATE assignments SET status='claimed' WHERE request_id=?").run(asked);
    store.db.prepare('INSERT INTO progress(request_id,note,created_at,worker) VALUES(?,?,?,?)').run(asked,'QUESTION: which branch should I use?',t,'dot');
    store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(done);
    store.db.prepare('INSERT INTO claims(request_id,claimant,claim_id,claimed_at) VALUES(?,?,?,?)').run(done,'dot','claim_d',t);
    store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','the summary text','the full result text','report_d',?)").run(done,'claim_d',t);
  });
  try {
    const route=createRequesterWorkRoute({credential:()=>{ throw new Error('no handle'); },savedOwnerCredential:()=>'owner-x',
      call:async(raw,{token})=>{ const r=await bridge.call(raw,token); if(r.status>=400) throw new Error(r.body); return JSON.parse(r.body); }});
    const invoke=args=>handleFrame({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'dalan_work_recover',arguments:args}},{requesterWork:route});
    const q=await invoke({request_id:asked,consumer});
    assert.match(JSON.stringify(q.result?.structuredContent?.progress),/which branch should I use/,JSON.stringify(q));
    const r=await invoke({request_id:done,consumer});
    assert.equal(r.result?.structuredContent?.report?.result,'the full result text',JSON.stringify(r));
  } finally { await bridge.stop(); }
});
