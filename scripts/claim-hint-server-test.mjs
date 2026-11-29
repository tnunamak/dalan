#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { Store } from '../src/store.mjs';
import { finishProtocol } from '../src/protocol-finish.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'claim-hint-server-'));
const batchFixture=process.env.DALAN_BATCH_CLAIM_FIXTURE==='1';
const env={...fixtureEnv(home),HOME:home,DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'0'};
if(batchFixture) env.DALAN_CATALOG_PROFILE='batch-claim-v1';
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify({max_claimed_outer_assignments:4,worker_claim_hint:{dot:batchFixture?3:1}}),{mode:0o600});
if(batchFixture) fs.writeFileSync(path.join(home,'.config/dalan/workers.json'),JSON.stringify({
  workers:{dot:{connections:[{issuer:'https://issuer.test',subject:'local-principal',client_id:'fixture'}],finish_handoff:{wait_ms:0,only_when_empty:true}}}
}),{mode:0o600});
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
const ids=['req_claim_hint_1','req_claim_hint_2','req_claim_hint_3'];
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  if(batchFixture) {
    const servedGet=(await rpc('',{},'tools/list')).tools.find(t=>t.name==='get');
    assert.ok(servedGet.inputSchema.properties.claim_id,'batch-claim-v1 serves get.claim_id');
    const pendingIds=['a','b','c','d','e'].map(x=>'req_batch_'+x);
    const occupied=['req_batch_held1','req_batch_held2'];
    const skipped='req_batch_skipped',cancelled='req_batch_cancelled';
    for(const id of [...occupied,skipped,cancelled,...pendingIds]) {
      assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);
    }
    assert.equal((await admin('/cancel',{id:cancelled},{'x-owner-capability':'synthetic-owner-capability'})).status,200);
    const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{timeout:5000});
    try { db.prepare('UPDATE assignments SET skipped_at=? WHERE request_id=?').run(new Date().toISOString(),skipped); }
    finally { db.close(); }
    const catalog=await rpc(null,{},'tools/list');
    assert.match(catalog.tools.find(x=>x.name==='claim').description,/next.*free_lanes/);
    function assertBatchInstruction(reply, held, { expectsWork=true }={}) {
      assert.equal(typeof reply.next_action, 'string');
      const queuedAction=/^claim with next=(\d+) now$/.exec(reply.next_action);
      if(expectsWork) {
        assert.ok(queuedAction, reply.next_action);
        const next=Number(queuedAction[1]);
        assert.ok(next>0 && next<=Math.min(reply.free_lanes, reply.ready_queued, 8, 3-held), reply.next_action);
      } else {
        assert.equal(queuedAction,null,reply.next_action);
      }
      const legacyDirective=/\b(?:call claim|claim with next|claim more now|claim \S+ yourself)\b/i;
      for(const row of [reply,...(reply.claims??[])]) {
        const guidance=row.guidance??'';
        assert.doesNotMatch(guidance, legacyDirective,
          'only next_action may give an additional claim instruction: '+guidance);
      }
    }
    const one=parse(await rpc('claim',{request_id:occupied[0],claimant:'batch-worker'}));
    const two=parse(await rpc('claim',{request_id:occupied[1],claimant:'batch-worker'}));
    assert.equal(one.assignment.request_id,occupied[0]);
    assert.equal(Object.hasOwn(one,'claims'),false);
    assert.ok(two.claim_id);
    assertBatchInstruction(one,1);
    assertBatchInstruction(two,2);
    const listed=parse(await rpc('list_pending'));
    assertBatchInstruction(listed,2);
    assert.match(listed.guidance,/next_action/);
    const finished=parse(await rpc('finish',{request_id:one.request_id,claim_id:one.claim_id,outcome:'completed',result:'done'}));
    assertBatchInstruction(finished,1);
    assert.match(finished.guidance,/next_action/);
    assert.equal(Object.hasOwn(finished,'next_job'),false,'queued work should not be handed off');
    const inconsistent=await rpc('claim',{request_id:pendingIds[0],next:3,claimant:'batch-worker',acquisition_id:'bad-batch'});
    assert.equal(inconsistent.isError,true);
    assert.match(inconsistent.content[0].text,/exactly one/);
    const args={next:8,claimant:'batch-worker',acquisition_id:'fixture-batch'};
    const batch=parse(await rpc('claim',args));
    assert.deepEqual(batch.claims.map(x=>x.assignment.request_id),pendingIds.slice(0,3));
    assert.equal(new Set(batch.claims.map(x=>x.claim_id)).size,3);
    assert.equal(batch.free_lanes,0);
    assertBatchInstruction(batch,4,{expectsWork:false});
    const again=parse(await rpc('claim',args));
    assert.deepEqual(again.claims.map(x=>x.claim_id),batch.claims.map(x=>x.claim_id));
    assert.equal(again.retry,true,'a retry is marked as one');
    assert.equal(Object.hasOwn(batch,'retry'),false,'a first batch is not marked as a retry');
    // No lane is free now: a new id gets an empty first batch, and reusing that id is an error, never a silent empty batch.
    const empty=parse(await rpc('claim',{next:2,claimant:'batch-worker',acquisition_id:'reused-batch'}));
    assert.deepEqual(empty.claims,[]);
    const reused=await rpc('claim',{next:2,claimant:'batch-worker',acquisition_id:'reused-batch'});
    assert.equal(reused.isError,true);
    assert.match(reused.content[0].text,/fresh acquisition_id/);
    const remaining=parse(await rpc('list_pending')).assignments.filter(x=>pendingIds.includes(x.request_id));
    assert.deepEqual(remaining.map(x=>x.request_id),pendingIds.slice(3));
    assert.equal(parse(await rpc('get',{request_id:skipped})).status,'queued');
    assert.equal(parse(await rpc('get',{request_id:cancelled})).status,'cancelled');
    console.log('PASS batch claim: actual MCP catalogue, guidance, capacity, order, exclusions, retries and single replies');
  } else {
  for(const id of ids)assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);
  // worker_claim_hint {dot:1}: three jobs queued and several lanes free, yet the bridge suggests one claim and says so.
  const listed=parse(await rpc('list_pending'));
  assert.ok(listed.free_lanes>1,'free_lanes stays the bridge limit: '+listed.free_lanes);
  assert.match(listed.guidance,/Hold at most 1 claims at once/);
  assert.match(listed.guidance,/progress at least every 3 minutes/);
  assert.doesNotMatch(listed.guidance,/up to free_lanes/);
  assert.equal(listed.next_queued.length,1);
  assert.equal(listed.next_queued[0].request_id,ids[0]);
  // the claim itself is never refused by the hint, and its guidance changes
  const beforeClaim='synthetic note before claim';
  assert.equal((await admin('/note',{id:ids[0],text:beforeClaim},{'x-owner-capability':'synthetic-owner-capability'})).status,200);
  const first=parse(await rpc('claim',{request_id:ids[0],claimant:'fixture-worker'}));
  assert.deepEqual(first.owner_notes.map(note=>note.text),[beforeClaim]);
  assert.deepEqual(parse(await rpc('get',{request_id:ids[0]})).owner_notes,first.owner_notes);
  assert.match(first.guidance,/at 1, finish one first/);
  assert.doesNotMatch(first.guidance,/claim more now\.$/);
  assert.equal('next_queued' in first,false,'holding the hinted number of claims: no next suggestion');
  const second=parse(await rpc('claim',{request_id:ids[1],claimant:'fixture-worker'}));
  assert.ok(second.claim_id,'the hint refuses nothing');
  assert.doesNotMatch(first.guidance,/Check owner_notes.*with get before finishing/);
  const noteText='synthetic note arriving after claim';
  assert.equal((await admin('/note',{id:first.request_id,text:noteText},{'x-owner-capability':'synthetic-owner-capability'})).status,200);
  const finishArgs={request_id:first.request_id,claim_id:first.claim_id,outcome:'completed',result:'done'};
  const notice=parse(await rpc('finish',finishArgs));
  assert.equal(notice.code,'unseen_owner_notes');
  assert.equal(notice.status,'claimed');
  assert.equal(notice.terminal,false);
  assert.equal(notice.owner_notes.length,1);
  assert.equal(notice.owner_notes[0].text,noteText);
  assert.equal(notice.receipt_id,undefined);
  const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{timeout:5000});
  try {
    assert.equal(db.prepare('SELECT status FROM assignments WHERE request_id=?').get(first.request_id).status,'claimed');
    assert.equal(db.prepare('SELECT receipt_id FROM reports WHERE request_id=?').get(first.request_id),undefined);
  } finally { db.close(); }
  const newestNote='synthetic note between refused finish and retry';
  assert.equal((await admin('/note',{id:first.request_id,text:newestNote},{'x-owner-capability':'synthetic-owner-capability'})).status,200);
  const repeatedNotice=parse(await rpc('finish',finishArgs));
  assert.equal(repeatedNotice.code,'unseen_owner_notes');
  assert.deepEqual(repeatedNotice.owner_notes.map(note=>note.text),[newestNote]);
  assert.equal(repeatedNotice.receipt_id,undefined);
  assert.ok(parse(await rpc('finish',finishArgs)).receipt_id);
  assert.ok(parse(await rpc('finish',{...finishArgs,request_id:second.request_id,claim_id:second.claim_id})).receipt_id);
  console.log('PASS claim hint: list_pending and claim tell the worker to hold the hinted number of claims; nothing is refused');
  }
} finally {
  if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
  if(process.env.KEEP_TEST_FIXTURES!=='1') fs.rmSync(home,{recursive:true,force:true});
}
if(!batchFixture) {
  const result=spawnSync(process.execPath,[new URL(import.meta.url).pathname],{env:{...process.env,DALAN_BATCH_CLAIM_FIXTURE:'1'},stdio:'inherit',timeout:30000});
  if(result.error) throw result.error;
  assert.equal(result.status,0,'opt-in MCP fixture failed');
}

