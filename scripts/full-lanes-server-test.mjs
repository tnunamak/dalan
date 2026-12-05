#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'full-lanes-server-'));
const env={...fixtureEnv(home),HOME:home,DALAN_CATALOG_PROFILE:'batch-claim-v1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'300000'};
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify({max_claimed_outer_assignments:8,worker_lane_capacity:8}),{mode:0o600});
const server=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});
let output='',errors='',exited=false,port;
const closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
server.stderr.on('data',b=>errors+=b);
function admin(route,body,headers={}) {
  return new Promise((resolve,reject)=>{
    const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method:'POST',headers:{'content-type':'application/json',...headers}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(b)}));});q.on('error',reject);q.end(JSON.stringify(body));
  });
}
let call=0,secret;
async function rpc(name,args={},method='tools/call') {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method,params:method==='tools/list'?{}:{name,arguments:args}})});
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const submit=id=>admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)});
  assert.equal((await submit('req_collision')).status,200);
  // Independent acquisitions see the same ready work before either claims.
  for (const reply of await Promise.all([rpc('list_pending'),rpc('list_pending')])) {
    assert.equal(parse(reply).assignments[0].request_id,'req_collision');
  }
  const winner={next:1,claimant:'fixture-winner',acquisition_id:'collision-winner-cycle'};
  const rival={next:1,claimant:'fixture-rival',acquisition_id:'collision-empty-cycle'};
  const [won]=parse(await rpc('claim',winner)).claims;
  assert.equal(won.request_id,'req_collision');
  const stale=await rpc('claim',{request_id:won.request_id,claimant:rival.claimant,acquisition_id:'collision-named-cycle'});
  assert.equal(stale.isError,true);
  assert.equal(JSON.parse(stale.content[0].text).error,'claim_busy');
  assert.deepEqual(parse(await rpc('claim',rival)).claims,[]);
  assert.equal(parse(await rpc('list_pending')).ready_queued,0);

  assert.equal((await submit('req_after_collision')).status,200);
  const retry=await rpc('claim',rival);
  assert.equal(retry.isError,true);
  assert.match(retry.content[0].text,/acquisition_id was already used/);
  const refreshed=parse(await rpc('list_pending'));
  assert.equal(refreshed.assignments[0].request_id,'req_after_collision');
  const [following]=parse(await rpc('claim',{...rival,acquisition_id:'collision-new-cycle'})).claims;
  assert.equal(following.request_id,'req_after_collision');
  const [replayed]=parse(await rpc('claim',winner)).claims;
  assert.equal(replayed.claim_id,won.claim_id);
  assert.equal(replayed.epoch,won.epoch);
  for (const grant of [won,following]) {
    parse(await rpc('finish',{request_id:grant.request_id,claim_id:grant.claim_id,outcome:'completed',result:'done'}));
  }
  console.log('PASS stale named claim keeps its refusal and a fresh batch acquires only after a re-list');

  for(let i=0;i<10;i++) assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment('req_full_'+i)})).status,200);
  const listed=parse(await rpc('list_pending',{free_slots:8}));
  assert.equal(listed.free_lanes,8);
  assert.equal(listed.demand_source,'worker_declared');
  const {claims:held}=parse(await rpc('claim',{next:listed.recommended_claims,claimant:'fixture',acquisition_id:'declared-first-cycle'}));
  assert.equal(held.length,8);
  const [first]=held;
  const check=(reply,free,ready)=>{
    assert.deepEqual(Object.keys(reply).slice(0,3),['next_action','free_lanes','ready_queued']);
    assert.equal(reply.free_lanes,free);
    assert.equal(reply.ready_queued,ready);
  };
  check(listed,8,10);
  assert.equal(listed.next_action,'claim with next=8 now');
  const progress=parse(await rpc('progress',{request_id:first.request_id,claim_id:first.claim_id,note:'working'}));
  check(progress,0,2);
  assert.doesNotMatch(progress.next_action,/claim with next=/);
  const saturated=parse(await rpc('list_pending'));
  check(saturated,0,2);
  const noGrant=parse(await rpc('claim',{next:1,claimant:'fixture',acquisition_id:'fresh-saturated-cycle'}));
  assert.deepEqual(noGrant.claims,[]);
  check(parse(await rpc('list_pending')),saturated.free_lanes,saturated.ready_queued);
  // Authoritative holder identity is visible on the owner route, not in the public worker view.
  const ownerHeaders={'x-owner-capability':'synthetic-owner-capability'};
  const ownerPeek=async grant=>{
    const got=await admin('/get?id='+encodeURIComponent(grant.request_id)+'&peek=1',{},ownerHeaders);
    assert.equal(got.status,200);
    return got.body;
  };
  const ownerSnapshot=async grant=>{
    const body=await ownerPeek(grant);
    assert.equal(body.claim?.claim_id,grant.claim_id,'the active owner-visible holder changed');
    assert.equal(body.claim?.epoch,grant.epoch,'the holder epoch changed');
    return body;
  };
  const readyIds=view=>view.assignments.filter(row=>row.kind==='assignment').map(row=>row.request_id);
  const readyBeforeNote=readyIds(saturated);
  assert.equal((await ownerSnapshot(first)).status,'claimed');
  const note='Synthetic owner note while all lanes remain held';
  const posted=await admin('/note',{id:first.request_id,text:note},ownerHeaders);
  assert.equal(posted.status,200);
  const current=parse(await rpc('get',{request_id:first.request_id,claim_id:first.claim_id}));
  const sibling=parse(await rpc('get',{request_id:held[1].request_id,claim_id:held[1].claim_id}));
  assert.equal(Object.hasOwn(current.claim,'claim_id'),false,'worker view must not disclose claim ids');
  assert.ok(current.owner_notes.some(row=>row.text===note),'held job did not receive its owner note');
  assert.ok(!sibling.owner_notes.some(row=>row.text===note),'owner note crossed to another held job');
  assert.equal((await ownerSnapshot(first)).status,'claimed');
  const afterNote=parse(await rpc('progress',{request_id:first.request_id,claim_id:first.claim_id,note:'still working on the original grant'}));
  assert.equal(afterNote.free_lanes,saturated.free_lanes);
  assert.equal(afterNote.ready_queued,saturated.ready_queued);
  const original=await ownerSnapshot(first);
  assert.equal(original.status,'claimed');
  assert.equal(original.report ?? null,null);
  const beforeFinish=parse(await rpc('list_pending'));
  check(beforeFinish,0,2);
  assert.deepEqual(readyIds(beforeFinish),readyBeforeNote,'owner note changed the waiting jobs');
  const result='Synthetic completion of the original saturated grant';
  const finished=parse(await rpc('finish',{request_id:first.request_id,claim_id:original.claim.claim_id,outcome:'completed',result}));
  check(finished,1,2);
  const receipt=finished.receipt_id ?? finished.report?.receipt_id;
  assert.equal(typeof receipt,'string');assert.ok(receipt);
  const observed=await ownerPeek(first);
  assert.equal(observed.status,'finished');
  assert.equal(observed.report?.result,result);
  const assertReceipt=expected=>assert.equal(observed.report?.receipt_id,expected);
  assert.throws(()=>assertReceipt('deliberately-wrong-fixture-receipt'),{code:'ERR_ASSERTION'});
  assertReceipt(receipt);
  assert.equal((await ownerPeek(first)).report?.receipt_id,receipt,'the same owner recovers the same result on repeat peek');
  // Use a fresh transport request to replay the identical finish after the
  // owner has already observed the terminal result on the passive route.
  const reconnect=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{
    method:'POST',headers:{'content-type':'application/json',connection:'close'},
    body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name:'finish',
      arguments:{request_id:first.request_id,claim_id:original.claim.claim_id,outcome:'completed',result}}})
  });
  assert.equal(reconnect.status,200);
  assert.equal(reconnect.headers.get('connection'),'close');
  const reconnectedFinish=parse((await reconnect.json()).result);
  assert.equal(reconnectedFinish.duplicate,true,'reconnect must replay rather than finish again');
  assert.equal(reconnectedFinish.receipt_id,receipt);
  assert.equal(reconnectedFinish.deferred??false,false);
  assert.ok(!(reconnectedFinish.owner_notes??[]).some(row=>row.text===note),'finish replay must not return the already-read note');
  assert.ok(!reconnectedFinish.next_job,'finish replay must not grant another job');
  const recovered=await ownerSnapshot(first);
  assert.equal(recovered.status,'finished');
  assert.equal(recovered.report?.receipt_id,receipt);
  assert.equal(recovered.report?.result,result);
  const ownerNotes=body=>body.owner_notes.filter(row=>row.text===note).map(row=>row.id);
  assert.equal(ownerNotes(observed).length,1);
  assert.deepEqual(ownerNotes(recovered),ownerNotes(observed),'passive owner recovery must not duplicate note delivery');
  assert.deepEqual(recovered.lifecycle_events.filter(row=>row.type==='completed'),
    observed.lifecycle_events.filter(row=>row.type==='completed'),'the original completion must remain the only completion');
  const afterReplay=parse(await rpc('list_pending'));
  check(afterReplay,1,2);
  assert.deepEqual(readyIds(afterReplay),readyBeforeNote,'replay must not change ready work or grant the freed lane');
  const siblingAfter=await ownerSnapshot(held[1]);
  assert.equal(siblingAfter.status,'claimed');
  assert.equal(siblingAfter.report ?? null,null);
  const siblingWorkerAfter=parse(await rpc('get',{request_id:held[1].request_id,claim_id:held[1].claim_id}));
  assert.ok(!siblingWorkerAfter.owner_notes.some(row=>row.text===note),'the completed job note became visible on a sibling');
  assert.equal(siblingWorkerAfter.report ?? null,null);
  assert.equal(finished.free_lanes-saturated.free_lanes,1);
  const refill=parse(await rpc('list_pending',{free_slots:1}));
  check(refill,1,2);
  assert.deepEqual(readyIds(refill),readyBeforeNote,'finish released a lane without replacing the waiting jobs');
  assert.equal(refill.next_action,'claim with next=1 now');
  const replacement=parse(await rpc('claim',{next:refill.recommended_claims,claimant:'fixture',acquisition_id:'declared-finish-cycle'}));
  check(replacement,0,1);
  assert.equal(replacement.claims.length,1);
  // Admission state wins over free capacity: never invite a claim during maintenance.
  const second=held[1];
  parse(await rpc('finish',{request_id:second.request_id,claim_id:second.claim_id,outcome:'completed',result:'done'}));
  const op={'x-operator-key':fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim()};
  assert.equal((await admin('/pause',{reason:'fixture'},op)).status,200);
  const paused=parse(await rpc('list_pending'));
  check(paused,1,1);
  assert.doesNotMatch(paused.next_action,/claim with next=/);
  assert.match(paused.next_action,/paused/);
  assert.equal((await admin('/resume',{},op)).status,200);
  assert.equal((await admin('/quiesce',{on:true},op)).status,200);
  const quiesced=parse(await rpc('list_pending'));
  check(quiesced,1,1);
  assert.doesNotMatch(quiesced.next_action,/claim with next=/);
  console.log('PASS eight declared slots fill and refill only on worker demand');
} finally {
  if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
  fs.rmSync(home,{recursive:true,force:true});
}
