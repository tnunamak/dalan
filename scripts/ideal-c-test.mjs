#!/usr/bin/env node
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { workspaceRoot } from '../src/paths.mjs';
import { boundWorkerPinChecks, workerCheckPin } from '../src/worker-check-pin.mjs';
import { updateWorkerRepoPolicy } from '../src/workers.mjs';
import { publicOwnerDenial, requesterErrorFields } from '../src/requester-advice.mjs';
import { problemDocument } from '../src/http-problems.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

test('worker pin requires the tracked blobs in a clean checkout', t => {
  const root=path.join(os.homedir(),'.tmp');
  mkdirSync(root,{recursive:true});
  const checkout=mkdtempSync(path.join(root,'worker-pin-completeness-'));
  t.after(()=>rmSync(checkout,{recursive:true,force:true}));
  const git=(...args)=>execFileSync('git',['-C',checkout,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],
    {encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-q');
  writeFileSync(path.join(checkout,'fixture.mjs'),'// tracked source\n');
  git('add','fixture.mjs');
  git('commit','-qm','fixture source');
  const pin=git('rev-parse','HEAD'),blob=git('rev-parse','HEAD:fixture.mjs');
  const binding={request_id:'fixture_pin_check',claim_id:'claim_fixture',repository:'example/pin',selector:'node fixture.mjs'};
  assert.equal(workerCheckPin(checkout,pin,binding).state,'exact_source_resolved');
  rmSync(path.join(checkout,'.git','objects',blob.slice(0,2),blob.slice(2)));
  assert.equal(git('status','--porcelain'),'','the materialized file can still make Git report clean');
  assert.deepEqual(workerCheckPin(checkout,pin,binding),{
    state:'worker_checkout_incomplete',source:'worker_local_observation',
  });
});

test('finish intake does not refuse a pin receipt when the bridge mirror is unavailable', () => {
  const commit='a'.repeat(40);
  const run={command:'node fixture.mjs',exit_code:0,output_tail:'',source_pin:{
    request_id:'fixture_pin_intake',claim_id:'claim_fixture',repository:'example/pin',
    commit,tree:'b'.repeat(40),selector_sha256:'c'.repeat(64)}};
  const request={execution:'worker',assignment:{schema_version:1,request_id:'fixture_pin_intake',
    brief:'Run the pinned check.',expected_output:'Check receipt',execution_scope:'read-only',
    scope_paths:['.'],inputs:[{github_repo:'example/pin',base_sha:commit}]}};
  // No bridge mirror exists for this fixture; intake must still accept the
  // receipt as worker-reported and unverified, settling the tree later.
  assert.deepEqual(boundWorkerPinChecks([run],{request,requestId:'fixture_pin_intake',
    claimId:'claim_fixture',worker:'dot'}),
    [{...run.source_pin,run_index:0,exit_code:0,source:'worker_reported',bridge_verified:false}]);
});

test('ideal Dalan group c: run receipts, publication grant, session length', async t => {
  const root=path.join(os.homedir(),'.tmp');
  mkdirSync(root,{recursive:true});
  const home=mkdtempSync(path.join(root,'ideal-c-'));
  const source=path.join(home,'source'),workerCheckout=path.join(home,'worker-checkout');
  const git=(dir,...args)=>execFileSync('git',['-C',dir,'-c','user.name=Fixture','-c','user.email=fixture@example.invalid',...args],
    {encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git(home,'init','-q',source);
  writeFileSync(path.join(source,'fixture.mjs'),'// first commit\n');
  git(source,'add','.');git(source,'commit','-qm','first revision');
  git(home,'clone','-q','--no-local',source,workerCheckout);
  writeFileSync(path.join(source,'fixture.mjs'),'console.log("exact pin fixture check");\n');
  git(source,'commit','-qam','pinned revision');
  const pin=git(source,'rev-parse','HEAD');
  const child=spawn(process.execPath,['src/server.mjs'],{
    cwd:new URL('..',import.meta.url),
    env:fixtureEnv(home,{DALAN_BIND_HOST:'127.0.0.1',DALAN_PORT:'0',DALAN_LOOPBACK_PROBE_MS:'0',DALAN_DEV_ALLOW_UNAUTHENTICATED:'1',DALAN_GITHUB_URL_EXAMPLE_PIN:source}),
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
  const admin=(route,body,{asOwner=true,ownerToken=owner}={})=>new Promise((resolve,reject)=>{
    const req=request({socketPath:socket,path:route,method:body?'POST':'GET',headers:{
      'content-type':'application/json','x-owner-capability':ownerToken,...(asOwner?{'x-operator-key':operator}:{}),
    }},res=>{
      let data='';
      res.setEncoding('utf8');
      res.on('data',chunk=>{data+=chunk;});
      res.on('error',reject);
      res.on('end',()=>{try {resolve({status:res.statusCode,value:JSON.parse(data)});} catch(error){reject(error);}});
    });
    req.on('error',reject);
    req.setTimeout(5000,()=>req.destroy(new Error('fixture admin request timed out')));
    req.end(body?JSON.stringify(withConsumer(route,body)):undefined);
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
  const releaseFixtureClaim=async(request_id,claim_id)=>{
    assert.equal(typeof claim_id,'string','the fixture must receive an actual grant');
    const row=await admin(`/get?id=${request_id}&peek=1`);
    assert.equal(row.status,200,JSON.stringify(row.value));
    if(row.value.status!=='claimed') return;
    // A failed assertion must not strand this fixture's shared worker lane.
    // Normal assertions still observe the original exact worker receipt.
    receipt(await tool('finish',{request_id,claim_id,outcome:'blocked',summary:'reason: other, fixture stopped',result:'Test fixture stopped before it completed.'}));
  };
  const submit=(request_id,route='/submit',extra={})=>admin(route,{owner_token:owner,delivery:'none',...extra,assignment:{
    schema_version:1,request_id,brief:'Inspect the fixture.',inputs:[],expected_output:'Findings',execution_scope:'read-only',
  }});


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
    receipt(await tool('finish',{request_id:bare,claim_id:bareClaim.claim_id,outcome:'blocked',summary:'reason: tests_not_runnable, no shell',result:'no shell',run_limit:'provider withholds shell and network'}));
    const none=(await admin(`/get?id=${bare}&peek=1`)).value;
    assert.deepEqual(none.worker_runs,[]);
    assert.equal(none.worker_run_limit,'provider withholds shell and network');
  });

  await t.test('worker checks bind exact source to the held claim and selector with worker provenance',async t=>{
    const workers=path.join(config,'workers.json');
    const pinGrants=[];
    t.after(async()=>{
      try {
        for(const [requestId,claimId] of pinGrants) await releaseFixtureClaim(requestId,claimId);
      } finally { rmSync(workers,{force:true}); }
    });
    writeFileSync(workers,JSON.stringify({default_execution:'host',workers:{dot:{connections:[
      {issuer:'https://fixture.invalid',subject:'fixture',client_id:'fixture'}],repos:[],capabilities:['t3']}}}),{mode:0o600});
    updateWorkerRepoPolicy(workers,'dot','allow','example/pin');
    const request_id='ideal_c_exact_pin',repository='example/pin',selector='node fixture.mjs';
    const assignment={schema_version:1,request_id,brief:'Run the pinned check.',expected_output:'Check receipt',
      inputs:[{github_repo:repository,base_sha:pin}],execution_scope:'read-only',scope_paths:['.']};
    const mirror=path.join(workspaceRoot(home,{}),'mirrors','workers','dot','example','pin.git');
    mkdirSync(path.dirname(mirror),{recursive:true});
    git(home,'init','-q','--bare',mirror);
    git(mirror,'config','fetch.unpackLimit','1000');
    const submitted=await admin('/submit',{owner_token:owner,delivery:'none',execution:'worker',assignment});
    assert.equal(submitted.status,200,JSON.stringify(submitted.value));
    const pending=async()=>receipt(await tool('list_pending',{})).assignments.some(item=>item.request_id===request_id);
    assert.equal(await pending(),true,'the admission fetch makes the exact worker mirror offerable');
    const blob=git(source,'rev-parse',pin+':fixture.mjs');
    const object=path.join(mirror,'objects',blob.slice(0,2),blob.slice(2)),bytes=readFileSync(object);
    rmSync(object);
    const alternate=path.join(workspaceRoot(home,{}),'mirrors','workers','alternate','example','pin.git');
    mkdirSync(path.dirname(alternate),{recursive:true});
    git(home,'clone','-q','--bare',source,alternate);
    // Queue advice is cached; exact get/claim must independently refuse the incomplete same-worker pin.
    const hidden=await tool('get',{request_id});
    assert.equal(hidden.isError,true,'direct worker inspection cannot offer the incomplete job');
    const notReady=await tool('claim',{request_id,claimant:'fixture-pin'});
    assert.equal(notReady.isError,true);
    const missingMirror=await admin(`/get?id=${request_id}&peek=1`);
    assert.equal(missingMirror.status,200,JSON.stringify(missingMirror.value));
    assert.equal(missingMirror.value.status,'queued');
    assert.equal(missingMirror.value.claim??null,null,'named claiming cannot bypass the readiness guard');
    assert.equal(missingMirror.value.queue_blocker?.code,'pinned_source_unavailable');
    assert.equal(await pending(),false,'a verified incomplete pin is not offered even with a complete mirror for another worker');
    writeFileSync(object,bytes);
    const restored=await tool('get',{request_id});
    assert.notEqual(restored.isError,true,'direct worker inspection succeeds after exact same-worker repair');
    assert.equal(await pending(),true,'the same job becomes offerable once its restored pin is verified');
    const claim=receipt(await tool('claim',{request_id,claimant:'fixture-pin'}));
    const {claim_id}=claim;
    pinGrants.push([request_id,claim_id]);
    const held=receipt(await tool('get',{request_id}));
    assert.equal(held.status,'claimed');
    assert.equal(held.claim_lease.mode,'request_only');
    assert.equal(held.worker_check_readiness.state,'worker_runtime_pin_unverified');
    assert.equal(held.worker_check_readiness.runnable,false);
    const binding={request_id,claim_id,repository,selector};
    const observe=()=>workerCheckPin(workerCheckout,pin,binding);
    assert.equal(observe().state,'worker_pin_missing','the bridge mirror cannot vouch for the worker checkout');
    git(workerCheckout,'fetch','--no-tags',source,pin);
    assert.equal(observe().state,'worker_checkout_mismatch');
    git(workerCheckout,'checkout','-q','--detach',pin);
    git(workerCheckout,'update-index','--assume-unchanged','fixture.mjs');
    writeFileSync(path.join(workerCheckout,'fixture.mjs'),'// accidental local edit\n');
    assert.equal(observe().state,'worker_checkout_not_clean','HEAD and an index that hides changes cannot prove the checked-out tree');
    git(workerCheckout,'update-index','--no-assume-unchanged','fixture.mjs');
    git(workerCheckout,'restore','fixture.mjs');
    const observed=JSON.parse(execFileSync(process.execPath,['scripts/verify-worker-check-pin.mjs',
      workerCheckout,repository,pin,request_id,claim_id,selector],{encoding:'utf8'}));
    assert.equal(observed.state,'exact_source_resolved');
    assert.equal(observed.receipt.tree,git(workerCheckout,'rev-parse','HEAD^{tree}'));
    const output=execFileSync(process.execPath,['fixture.mjs'],{cwd:workerCheckout,encoding:'utf8'});
    assert.equal(output.trim(),'exact pin fixture check');
    const run={command:selector,exit_code:0,output_tail:output,source_pin:observed.receipt};
    const finish=(candidate=run)=>tool('finish',{request_id,claim_id,outcome:'completed',result:'tested',runs:[candidate]});
    const denied=async(candidate,code)=>{
      const reply=await finish(candidate);
      assert.equal(reply.isError,true,JSON.stringify(reply));
      assert.equal(reply.structuredContent.code,code);
    };
    await denied({...run,source_pin:{...run.source_pin,claim_id:'foreign_claim'}},'worker_pin_claim_mismatch');
    await denied({...run,source_pin:{...run.source_pin,commit:'a'.repeat(40)}},'worker_pin_input_mismatch');
    await denied({...run,command:'node different.mjs'},'worker_pin_selector_mismatch');
    assert.equal((await admin(`/get?id=${request_id}&peek=1`)).value.report,null);
    const first=receipt(await finish());
    const row=(await admin(`/get?id=${request_id}&peek=1`)).value;
    assert.deepEqual(row.report.workspace_evidence.worker_pin_checks,
      [{...observed.receipt,run_index:0,exit_code:0,source:'worker_reported',bridge_verified:false}]);
    assert.equal(row.worker_runs[0].source,'worker_reported');
    assert.deepEqual(row.checks,[],'worker observations cannot create host check credit');
    assert.equal(receipt(await finish()).receipt_id,first.receipt_id);
    await denied({...run,exit_code:1},'worker_pin_receipt_conflict');
    const {source_pin,...ordinaryRun}=run;
    await denied(ordinaryRun,'worker_pin_receipt_conflict');

    const missing='ideal_c_pin_missing';
    assert.equal((await admin('/submit',{owner_token:owner,delivery:'none',execution:'worker',
      assignment:{...assignment,request_id:missing}})).status,200);
    const missingClaim=receipt(await tool('claim',{request_id:missing,claimant:'fixture-pin-missing'}));
    pinGrants.push([missing,missingClaim.claim_id]);
    receipt(await tool('finish',{request_id:missing,claim_id:missingClaim.claim_id,outcome:'blocked',
      summary:'reason: pin_unavailable, approved source unavailable',result:'approved source unavailable',run_limit:'worker_pin_missing'}));
    const withheld=(await admin(`/get?id=${missing}&peek=1`)).value;
    assert.equal(withheld.worker_run_limit,'worker_pin_missing');
    assert.equal(withheld.report.workspace_evidence?.worker_pin_checks,undefined);
    assert.deepEqual(withheld.checks,[]);
  });

  await t.test('a pin the repository does not have is a typed yes_after_fix refusal and stores nothing',async t=>{
    const workers=path.join(config,'workers.json');
    t.after(()=>rmSync(workers,{force:true}));
    writeFileSync(workers,JSON.stringify({default_execution:'host',workers:{dot:{connections:[
      {issuer:'https://fixture.invalid',subject:'fixture',client_id:'fixture'}],repos:[],capabilities:['t3']}}}),{mode:0o600});
    updateWorkerRepoPolicy(workers,'dot','allow','example/pin');
    const request_id='ideal_c_unfetchable_pin';
    const refused=await admin('/submit',{owner_token:owner,delivery:'none',execution:'worker',assignment:{schema_version:1,request_id,
      brief:'Inspect the fixture.',expected_output:'Findings',execution_scope:'read-only',scope_paths:['.'],
      inputs:[{github_repo:'example/pin',base_sha:'f'.repeat(40)}]}});
    assert.equal(refused.status,400,JSON.stringify(refused.value));
    assert.equal(refused.value.request_certainty,'declined');
    assert.deepEqual(refused.value.reasons.map(r=>r.code),['pinned_source_unavailable'],JSON.stringify(refused.value));
    // The requester sees the closed cause, not the generic "No supported refusal detail" fallback.
    const fields=requesterErrorFields(Object.assign(new Error(refused.value.error),
      {kind:'http',http_status:refused.status,...refused.value}),{mutationSent:true});
    assert.equal(fields.cause_code,'pinned_source_unavailable');
    assert.equal(fields.acceptable,'yes_after_fix');
    const stored=await admin(`/get?id=${request_id}&peek=1`);
    assert.notEqual(stored.status,200,'nothing is stored');
    assert.equal(stored.value.request_id,undefined,JSON.stringify(stored.value));
  });

  await t.test('D14: typical hosted-session length from worker-reported sessions shows in track record and admission',async t=>{
    assert.ok(receipt(await tool('list_pending',{})).free_lanes>0,'prior fixtures must release their grants before the next case');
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
    // A claim and report alone are not a worker-reported session.
    await finishWithSession('ideal_c_claim_report_only',null,120);
    const noSession=await admission();
    assert.equal(noSession.session_length.source,'bridge_observed_acquisition_runs');
    assert.deepEqual(noSession.track_record.session_length,noSession.session_length);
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
    t.after(()=>releaseFixtureClaim('ideal_c_bad_session',bad.claim_id));
    const iso=ms=>new Date(ms).toISOString();
    for(const session of [{started_at:iso(now),ended_at:iso(now-minute)},{started_at:'yesterday',ended_at:iso(now)},{started_at:iso(now-3*86400000),ended_at:iso(now)},{started_at:iso(now),ended_at:iso(now+3600000)}]) {
      assert.equal((await tool('finish',{request_id:'ideal_c_bad_session',claim_id:bad.claim_id,outcome:'completed',result:'x',session})).isError,true,JSON.stringify(session));
    }
    assert.equal((await admin('/get?id=ideal_c_bad_session&peek=1')).value.report,null);
  });

  await t.test('A12-1: the ask for worker push is refused at submit unless the job\'s own asker names it, and nothing is stored',async()=>{
    const job=(request_id,extra={},assignment={})=>({owner_token:owner,delivery:'none',...extra,assignment:{
      schema_version:1,request_id,brief:'Inspect the fixture.',inputs:[],expected_output:'Findings',execution_scope:'read-only',...assignment}});
    const code=reply=>reply.value.reasons?.map(r=>r.code)??[reply.value.code];
    const stored=async id=>(await admin(`/get?id=${id}&peek=1`)).status===200;
    // Not a boolean, or inside the assignment text: refused with a coded reason, before anything is stored.
    const bad=await admin('/submit',job('a12_push_bad_value',{worker_push:'yes'}));
    assert.equal(bad.status,400,JSON.stringify(bad.value));assert.deepEqual(code(bad),['worker_push_invalid']);
    assert.equal(await stored('a12_push_bad_value'),false);
    const misplaced=await admin('/submit',job('a12_push_misplaced',{},{worker_push:true}));
    assert.equal(misplaced.status,400,JSON.stringify(misplaced.value));assert.deepEqual(code(misplaced),['worker_push_misplaced']);
    assert.equal(await stored('a12_push_misplaced'),false);
    const held=await admin('/submit',job('a12_push_after',{worker_push:true,after:'a12_push_owner_job'}));
    assert.equal(held.status,400,JSON.stringify(held.value));assert.equal(code(held)[0],'worker_push_route_unsupported');
    // The owner asks on an owner job; a requester without the operator key cannot touch that ask.
    assert.equal((await admin('/submit',job('a12_push_owner_job',{worker_push:true}))).status,200);
    const byRequester=await admin('/submit',job('a12_push_owner_job',{worker_push:true}),{asOwner:false});
    assert.equal(byRequester.status,400,JSON.stringify(byRequester.value));assert.deepEqual(code(byRequester),['worker_push_not_owner']);
    // The requester asks on its own job; the owner cannot set it there, and no retry can change it.
    assert.equal((await admin('/submit',job('a12_push_req_job',{worker_push:true}),{asOwner:false})).status,200);
    const byOwner=await admin('/submit',job('a12_push_req_job',{worker_push:true}));
    assert.equal(byOwner.status,400,JSON.stringify(byOwner.value));assert.deepEqual(code(byOwner),['worker_push_not_requester']);
    const dropped=await admin('/submit',job('a12_push_req_job',{worker_push:false}),{asOwner:false});
    assert.equal(dropped.status,400,JSON.stringify(dropped.value));assert.deepEqual(code(dropped),['worker_push_changed']);
    const exact=await admin('/submit',job('a12_push_req_job',{worker_push:true}),{asOwner:false});
    assert.equal(exact.status,200,JSON.stringify(exact.value));assert.equal(exact.value.duplicate,true);
    // A job that never asked cannot gain the ask on a retry.
    assert.equal((await admin('/submit',job('a12_push_plain'))).status,200);
    const added=await admin('/submit',job('a12_push_plain',{worker_push:true}));
    assert.equal(added.status,400,JSON.stringify(added.value));assert.deepEqual(code(added),['worker_push_changed']);
  });

  await t.test('D10: the owner side reads the work\'s current publish grant; grants are validated, revocable and hidden from workers',async()=>{
    const request_id='ideal_c_authority';
    // Enrollment creates the relationship; here the fixture does it before the job is submitted.
    const {DatabaseSync}=await import('node:sqlite');
    // The running bridge may hold a write lock for a moment; wait for it instead of failing at once.
    const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{timeout:10000});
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
    const revoked=await admin(`/get?id=${request_id}&peek=1`);
    assert.equal(revoked.status,400);
    assert.deepEqual(revoked.value,problemDocument(400,publicOwnerDenial()),'the ended requester cannot read its former publication grant');
  });

});
