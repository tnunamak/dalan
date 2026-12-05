#!/usr/bin/env node
import assert from 'node:assert/strict';
import {mcpResponseText} from '../src/mcp-sse.mjs';
import {defaultPath} from '../src/paths.mjs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile, rm, copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import { randomBytes, randomUUID, createHmac } from 'node:crypto';
import { Store } from '../src/store.mjs';
import { completeJsonLines } from './jsonl.mjs';
import { startT3ResultFixture } from '../src/test-support/t3-result-fixture.mjs';
const repo=resolve(new URL('..',import.meta.url).pathname);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function listeningPort(stdout) {
  const match=stdout.match(/^MCP listening on [^\r\n]+:(\d+)\r?\n/m);
  if(!match)return null;
  const port=Number(match[1]);
  assert.ok(Number.isInteger(port)&&port>0&&port<=65535,'server reported an invalid bound port');
  return port;
}
export async function harness(label,{legacyHome=false,trialSse=false}={}) {
  const home=await mkdtemp(join(tmpdir(),'dalan-bridge-'+label+'-'));
  if(legacyHome)await mkdir(join(home,'.config/dot-bridge'),{recursive:true});
  const dbPath=defaultPath(home,'.local/share/dot-bridge/bridge.db');
  const thread='00000000-0000-4000-8000-000000000001';
  const env={...process.env,HOME:home, DALAN_LEGACY_PROFILE: '1',DALAN_TRIAL_SSE:trialSse?'1':'0',DOT_BRIDGE_AUTH_MODE:'',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_ALLOW_PRIVATE_WEBHOOKS:'1',
    DOT_BRIDGE_ENABLE_WORKSPACE:'0',DOT_BRIDGE_T3_DRY_RUN:'0',DOT_BRIDGE_CRASH_AT:'',DOT_BRIDGE_CRASH_REQUEST_ID:'',
    PATH:join(home,'bin')+':'+process.env.PATH};
  // Bind in the child, rather than releasing a probe's port before startup.
  env.DOT_BRIDGE_PORT='0';
  await mkdir(join(home,'bin'),{recursive:true});
  await writeFile(join(home,'bin/package.json'),'{"type":"commonjs"}');
  await writeFile(join(home,'bin/t3code'),[
    '#!/usr/bin/env node',
    "const fs=require('fs'),path=require('path'),args=process.argv.slice(2),file=path.join(process.env.HOME,'sends.jsonl');",
    "if(args.includes('inspect')) console.log(JSON.stringify({ok:true,data:{runtime:{environmentId:'fake-environment'},thread:{id:"+JSON.stringify(thread)+",status:'active',deletedAt:null}}}));",
    "else if(args.includes('read')) {",
    "const messages=fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\\n').filter(Boolean).map(line=>({role:'user',text:JSON.parse(line),textTruncated:false})):[];",
    "console.log(JSON.stringify({ok:true,data:{runtime:{environmentId:'fake-environment'},thread:{id:"+JSON.stringify(thread)+",status:'active',deletedAt:null,messages}}}));",
    "} else if(args.includes('send')) {let body='';process.stdin.on('data',b=>body+=b);process.stdin.on('end',()=>{fs.appendFileSync(file,JSON.stringify(body)+'\\n');console.log(JSON.stringify({ok:true,data:{sent:true}}));});}",
    "else {console.error('unexpected fake T3 call');process.exitCode=1;}"
  ].join('\n'),{mode:0o755});
  const t3Fixture=await startT3ResultFixture({home,threadId:thread,fakeCommand:join(home,'bin/t3code')});
  Object.assign(env,t3Fixture.env);
  let service,secret,port;
  const sockets=new Set();
  async function waitFor(fn,label,timeout=10000) {
    const end=Date.now()+timeout;
    while(Date.now()<end){if(await fn())return;await sleep(25);}
    throw new Error('timeout: '+label);
  }
  async function start() {
    let output='',stdout='';port=null;
    service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});
    service.stdout.on('data',b=>{stdout+=b;output+=b;});service.stderr.on('data',b=>output+=b);
    await waitFor(()=>{if(service.exitCode!==null)throw new Error('server exited: '+output);port=listeningPort(stdout);return port!==null;},'server ready');
    secret=(await readFile(defaultPath(home,'.config/dot-bridge/env'),'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  }
  async function stop() {
    if(!service||service.exitCode!==null)return;
    const child=service,exited=new Promise(r=>child.once('exit',r));
    child.kill('SIGTERM');await exited;service=null;
  }
  async function admin(route,payload,headers={}) {
    return new Promise((done,reject)=>{
      const body=payload?JSON.stringify(payload):'';
      const req=http.request({socketPath:defaultPath(home,'.local/share/dot-bridge/admin.sock'),path:route,
        method:payload?'POST':'GET',headers:{...headers,'content-type':'application/json','content-length':Buffer.byteLength(body)}},res=>{
        let text='';res.on('data',b=>text+=b);res.on('end',()=>{try{done({status:res.statusCode,body:JSON.parse(text)});}catch(e){reject(e);}});
      });
      req.setTimeout(10000,()=>req.destroy(new Error('admin timeout')));req.on('error',reject);req.end(body);
    });
  }
  async function rpc(method,params={},{dropAfterHeaders=false,streamableAccept=false}={}) {
    const url='http://127.0.0.1:'+port+'/'+secret+'/mcp';
    const body=JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method,params});
    const headers={'content-type':'application/json',...(streamableAccept?{accept:'application/json, text/event-stream'}:{})};
    if(dropAfterHeaders&&streamableAccept) {
      // Read exactly the initial SSE comment, never the terminal JSON-RPC frame.
      // res.read(size) leaves coalesced bytes unread even on a fast loopback.
      return new Promise((done,reject)=>{
        const req=http.request(url,{method:'POST',headers:{...headers,'content-length':Buffer.byteLength(body)}},res=>{
          const contentType=res.headers['content-type']??'';
          if(res.statusCode!==200){res.destroy();return reject(new Error('unexpected HTTP status '+res.statusCode));}
          const isSse=/^text\/event-stream(?:;|$)/i.test(contentType);
          const expected=isSse?': keepalive\n\n':'{';
          const size=Buffer.byteLength(expected);
          res.on('error',reject);
          res.on('end',()=>reject(new Error('no complete initial response prefix')));
          let readPrefix=false;
          res.on('readable',()=>{
            if(readPrefix)return;
            const prefix=res.read(size);
            if(!prefix)return;
            readPrefix=true;
            if(prefix.toString()!==expected){res.destroy();return reject(new Error('unexpected initial response prefix'));}
            done({contentType,prefix:prefix.toString(),eventStreamBytes:isSse?prefix.byteLength:0});
            res.destroy();
          });
        });
        req.on('error',reject);req.setTimeout(10000,()=>req.destroy(new Error('SSE prefix timeout')));req.end(body);
      });
    }
    const response=await fetch(url,{method:'POST',headers,signal:AbortSignal.timeout(10000),body});
    assert.equal(response.status,200);
    if(dropAfterHeaders) {
      await response.body?.cancel();
      return {headersOnly:true};
    }
    const value=JSON.parse(mcpResponseText(await response.text()));assert.ok(!value.error,JSON.stringify(value));return value.result;
  }
  async function tool(name,args={}) {
    const value=await rpc('tools/call',{name,arguments:args});
    return value.isError?{error:value.content[0].text}:JSON.parse(value.content[0].text);
  }
  function fixture() {
    const id='req_'+randomUUID(),owner=randomBytes(32).toString('hex');
    return {id,owner,assignment:{schema_version:1,request_id:id,brief:'fault injection fixture',inputs:[],expected_output:'one report',execution_scope:'read-only'}};
  }
  async function submit(f) {
    const response=await admin('/submit',{delivery:'t3:'+thread,owner_token:f.owner,assignment:f.assignment});
    assert.equal(response.status,200,JSON.stringify(response));return response.body;
  }
  const cancel=f=>admin('/cancel',{id:f.id},{'x-owner-capability':f.owner});
  const get=id=>tool('get',{request_id:id});
  const ownerGet=async f=>{
    const response=await admin(`/get?id=${encodeURIComponent(f.id)}&peek=1`,null,{'x-owner-capability':f.owner});
    assert.equal(response.status,200,JSON.stringify(response));return response.body;
  };
  async function sends() {
    try{return completeJsonLines(await readFile(join(home,'sends.jsonl'),'utf8'));}
    catch(e){if(e.code==='ENOENT')return [];throw e;}
  }
  function inspect(fn){const s=new Store(dbPath);try{return fn(s);}finally{s.db.close();}}
  async function close() {
    await stop();await t3Fixture.close();for(const server of sockets){server.closeAllConnections();await new Promise(r=>server.close(r));}
    await rm(home,{recursive:true,force:true});
  }
  return {home,dbPath,start,stop,close,waitFor,admin,rpc,tool,fixture,submit,cancel,get,ownerGet,sends,inspect,sockets};
}

