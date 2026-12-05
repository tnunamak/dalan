#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent, request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';

test('ideal Dalan group c: run receipts, publication grant, session length', async t => {
  const root=path.join(os.homedir(),'.tmp');
  mkdirSync(root,{recursive:true});
  const home=mkdtempSync(path.join(root,'ideal-c-'));
  const configDir=path.join(home,'.config','dalan');
  mkdirSync(configDir,{recursive:true,mode:0o700});
  writeFileSync(path.join(configDir,'limits.json'),JSON.stringify({max_claimed_outer_assignments:2,worker_lane_capacity:2}),{mode:0o600});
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
  const admin=(route,body,{capability=owner,agent}={})=>new Promise((resolve,reject)=>{
    const req=request({socketPath:socket,path:route,method:body?'POST':'GET',agent,headers:{
      'content-type':'application/json','x-operator-key':operator,
      ...(capability===null?{}:{'x-owner-capability':capability}),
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
  const submit=(request_id,route='/submit',extra={})=>admin(route,{owner_token:owner,delivery:'none',...extra,assignment:{
    schema_version:1,request_id,brief:'Inspect the fixture.',inputs:[],expected_output:'Findings',execution_scope:'read-only',
  }});


  await t.test('two exact results survive one requester connection ending',async()=>{
    const ids=['ideal_c_owner_original_a','ideal_c_owner_original_b'];
    const text=['first committed fixture result','second committed fixture result'];
    const before=new Agent({keepAlive:true,maxSockets:1});
    const after=new Agent({keepAlive:true,maxSockets:1});
    const foreign=new Agent({keepAlive:true,maxSockets:1});
    const replayConnection=new Agent({keepAlive:true,maxSockets:1});
    try {
      // Open one owner connection and submit both assignments under that same capability.
      for(const request_id of ids) {
        const response=await admin('/submit',{owner_token:owner,delivery:'none',assignment:{
          schema_version:1,request_id,brief:'Isolated requester recovery fixture',inputs:[],
          expected_output:'One result',execution_scope:'read-only',
        }},{agent:before});
        assert.equal(response.status,200);
      }
      const grants=[];
      for(const request_id of ids) {
        const grant=receipt(await tool('claim',{request_id,claimant:'fixture'}));
        assert.equal(grant.request_id,request_id);
        assert.ok(grant.claim_id,'both grants established with two lanes before ending owner connection');
        grants.push(grant);
      }
      const original=[];
      for(let i=0;i<ids.length;i++){
        const {claim_id}=grants[i];
        const report=receipt(await tool('finish',{request_id:ids[i],claim_id,outcome:'completed',result:text[i]}));
        assert.ok(report.receipt_id,'worker must commit the exact receipt before requester reconnect');
        original.push(report.receipt_id);
      }
      assert.notEqual(original[0],original[1]);
      before.destroy();
      for(let i=0;i<ids.length;i++){
        const route='/get?id='+encodeURIComponent(ids[i])+'&peek=1';
        const unrelated=await admin(route,undefined,{capability:'foreign-fixture-owner',agent:foreign});
        assert.notEqual(unrelated.status,200,'a foreign owner cannot recover either result');
        const recovered=await admin(route,undefined,{agent:after});
        assert.equal(recovered.status,200);
        assert.equal(recovered.value.request_id,ids[i]);
        assert.equal(recovered.value.report.receipt_id,original[i]);
        assert.equal(recovered.value.report.result,text[i]);
      }
      // Passive peeks and a wrong-owner attempt change no use state; one consuming
      // read consumes only its own outcome, never the sibling's.
      const consumed=async(agent=after)=>{
        const states=await admin('/owner-states',{items:ids.map(id=>({id,capability:owner}))},{agent});
        assert.equal(states.status,200);
        return states.value.states.map(state=>state.inbox.consumed);
      };
      assert.deepEqual(await consumed(),[false,false],'peek reads are passive');
      assert.notEqual((await admin('/get?id='+encodeURIComponent(ids[0]),undefined,{capability:'foreign-fixture-owner',agent:foreign})).status,200);
      assert.deepEqual(await consumed(),[false,false],'a wrong owner cannot consume');
      const used=await admin('/get?id='+encodeURIComponent(ids[0]),undefined,{agent:after});
      assert.equal(used.status,200);
      assert.equal(used.value.report.receipt_id,original[0]);
      assert.deepEqual(await consumed(),[true,false],'consuming one result leaves its sibling unconsumed');
      after.destroy();
      const consumeRoute='/get?id='+encodeURIComponent(ids[0]);
      const absent=await admin(consumeRoute,undefined,{capability:null,agent:foreign});
      assert.notEqual(absent.status,200,'operator access alone cannot replace the missing requester identity');
      assert.deepEqual(await consumed(replayConnection),[true,false],'absent identity must not change either consumption state');
      const replay=await admin(consumeRoute,undefined,{agent:replayConnection});
      assert.equal(replay.status,200);
      assert.equal(replay.value.request_id,ids[0]);
      assert.equal(replay.value.report.receipt_id,original[0]);
      assert.equal(replay.value.report.result,text[0]);
      // Use the new owner connection for both exact receipt bindings.
      const sibling=await admin('/get?id='+encodeURIComponent(ids[1])+'&peek=1',undefined,{agent:replayConnection});
      assert.equal(sibling.value.report.receipt_id,original[1]);
      assert.equal(sibling.value.report.result,text[1]);
      assert.deepEqual(await consumed(replayConnection),[true,false]);
    } finally {
      before.destroy(); after.destroy(); foreign.destroy(); replayConnection.destroy();
    }
  });

  await t.test('D9: worker-reported run receipts are stored and shown apart from bridge checks',async()=>{
    const request_id='ideal_c_runs';
    assert.equal((await submit(request_id)).status,200);
    const {claim_id}=receipt(await tool('claim',{request_id,claimant:'fixture'}));
    const runs=[{command:'npm ci',exit_code:0,output_tail:'added 3 packages'},{command:'node --test t.mjs',exit_code:1,output_tail:'not ok 1 - sample'}];
    // A malformed receipt is refused before any report exists.
    for(const bad of [[{command:'x',exit_code:'0',output_tail:''}],[{command:'',exit_code:0,output_tail:''}],Array.from({length:9},()=>runs[0]),[{command:'x',exit_code:0,output_tail:'y'.repeat(9000)}]]) {
      const refused=await tool('finish',{request_id,claim_id,outcome:'completed',result:'done',runs:bad});
      assert.equal(refused.isError,true,JSON.stringify(bad).slice(0,80));
    }
    assert.equal((await admin(`/get?id=${request_id}&peek=1`)).value.report,null);
    receipt(await tool('finish',{request_id,claim_id,outcome:'completed',result:'done',runs,run_limit:'public clone worked; no registry mirror'}));
    const got=(await admin(`/get?id=${request_id}&peek=1`)).value;
    assert.deepEqual(got.worker_runs.map(({command,exit_code,output_tail,source})=>({command,exit_code,output_tail,source})),
      runs.map(run=>({...run,source:'worker_reported'})));
    assert.equal(got.worker_run_limit,'public clone worked; no registry mirror');
    assert.equal(got.worker_runs.some(run=>run.source==='bridge_observed'),false,'a worker statement is never labelled bridge_observed');
    // A job whose worker has no shell says so instead of showing an empty list as a pass.
    const bare='ideal_c_noshell';
    assert.equal((await submit(bare)).status,200);
    const bareClaim=receipt(await tool('claim',{request_id:bare,claimant:'fixture'}));
    receipt(await tool('finish',{request_id:bare,claim_id:bareClaim.claim_id,outcome:'blocked',result:'no shell',run_limit:'provider withholds shell and network'}));
    const none=(await admin(`/get?id=${bare}&peek=1`)).value;
    assert.deepEqual(none.worker_runs,[]);
    assert.equal(none.worker_run_limit,'provider withholds shell and network');
  });

  await t.test('D14: typical hosted-session length from worker-reported sessions shows in track record and admission',async()=>{
    const minute=60000, now=Date.now();
    const finishWithSession=async(request_id,spanMin,startedAgoMin)=>{
      assert.equal((await submit(request_id)).status,200);
      const {claim_id}=receipt(await tool('claim',{request_id,claimant:'fixture'}));
      const started_at=new Date(now-startedAgoMin*minute).toISOString();
      const ended_at=new Date(now-startedAgoMin*minute+spanMin*minute).toISOString();
      return receipt(await tool('finish',{request_id,claim_id,outcome:'completed',result:'done',...(spanMin===null?{}:{session:{started_at,ended_at}})}));
    };
    const admission=async()=>(await submit('ideal_c_probe_'+Math.random().toString(36).slice(2,8),'/submit-preview')).value.admission;
    // With no reported sessions or complete acquisition spans, the fallback has no estimate.
    const before=await admission();
    assert.equal(before.session_length.n,0);
    assert.equal(before.session_length.p50_ms,null);
    assert.equal(before.session_length.source,'bridge_observed_acquisition_runs');
    for(const [i,span] of [7,8,9,10,12].entries()) {
      await finishWithSession('ideal_c_session_'+i,span,120+i*30);
      if(i<4) assert.equal((await admission()).session_length.p50_ms,null,'fewer than min_samples is insufficient history, not a number');
    }
    const answer=await admission();
    assert.deepEqual(answer.session_length,{source:'worker_reported_sessions',n:5,min_samples:5,window_days:7,p50_ms:9*minute});
    assert.deepEqual(answer.track_record.session_length,answer.session_length,'the track record carries the same measurement');
    assert.notEqual(answer.claim_to_report.p50_ms,9*minute,'session length is its own measurement, not claim-to-report');
    // The same session reported again (a later job in it) does not count twice.
    await finishWithSession('ideal_c_session_dup',8,120);
    const grown=await admission();
    assert.equal(grown.session_length.n,5);
    assert.equal(grown.session_length.p50_ms,9*minute,'the later report extends that one session from 7 to 8 minutes and adds no sample');
    // Malformed or implausible sessions are refused before any report exists.
    assert.equal((await submit('ideal_c_bad_session')).status,200);
    const bad=receipt(await tool('claim',{request_id:'ideal_c_bad_session',claimant:'fixture'}));
    const iso=ms=>new Date(ms).toISOString();
    for(const session of [{started_at:iso(now),ended_at:iso(now-minute)},{started_at:'yesterday',ended_at:iso(now)},{started_at:iso(now-3*86400000),ended_at:iso(now)},{started_at:iso(now),ended_at:iso(now+3600000)}]) {
      assert.equal((await tool('finish',{request_id:'ideal_c_bad_session',claim_id:bad.claim_id,outcome:'completed',result:'x',session})).isError,true,JSON.stringify(session));
    }
    assert.equal((await admin('/get?id=ideal_c_bad_session&peek=1')).value.report,null);
  });

  await t.test('D10: the owner side reads the work\'s current publish grant; grants are validated, revocable and hidden from workers',async()=>{
    const request_id='ideal_c_authority';
    // Enrollment creates the relationship; here the fixture does it before the job is submitted.
    const {DatabaseSync}=await import('node:sqlite');
    const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'));
    db.prepare("INSERT INTO relationships(relationship_id,my_roles,counterpart_ref,pattern,continuity,onward,created_at) VALUES('rel_ideal_c','[\"requester\"]','dot','outbound_only','unknown','none',?)").run(new Date().toISOString());
    db.close();
    assert.equal((await submit(request_id)).status,200);
    const rel=(await admin('/relationships')).value.relationships.find(r=>r.counterpart_ref==='dot');
    assert.ok(rel,'the fixture worker has a relationship');
    const authority=async()=>(await admin(`/get?id=${request_id}&peek=1`)).value.publication_authority;
    assert.deepEqual(await authority(),{relationship_id:rel.relationship_id,ended:false,publish_grant:null},'no grant until the owner gives one');
    const set=grant=>admin('/relationships/publish',{relationship_id:rel.relationship_id,grant});
    for(const bad of ['org:x',['org:'],['repo:no-slash'],['org:ok','*'],Array.from({length:65},(_,i)=>'org:o'+i)]) assert.notEqual((await set(bad)).status,200,JSON.stringify(bad).slice(0,60));
    assert.deepEqual((await authority()).publish_grant,null,'a refused grant changes nothing');
    assert.equal((await admin('/relationships/publish',{relationship_id:'rel_missing',grant:['org:a']})).status,400);
    assert.equal((await set(['org:example-owner','repo:example-owner/example-repo'])).status,200);
    assert.deepEqual((await authority()).publish_grant,['org:example-owner','repo:example-owner/example-repo']);
    // A worker's own get never carries the owner's publication grant.
    assert.equal(Object.hasOwn(receipt(await tool('get',{request_id})),'publication_authority'),false);
    assert.equal((await set(null)).status,200);
    assert.equal((await authority()).publish_grant,null,'withdrawn');
    assert.equal((await set(['org:example-owner'])).status,200);
    assert.equal((await admin('/relationships/end',{relationship_id:rel.relationship_id})).status,200);
    assert.deepEqual(await authority(),{relationship_id:rel.relationship_id,ended:true,publish_grant:['org:example-owner']},'an ended relationship is shown as ended, so the owner side fails closed');
  });
});