if(!batchFixture) {
  // Exercise the protocol finish adapter with the actual note storage, but no
  // artifacts or effectful binding: the note must return before that boundary.
  const protocolStore=new Store(':memory:');
  try {
    const id='req_protocol_owner_note',subject='local-principal',worker='dot';
    protocolStore.submit(assignment(id),{mode:'none'},null,'owner');
    const claim=protocolStore.claim(id,'fixture-worker',subject,1,null,worker);
    protocolStore.isProtocolJob=()=>true;
    protocolStore.assertFinishClaim=()=>protocolStore.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
    protocolStore.protocolRevision=()=>7;
    protocolStore.protocolMutationInTransaction=()=>assert.fail('must not bind with unread notes');
    const insert=protocolStore.db.prepare('INSERT INTO owner_notes(id,request_id,at,text) VALUES(?,?,?,?)');
    const finish=()=>finishProtocol(protocolStore,id,claim.claim_id,'completed','done',
      JSON.stringify({source:'fixture',policy:'fixture'}),subject,null,worker,{key:'test',revision:7,args:{artifact_ids:[]}});
    for(const n of [1,2]) {
      insert.run('fixture-note-'+n,id,new Date().toISOString(),'note '+n);
      const notice=finish();
      assert.equal(notice.code,'unseen_owner_notes');
      assert.equal(notice.revision,7);
      assert.deepEqual(notice.owner_notes.map(note=>note.text),['note '+n]);
      assert.equal(notice.receipt_id,undefined);
    }
  } finally {protocolStore.db.close();}
  // Supply the stale availability observed before an async preflight; the
  // actual Store claim below still sees the occupied lane and refuses it.
  const store=new Store(':memory:');
  try {
    const held='req_batch_capacity_holder', ready='req_batch_capacity_ready';
    for(const id of [held,ready]) store.submit(assignment(id),{mode:'none'},null,'owner');
    const subject='local-principal',worker='dot',claimant='batch-worker';
    const occupy=store.claim(held,claimant,subject,1,null,worker);
    const calls=[];
    const grant=async (id,perJob,kind)=>{
      calls.push({id,kind});
      return store.claim(id,claimant,subject,1,null,worker,perJob);
    };
    const options={next:2,available:2,worker,subject,connectionId:null,claimant,acquisitionId:'capacity-retry',leaseMs:undefined};
    assert.deepEqual(await store.claimBatch(options,grant),{claims:[],retry:false});
    assert.deepEqual(calls,[{id:ready,kind:'queued'}]);
    assert.equal(store.get(ready).status,'queued');
    store.finish(held,occupy.claim_id,'completed','done','done',subject,null,worker);
    const resumed=await store.claimBatch(options,grant);
    assert.equal(resumed.retry,true);
    assert.deepEqual(resumed.claims.map(row=>row.request_id),[ready]);
    assert.deepEqual(calls,[{id:ready,kind:'queued'},{id:ready,kind:'queued'}]);
    const recovered=await store.claimBatch(options,grant);
    assert.deepEqual(recovered.claims.map(row=>row.claim_id),resumed.claims.map(row=>row.claim_id));
    store.finish(ready,resumed.claims[0].claim_id,'completed','done','done',subject,null,worker);
    await assert.rejects(store.claimBatch(options,grant),/fresh acquisition_id/);
    console.log('PASS a persisted nonempty batch with zero grants can retry the same plan');
  } finally {store.db.close();}
}
