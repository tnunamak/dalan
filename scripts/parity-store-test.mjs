#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';

test('admission and report parity over the bridge', async t => {
  const root=path.join(os.homedir(),'.tmp');
  mkdirSync(root,{recursive:true});
  const home=mkdtempSync(path.join(root,'parity-store-'));
  const child=spawn(process.execPath,['src/server.mjs'],{
    cwd:new URL('..',import.meta.url),
    env:fixtureEnv(home,{DALAN_BIND_HOST:'127.0.0.1',DALAN_PORT:'0',DALAN_LOOPBACK_PROBE_MS:'0',DALAN_DEV_ALLOW_UNAUTHENTICATED:'1'}),
    stdio:['ignore','pipe','pipe'],
  });
  const closed=once(child,'close');
  t.after(async()=>{child.kill(); await closed; rmSync(home,{recursive:true,force:true});});
  let diagnostics='';
  child.stderr.on('data',chunk=>{diagnostics=(diagnostics+chunk).slice(-2000);});
  const {socket,port}=await new Promise((resolve,reject)=>{
    let output='';
    const timer=setTimeout(()=>reject(new Error('fixture did not start: '+diagnostics)),10000);
    closed.then(([code])=>{clearTimeout(timer);reject(new Error('fixture exited '+code+': '+diagnostics));},reject);
    child.stdout.on('data',chunk=>{
      output=(output+chunk).slice(-4000);
      const socket=/^admin socket (.+)$/m.exec(output)?.[1];
      const port=/^MCP listening on 127\.0\.0\.1:(\d+)$/m.exec(output)?.[1];
      if(socket&&port){clearTimeout(timer);resolve({socket,port});}
    });
  });
  const config=path.join(home,'.config','dalan');
  const operator=readFileSync(path.join(config,'operator.key'),'utf8').trim();
  const secret=/^BRIDGE_PATH_SECRET=(.+)$/m.exec(readFileSync(path.join(config,'env'),'utf8'))[1];
  const owner='fixture-owner';
  const admin=(route,body)=>new Promise((resolve,reject)=>{
    const req=request({socketPath:socket,path:route,method:body?'POST':'GET',headers:{
      'content-type':'application/json','x-owner-capability':owner,'x-operator-key':operator,
    }},res=>{
      let data='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{data+=chunk;});
      res.on('error',reject);
      res.on('end',()=>{try {resolve({status:res.statusCode,value:JSON.parse(data)});} catch(error){reject(error);}});
    });
    req.on('error',reject);
    req.setTimeout(5000,()=>req.destroy(new Error('fixture admin request timed out')));
    req.end(body?JSON.stringify(body):undefined);
  });
  const rpc=async(method,params={})=>{
    const res=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),signal:AbortSignal.timeout(5000)});
    const value=await res.json();
    assert.equal(res.status,200);
    assert.ok(value.result,JSON.stringify(value));
    return value.result;
  };
  const tool=async(name,args)=>rpc('tools/call',{name,arguments:args});
  const receipt=reply=>{assert.equal(reply.isError,false,JSON.stringify(reply)); return JSON.parse(reply.content[0].text);};
  const submit=(request_id,route='/submit')=>admin(route,{owner_token:owner,delivery:'none',assignment:{
    schema_version:1,request_id,brief:'Inspect the fixture.',inputs:[],expected_output:'Findings',execution_scope:'read-only',
  }});

  await t.test('operator forecast reaches admission and wait',async()=>{
    const requestId='parity_break';
    assert.equal((await submit(requestId)).status,200);
    const until=new Date(Date.now()+60000).toISOString();
    try {
      assert.equal((await admin('/break',{reason:'Usage reset shown by provider',until})).status,200);
      const preview=(await submit('parity_preview','/submit-preview')).value.admission;
      const waited=(await admin(`/wait?id=${requestId}&timeout=1&peek=1`)).value;
      console.log('break wire observation',JSON.stringify({state:preview.worker_state,until:preview.until,wait:waited.status,wait_until:waited.until}));
      assert.equal(preview.worker_state,'break');
      assert.equal(preview.until,until);
      assert.equal(preview.until_source,'owner_reported');
      assert.equal(waited.status,'worker_break');
      assert.equal(waited.until,until);
      assert.equal(waited.until_source,'owner_reported');
      assert.equal((await admin(`/get?id=${requestId}&peek=1`)).value.status,'queued');
    } finally {
      assert.equal((await admin('/break',{clear:true})).status,200);
    }
  });

  await t.test('ordinary blocked prose stays an ordinary blocked report',async()=>{
    const request_id='parity_blocked_prose';
    assert.equal((await submit(request_id)).status,200);
    const {claim_id}=receipt(await tool('claim',{request_id,claimant:'fixture'}));
    const args={request_id,claim_id,outcome:'blocked',result:'BLOCKED: The provider requires additional authorization.'};
    const finished=receipt(await tool('finish',args));
    assert.equal(typeof finished.receipt_id,'string');
    const repeat=receipt(await tool('finish',args));
    assert.equal(repeat.receipt_id,finished.receipt_id);
    const got=(await admin(`/get?id=${request_id}&peek=1`)).value;
    const waited=(await admin(`/wait?id=${request_id}&timeout=1&peek=1`)).value;
    assert.equal(got.report.outcome,'blocked');
    assert.equal(got.report.result,args.result);
    assert.equal(waited.status,'finished');
    assert.equal(Object.hasOwn(waited,'outcome'),false);
    assert.equal(Object.hasOwn(waited,'report_result'),false);
    for(const row of [got,waited]) {
      assert.equal(row.failure_type,'worker_blocked');
      assert.equal(row.failure_type_source,'worker_text_inference');
    }
  });

  await t.test('explicit refusal survives worker finish, retry and owner reads',async()=>{
    const request_id='parity_refusal';
    assert.equal((await submit(request_id)).status,200);
    const {claim_id}=receipt(await tool('claim',{request_id,claimant:'fixture'}));
    const result='  Policy requires additional authorization.\r\n\nPlease contact your administrator.  \n';
    const {tools}=receipt(await tool('list_tools',{}));
    const refusal=tools.find(item=>item.name==='finish_provider_refusal');
    console.log('refusal registry observation',JSON.stringify(refusal));
    assert.equal(refusal?.class,'write');
    const args={tool:refusal.name,schema_hash:refusal.schema_hash,idempotency_key:'refuse',arguments:{request_id,claim_id,result}};
    const finish=values=>tool('call_tool_write',values);
    assert.equal((await admin('/note',{id:request_id,text:'Read the fixture owner update before finishing.'})).status,200);
    const deferred=await finish(args);
    assert.equal(deferred.isError,true,'unread notes must not become a successful idempotent result');
    assert.match(deferred.content[0].text,/owner_notes_pending/);
    assert.equal((await admin(`/get?id=${request_id}&peek=1`)).value.report,null);
    receipt(await tool('get',{request_id}));
    const finished=receipt(await finish(args));
    assert.equal(typeof finished.receipt_id,'string','same idempotency key completes after authenticated holder read');
    assert.deepEqual(receipt(await finish(args)),finished);
    assert.match((await finish({...args,arguments:{...args.arguments,result:result.trim()}})).content[0].text,/idempotency_conflict/);
    const retried=receipt(await finish({...args,idempotency_key:'refuse-again'}));
    assert.equal(retried.receipt_id,finished.receipt_id);
    assert.equal(retried.duplicate,true);
    const got=(await admin(`/get?id=${request_id}&peek=1`)).value;
    assert.equal(got.report.outcome,'refused_by_provider');
    assert.equal(got.report.result,result);
    const waited=(await admin(`/wait?id=${request_id}&timeout=1&peek=1`)).value;
    assert.equal(waited.outcome,'refused_by_provider');
    assert.equal(waited.report_result,result);
    assert.equal(waited.failure_type_source,'worker_reported_outcome');
    assert.equal(got.failure_type_source,'worker_reported_outcome');
    for(const row of [got,waited]) assert.equal(row.failure_type,'worker_blocked');


    const onlyConsumed=row=>row.lifecycle_events.filter(event=>event.type==='consumed');
    const assertSingle=events=>assert.deepEqual(events.map(({actor})=>actor),['owner']);
    // Read the same row via passive interfaces around the explicit wait; the typed refusal is retained.
    assert.deepEqual(onlyConsumed(got),[]);
    const afterWait=(await admin(`/get?id=${request_id}&peek=1`)).value;
    assert.deepEqual(onlyConsumed(afterWait),onlyConsumed(got),'peek wait must not consume the result');
    assert.equal(waited.failure_type_source,'worker_reported_outcome');
    const ordinary=await admin(`/get?id=${request_id}`);
    assert.equal(ordinary.status,200);
    assert.equal(ordinary.value.report.outcome,'refused_by_provider');
    const afterRead=(await admin(`/get?id=${request_id}&peek=1`)).value;
    const reads=onlyConsumed(afterRead);
    assertSingle(reads);
    assert.throws(()=>assertSingle([...reads,...reads]),{code:'ERR_ASSERTION'});
    const cancelledId='parity_late_refusal';
    assert.equal((await submit(cancelledId)).status,200);
    const cancelledGrant=receipt(await tool('claim',{request_id:cancelledId,claimant:'fixture'}));
    assert.equal((await admin('/cancel',{id:cancelledId,reason:'Fixture withdrawn'})).status,200);
    const late=await finish({...args,idempotency_key:'late-refusal',arguments:{request_id:cancelledId,claim_id:cancelledGrant.claim_id,result}});
    assert.equal(late.isError,true);
    assert.match(late.content[0].text,/assignment_cancelled/);
    const view=(await admin(`/get?id=${cancelledId}&peek=1`)).value;
    assert.equal(view.status,'cancelled');
    assert.equal(view.report,null);
    assert.ok(view.late_evidence);
  });
});
