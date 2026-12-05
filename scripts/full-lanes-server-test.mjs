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

  // Fill the compact inventory with messages, not work, without occupying lanes.
  const messages=[];
  for(let i=0;i<50;i++) {
    const told=await admin('/tell',{text:`Synthetic compact inventory entry ${i}`});
    assert.equal(told.status,200);
    assert.equal(typeof told.body.message_id,'string');
    messages.push(told.body.message_id);
  }
  const hidden='req_outside_compact_inventory';
  assert.equal((await submit(hidden)).status,200);
  const logPath=path.join(home,'.local/state/dalan/requests.jsonl');
  const readLog=()=>fs.readFileSync(logPath,'utf8').trim().split('\n').map(line=>JSON.parse(line));
  const before=new Set(readLog().flatMap(row=>row.call_id?[row.call_id]:[]));
  const compact=parse(await rpc('list_pending'));
  assert.equal(compact.assignments.length,50);
  assert(compact.assignments.every(item=>item.kind==='message'));
  assert.equal(compact.ready_queued,1);
  assert.equal(compact.recommended_claims,1);
  const freshLog=readLog().filter(row=>row.call_id&&!before.has(row.call_id));
  const inbound=freshLog.filter(row=>row.kind==='mcp_inbound'&&row.tool==='list_pending');
  assert.equal(inbound.length,1);
  const listRecords=freshLog.filter(row=>row.kind==='list_pending_result'&&row.call_id===inbound[0].call_id);
  assert.equal(listRecords.length,1);
  const receipt=listRecords[0];
  assert.equal(receipt.worker,'dot');
  assert.equal(receipt.subject,'local-principal');
  assert.equal(receipt.ready_queued,compact.ready_queued);
  assert.equal(receipt.recommended_claims,compact.recommended_claims);
  const assertReadyHead=row=>assert.deepEqual(row.ready_head_ids,[hidden]);
  assert(!receipt.request_ids.includes(hidden));
  assert.throws(()=>assertReadyHead({...receipt,ready_head_ids:receipt.request_ids}),{code:'ERR_ASSERTION'});
  assertReadyHead(receipt);
  const selected=parse(await rpc('claim',{next:1,claimant:'fixture-buried',acquisition_id:'compact-inventory-witness'})).claims;
  assert.deepEqual(selected.map(grant=>grant.request_id),[hidden]);
  parse(await rpc('finish',{request_id:hidden,claim_id:selected[0].claim_id,outcome:'completed',result:'done'}));
  for(const message_id of messages)assert.equal((await admin('/untell',{message_id})).status,200);

  for(let i=0;i<10;i++) assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment('req_full_'+i)})).status,200);
  const listed=parse(await rpc('list_pending'));
  assert.equal(listed.free_lanes,8);
  // Reproduce the observed client: list, claim one by id, then follow the exact next call in the reply.
  const first=parse(await rpc('claim',{request_id:listed.assignments[0].request_id,claimant:'fixture'}));
  const earlyProgress=parse(await rpc('progress',{request_id:first.request_id,claim_id:first.claim_id,note:'starting'}));
  const held=[first,...(first.claims??[])];
  const next=/^claim with next=(\d+) now$/.exec(first.next_action??'');
  if(next) held.push(...parse(await rpc('claim',{next:Number(next[1]),claimant:'fixture',acquisition_id:'literal-first-cycle'})).claims);
  assert.ok(held.length>=6,`literal reply follower should hold at least 6 claims after first claim cycle; held ${held.length}`);
  // Released reply fields: claimable lanes and recommended claims sit between
  // free_lanes and ready_queued / after it, as separate facts from ready work.
  const check=(reply,free,ready,claimable,recommended)=>{
    assert.deepEqual(Object.keys(reply).slice(0,5),
      ['next_action','free_lanes','claimable_lanes','ready_queued','recommended_claims']);
    assert.equal(reply.free_lanes,free);
    assert.equal(reply.ready_queued,ready);
    if(claimable!==null) assert.equal(reply.claimable_lanes,claimable);
    assert.ok(reply.claimable_lanes<=reply.free_lanes,'claimable lanes cannot exceed free lanes');
    assert.equal(reply.recommended_claims,recommended);
    assert.ok(reply.recommended_claims<=Math.min(reply.claimable_lanes,reply.ready_queued),
      'recommended claims cannot exceed claimable lanes or ready work');
  };
  check(listed,8,10,8,8);
  // Seeded false readiness: the stale key order and an inflated recommendation must both be detected.
  assert.throws(()=>check({...listed,recommended_claims:listed.recommended_claims+1},8,10,8,8));
  assert.throws(()=>check({next_action:listed.next_action,free_lanes:8,ready_queued:10,
    claimable_lanes:8,recommended_claims:8},8,10,8,8));
  assert.equal(listed.next_action,'claim with next=8 now');
  check(first,7,9,7,7);
  check(earlyProgress,7,9,7,7);
  assert.equal(earlyProgress.next_action,'claim with next=7 now');
  const progress=parse(await rpc('progress',{request_id:first.request_id,claim_id:first.claim_id,note:'working'}));
  check(progress,0,2,0,0);
  assert.doesNotMatch(progress.next_action,/claim with next=/);
  const saturated=parse(await rpc('list_pending'));
  check(saturated,0,2,0,0);
  const noGrant=parse(await rpc('claim',{next:1,claimant:'fixture',acquisition_id:'fresh-saturated-cycle'}));
  assert.deepEqual(noGrant.claims,[]);
  check(parse(await rpc('list_pending')),saturated.free_lanes,saturated.ready_queued,0,0);
  // Authoritative holder identity is visible on the owner route, not in the public worker view.
  const ownerHeaders={'x-owner-capability':'synthetic-owner-capability'};
  const ownerSnapshot=async grant=>{
    const got=await admin('/get?id='+encodeURIComponent(grant.request_id)+'&peek=1',{},ownerHeaders);
    assert.equal(got.status,200);
    assert.equal(got.body.claim?.claim_id,grant.claim_id,'the active owner-visible holder changed');
    assert.equal(got.body.claim?.epoch,grant.epoch,'the holder epoch changed');
    return got.body;
  };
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
  const finished=parse(await rpc('finish',{request_id:first.request_id,claim_id:first.claim_id,outcome:'completed',result:'done'}));
  check(finished,1,2,1,1);
  const finishReceipt=finished.receipt_id ?? finished.report?.receipt_id;
  assert.equal(typeof finishReceipt,'string');
  assert.ok(finishReceipt);
  const observedFinish=parse(await rpc('get',{request_id:first.request_id}));
  const assertFinishReceipt=expected=>assert.equal(observedFinish.report?.receipt_id,expected);
  assert.throws(()=>assertFinishReceipt('deliberately-wrong-fixture-receipt'),{code:'ERR_ASSERTION'});
  assertFinishReceipt(finishReceipt);
  assert.equal(finished.next_action,'claim with next=1 now');
  const replacement=parse(await rpc('claim',{next:1,claimant:'fixture',acquisition_id:'literal-finish-cycle'}));
  check(replacement,0,1,0,0);
  assert.equal(replacement.claims.length,1);
  // Admission state wins over free capacity: never invite a claim during maintenance.
  const second=held[1];
  parse(await rpc('finish',{request_id:second.request_id,claim_id:second.claim_id,outcome:'completed',result:'done'}));
  const op={'x-operator-key':fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim()};
  assert.equal((await admin('/pause',{reason:'fixture'},op)).status,200);
  const paused=parse(await rpc('list_pending'));
  check(paused,1,1,null,0);
  assert.doesNotMatch(paused.next_action,/claim with next=/);
  assert.match(paused.next_action,/paused/);
  assert.equal((await admin('/resume',{},op)).status,200);
  assert.equal((await admin('/quiesce',{on:true},op)).status,200);
  const quiesced=parse(await rpc('list_pending'));
  check(quiesced,1,1,null,0);
  assert.doesNotMatch(quiesced.next_action,/claim with next=/);
  console.log('PASS literal batch reply follower fills eight lanes and refills after finish');
} finally {
  if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
  fs.rmSync(home,{recursive:true,force:true});
}