async function main() {
  assert.equal(listeningPort('MCP listening'),null);
  assert.equal(listeningPort('MCP listening on 0.0.0.0:43'),null);
  assert.equal(listeningPort('MCP listening on 0.0.0.0:43127'),null);
  assert.equal(listeningPort('MCP listening on 0.0.0.0:43127\n'),43127);
  assert.equal(listeningPort('diagnostic MCP listening on 0.0.0.0:1\n'),null);
  for(const port of [0,65536])assert.throws(()=>listeningPort(`MCP listening on 0.0.0.0:${port}\n`));
  const h=await harness('cancel-finish');
  try {
    await h.start();
    const counts={cancelled:0,finished:0},cancelledIds=new Set(),finishedIds=new Set();
    async function check(f,claim,cancelled,report) {
      const row=await h.get(f.id),notices=row.delivery.filter(n=>n.kind==='t3');
      assert.equal(Object.hasOwn(row.claim,'claim_id'),false,'worker get exposes claim_id');
      assert.equal(Object.hasOwn(row.claim.activity,'acquisition_id'),false,'worker get exposes acquisition_id');
      assert.equal((await h.ownerGet(f)).claim.claim_id,claim.claim_id,'owner get changed claim identity');
      assert.equal(row.compute_stopped,false);
      const args={request_id:f.id,claim_id:claim.claim_id,outcome:'completed',summary:'race',result:'retained result'};
      if(cancelled.status===200) {
        // Cancellation wins: finish is refused with a structured TERMINAL error, the output is kept only as late evidence.
        counts.cancelled++;cancelledIds.add(f.id);
        assert.ok(report.error,'finish after cancel must be a tool error: '+JSON.stringify(report));
        const refusal=JSON.parse(report.error);assert.equal(refusal.error,'assignment_cancelled');assert.match(refusal.message,/kept as audit evidence only \(not a result\)/);
        assert.equal(row.status,'cancelled');assert.equal(row.report,null);
        assert.equal(row.late_evidence.summary,'race');assert.equal(row.late_evidence.truncated,false);
        assert.equal(row.authority_revoked,true);assert.ok(row.cancelled_at);assert.equal(notices.length,0);
        const retry=await h.tool('finish',args);assert.equal(JSON.parse(retry.error).error,'assignment_cancelled');
        const different=await h.tool('finish',{...args,result:'contradiction'});assert.equal(JSON.parse(different.error).error,'assignment_cancelled');
        // C4: the answer says which scope the cancel controlled and which it did not, and the log holds one typed event for it.
        assert.equal(cancelled.body.scope.ref,'job:'+f.id);assert.match(cancelled.body.scope.controlled,/^the job/);assert.match(cancelled.body.scope.not_controlled,/worker compute.*may still run/);
        h.inspect(s=>assert.deepEqual(s.db.prepare("SELECT scope,outcome,actor FROM lifecycle_events WHERE request_id=? AND type='withdraw_work'").all(f.id).map(e=>({...e})),[{scope:'job:'+f.id,outcome:'done',actor:'owner'}]));
        h.inspect(s=>{assert.equal(s.db.prepare('SELECT count(*) n FROM late_evidence WHERE request_id=?').get(f.id).n,1);assert.equal(s.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(f.id).n,0);});
      } else {
        counts.finished++;finishedIds.add(f.id);
        assert.ok(!report.error,JSON.stringify(report));assert.equal(row.report.receipt_id,report.receipt_id);
        assert.equal(cancelled.status,400);assert.equal(cancelled.body.error,'already finished');
        assert.equal(row.status,'finished');assert.equal(report.late,false);assert.equal(report.result_authority,true);assert.equal(report.status,'finished');assert.equal(row.report.result_authority,true);
        assert.equal(row.late_evidence,null);
        assert.equal(row.authority_revoked,false);assert.equal(row.cancelled_at,null);assert.equal(notices.length,1);
        const duplicate=await h.tool('finish',args);
        assert.equal(duplicate.receipt_id,report.receipt_id);assert.equal(duplicate.late,report.late);assert.equal(duplicate.result_authority,report.result_authority);
        assert.ok((await h.tool('finish',{...args,result:'contradiction'})).error);
        h.inspect(s=>{assert.equal(s.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(f.id).n,1);assert.equal(s.db.prepare('SELECT count(*) n FROM late_evidence WHERE request_id=?').get(f.id).n,0);assert.equal(s.db.prepare("SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type='withdraw_work'").get(f.id).n,0);});
      }
      assert.ok((await h.tool('progress',{request_id:f.id,claim_id:claim.claim_id,note:'stale authority'})).error);
      assert.ok((await h.tool('claim',{request_id:f.id,claimant:'rival'})).error);
      h.inspect(s=>{for(const table of ['assignments','claims'])assert.equal(s.db.prepare('SELECT count(*) n FROM '+table+' WHERE request_id=?').get(f.id).n,1);});
    }
    for(let i=0;i<50;i++) {
      const f=h.fixture();await h.submit(f);
      const claim=await h.tool('claim',{request_id:f.id,claimant:'fault-worker'});assert.ok(claim.claim_id);
      const finish=()=>h.tool('finish',{request_id:f.id,claim_id:claim.claim_id,outcome:'completed',summary:'race',result:'retained result'});
      // No intervening await: cancel and finish launch in the same tick.
      // Alternate launch order without assuming which socket wins.
      const calls=i%2?[finish(),h.cancel(f)]:[h.cancel(f),finish()];
      const results=await Promise.all(calls);
      await check(f,claim,results[i%2?1:0],results[i%2?0:1]);
    }
    console.log('PASS 50 concurrent cancel/finish races '+JSON.stringify(counts));
    // Legacy application floor: abandon a response after its HTTP headers,
    // without ever decoding the receipt. This is not a wire-era cancellation test.
    {
      const f=h.fixture();
      await h.submit(f);
      const grant=await h.tool('claim',{request_id:f.id,claimant:'fixture'});
      assert.ok(grant.claim_id);
      const finish={request_id:f.id,claim_id:grant.claim_id,outcome:'completed',summary:'lost reply',result:'durable synthetic result'};
      assert.deepEqual(await h.rpc('tools/call',{name:'finish',arguments:finish},{dropAfterHeaders:true}),{headersOnly:true});
      const committed=await h.ownerGet(f);
      assert.equal(committed.status,'finished');
      assert.equal(committed.report?.result,finish.result);
      assert.ok(committed.report?.receipt_id);
      assert.equal(committed.cancelled_at,null,'transport loss does not cancel the job');
      assert.equal(committed.compute_stopped,false,'receipt does not prove a process stopped');
      const replay=await h.tool('finish',finish);
      assert.equal(replay.receipt_id,committed.report.receipt_id);
      assert.equal(replay.result_authority,committed.report.result_authority);
      const after=await h.ownerGet(f);
      assert.deepEqual(after.report,committed.report,'the receipt replay cannot alter the authoritative report');
      assert.equal(after.lifecycle_events.filter(event=>event.type==='cancelled'||event.type==='withdraw_work').length,0);
      finishedIds.add(f.id);
      console.log('PASS legacy response loss preserves exact authoritative report and receipt; SSE-era timing not tested');
    }
    async function exactDelivery(harness,f) {
      let rows;
      await harness.waitFor(async()=>{
        rows=(await harness.ownerGet(f)).delivery.filter(row=>row.kind==='t3'&&row.state==='delivered');
        return rows.length>0;
      },'authorized owner delivery',30000);
      assert.equal(rows.length,1);
      assert.equal((await harness.sends()).filter(line=>line.includes('Request '+f.id+':')).length,1);
      return rows[0];
    }
    async function recoverFromFreshOwnerRead(harness,f,committed,delivery) {
      // Use a fresh owner request after confirmed delivery, separate from the
      // discarded wire response and the worker's exact finish replay.
      const before=await harness.ownerGet(f);
      const consumptions=row=>row.lifecycle_events.filter(event=>event.type==='consumed');
      assert.equal(consumptions(before).length,0,'the fixture must start with an unconsumed result');
      const read=await harness.admin('/get?id='+encodeURIComponent(f.id)+'&peek=1',null,
        {'x-owner-capability':f.owner,connection:'close'});
      assert.equal(read.status,200);
      const recovered=read.body;
      assert.equal(recovered.request_id,f.id);
      assert.deepEqual(recovered.report,committed.report);
      const after=await harness.ownerGet(f);
      assert.deepEqual(consumptions(after),consumptions(before),'passive owner read must not consume the result');
      assert.deepEqual(await exactDelivery(harness,f),delivery,'a passive owner read cannot add a delivery');
    }
    function exactEffects(harness,f,grant) {
      harness.inspect(s=>{
        for(const table of ['assignments','claims','reports'])
          assert.equal(s.db.prepare('SELECT count(*) n FROM '+table+' WHERE request_id=?').get(f.id).n,1,table);
        assert.equal(s.db.prepare('SELECT claim_id FROM claims WHERE request_id=?').get(f.id).claim_id,grant.claim_id);
        assert.equal(s.db.prepare('SELECT count(*) n FROM late_evidence WHERE request_id=?').get(f.id).n,0);
      });
    }
    // Accept alone on the default route is the separate ordinary JSON control.
    {
      const f=h.fixture();await h.submit(f);
      const grant=await h.tool('claim',{request_id:f.id,claimant:'streamable-fixture'});
      assert.ok(grant.claim_id);
      const finish={request_id:f.id,claim_id:grant.claim_id,outcome:'completed',
        summary:'lost negotiated reply',result:'synthetic negotiated result'};
      const wire=await h.rpc('tools/call',{name:'finish',arguments:finish},
        {dropAfterHeaders:true,streamableAccept:true});
      assert.match(wire.contentType,/^application\/json(?:;|$)/i);
      assert.equal(wire.prefix,'{','ordinary JSON control must observe response bytes');
      assert.equal(wire.eventStreamBytes,0);
      const committed=await h.ownerGet(f);
      assert.equal(committed.status,'finished');
      assert.equal(committed.report?.result,finish.result);
      assert.ok(committed.report?.receipt_id);
      const delivery=await exactDelivery(h,f);
      await recoverFromFreshOwnerRead(h,f,committed,delivery);
      const retry=await h.rpc('tools/call',{name:'finish',arguments:finish},{streamableAccept:true});
      const replay=JSON.parse(retry.content[0].text);
      assert.equal(replay.result_authority,committed.report.result_authority);
      const confirmReceipt=expected=>assert.equal(replay.receipt_id,expected);
      assert.throws(()=>confirmReceipt('deliberately-wrong-fixture-receipt'),{code:'ERR_ASSERTION'});
      confirmReceipt(committed.report.receipt_id);
      assert.deepEqual((await h.ownerGet(f)).report,committed.report);
      assert.deepEqual(await exactDelivery(h,f),delivery);
      exactEffects(h,f,grant);
      finishedIds.add(f.id);
      console.log('PASS observed JSON bytes, one original receipt and one owner delivery');
    }
    const streamed=await harness('cancel-finish-real-sse',{trialSse:true});
    try {
      await streamed.start();
      const f=streamed.fixture();await streamed.submit(f);
      const grant=await streamed.tool('claim',{request_id:f.id,claimant:'streamable-fixture'});
      assert.ok(grant.claim_id);
      const finish={request_id:f.id,claim_id:grant.claim_id,outcome:'completed',
        summary:'unread live SSE reply',result:'synthetic live SSE result'};
      const wire=await streamed.rpc('tools/call',{name:'finish',arguments:finish},
        {dropAfterHeaders:true,streamableAccept:true});
      assert.match(wire.contentType,/^text\/event-stream(?:;|$)/i);
      assert.equal(wire.prefix,': keepalive\n\n');
      assert.equal(wire.eventStreamBytes,Buffer.byteLength(': keepalive\n\n'));
      let committed;
      await streamed.waitFor(async()=>{
        committed=await streamed.ownerGet(f);
        return committed.status==='finished'&&!!committed.report?.receipt_id;
      },'original finish commits after response close');
      assert.equal(committed.report.result,finish.result);
      assert.equal(committed.cancelled_at,null);
      assert.equal(committed.compute_stopped,false);
      assert.equal((await streamed.cancel(f)).status,400);
      const delivery=await exactDelivery(streamed,f);
      await recoverFromFreshOwnerRead(streamed,f,committed,delivery);
      const replay=await streamed.rpc('tools/call',{name:'finish',arguments:finish},{streamableAccept:true});
      const receipt=JSON.parse(replay.content[0].text);
      assert.equal(receipt.receipt_id,committed.report.receipt_id);
      assert.equal(receipt.result_authority,committed.report.result_authority);
      assert.deepEqual((await streamed.ownerGet(f)).report,committed.report);
      assert.deepEqual(await exactDelivery(streamed,f),delivery);
      exactEffects(streamed,f,grant);
      console.log('PASS live SSE content-type, '+wire.eventStreamBytes+' prefix bytes, one original receipt and one owner delivery');
    } finally {await streamed.close();}
    // Deterministic controls cover both serial outcomes even if all races choose one.
    for(const cancelFirst of [true,false]) {
      const f=h.fixture();await h.submit(f);
      const claim=await h.tool('claim',{request_id:f.id,claimant:'fault-worker'});
      const finish=()=>h.tool('finish',{request_id:f.id,claim_id:claim.claim_id,outcome:'completed',summary:'race',result:'retained result'});
      let cancelled,report;
      if(cancelFirst){cancelled=await h.cancel(f);report=await finish();}
      else{report=await finish();cancelled=await h.cancel(f);}
      await check(f,claim,cancelled,report);
    }
    await h.waitFor(async()=>{
      for(const id of finishedIds)if(!(await h.get(id)).delivery.some(n=>n.kind==='t3'&&n.state==='delivered'))return false;
      return true;
    },'authorized sends',30000);
    await sleep(600);
    const sends=await h.sends();
    for(const id of cancelledIds)assert.equal(sends.filter(s=>s.includes('Request '+id+':')).length,0,'late evidence woke owner');
    for(const id of finishedIds)assert.equal(sends.filter(s=>s.includes('Request '+id+':')).length,1,'finish wake count');
    console.log('PASS both serialized controls, late evidence, terminal authority, duplicate receipts and actual owner-send counts');
  } finally {await h.close();}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(e=>{console.error(e);process.exitCode=1;});
}
