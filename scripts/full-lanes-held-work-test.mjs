#!/usr/bin/env node
// v3 P8 / T17 (rows A-35, A-57): new-work admission is separate from held work's interaction and terminal return.
// With every new-work lane full, a held claim still reports progress, asks a clarification question, receives the answer and
// finishes; a stop request racing a finish keeps the result when the finish commits first and rejects the old attempt's
// authoritative finish when the revocation commits first. None of it needs a new grant, and a queued admission becomes a
// grant only through a fresh list_pending and claim.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'full-lanes-held-'));
const OWNER='synthetic-owner-capability',LANES=3;
const env={...fixtureEnv(home),HOME:home,DALAN_CATALOG_PROFILE:'batch-claim-v1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'300000'};
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify({max_claimed_outer_assignments:LANES,worker_lane_capacity:LANES}),{mode:0o600});
const server=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});
let output='',errors='',exited=false,port;
const closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
server.stderr.on('data',b=>errors+=b);
function admin(route,body,headers={}) {
  return new Promise((resolve,reject)=>{
    const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method:'POST',headers:{'content-type':'application/json',...headers}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(b)}));});q.on('error',reject);q.end(JSON.stringify(withConsumer(route,body)));
  });
}
let call=0,secret;
async function rpc(name,args={}) {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name,arguments:args}})});
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const refusal=r=>{assert.equal(r.isError,true,'expected a refusal: '+JSON.stringify(r));return r.content.map(c=>c.text).join('\n');};
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
const submit=async id=>assert.equal((await admin('/submit',{delivery:'none',owner_token:OWNER,assignment:assignment(id)})).status,200);
const owner={'x-owner-capability':OWNER};
const query=(sql,...p)=>{const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{readOnly:true,timeout:5000});try{return db.prepare(sql).all(...p);}finally{db.close();}};
const claimRows=()=>query('SELECT request_id,claim_id,state FROM claims ORDER BY rowid').map(r=>`${r.request_id}/${r.claim_id}/${r.state}`);
const statusOf=id=>query('SELECT status FROM assignments WHERE request_id=?',id)[0]?.status;
const reportOf=id=>query('SELECT outcome,claim_id FROM reports WHERE request_id=?',id)[0];
// A fresh poll, then a fresh batch claim: the only way a queued job becomes a grant.
async function admit(label,expected) {
  const listed=parse(await rpc('list_pending',{free_slots:1}));
  assert.equal(listed.free_lanes,1,label+': one lane is free');
  assert.match(listed.next_action,/claim with next=1 now/,label);
  const {claims}=parse(await rpc('claim',{next:listed.recommended_claims,claimant:'fixture',acquisition_id:'admit-'+label}));
  assert.deepEqual(claims.map(c=>c.request_id),[expected],label);
  return claims[0];
}
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  // W1-03: this route is recorded as starting eight jobs from one poll (an unrecorded route starts one).
  assert.equal((await admin('/pool',{op:'set_width',pool:'dot',width:8,evidence:'fixture: eight jobs start from one poll',generation:0},
    {'x-operator-key':fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim()})).status,200);
  const ids=['A','B','C','D','E','F'].map(x=>'req_held_'+x);
  for(const id of ids) await submit(id);

  // (a) Fill every new-work lane, then show that nothing more is offered and a new admission stays queued.
  const listed=parse(await rpc('list_pending',{free_slots:LANES}));
  assert.equal(listed.free_lanes,LANES);
  const {claims:first}=parse(await rpc('claim',{next:listed.recommended_claims,claimant:'fixture',acquisition_id:'fill'}));
  assert.deepEqual(first.map(c=>c.request_id),ids.slice(0,LANES));
  const [A,B,C]=first;
  const full=parse(await rpc('list_pending',{free_slots:LANES}));
  assert.equal(full.free_lanes,0);
  assert.equal(full.recommended_claims,0,'a full worker is offered no new grant');
  assert.doesNotMatch(full.next_action,/claim with next=/);
  const rows=claimRows();
  assert.equal(rows.length,LANES);
  const overClaim=parse(await rpc('claim',{next:1,claimant:'fixture',acquisition_id:'while-full'}));
  assert.deepEqual(overClaim.claims,[],'a claim while every lane is full grants nothing');
  assert.deepEqual(claimRows(),rows,'the refused admission wrote no claim row');
  for(const id of ids.slice(LANES)) assert.equal(statusOf(id),'queued',id+' stays queued');
  console.log('PASS full lanes offer and grant no new work');

  // (b) Held attempt A: progress, a clarification question, the owner's answer and a completed finish, all with every lane full.
  const progress=parse(await rpc('progress',{request_id:A.request_id,claim_id:A.claim_id,note:'working'}));
  assert.equal(progress.free_lanes,0);
  assert.deepEqual(claimRows(),rows,'progress needs no grant');
  // This catalog profile has no ask_question tool: a clarification is a QUESTION: progress note and the owner's answer is a note.
  const asked=parse(await rpc('progress',{request_id:A.request_id,claim_id:A.claim_id,note:'QUESTION: Which file?'}));
  assert.equal(asked.free_lanes,0,'a question is accepted while lanes are full');
  assert.deepEqual(claimRows(),rows,'a question needs no grant');
  assert.equal(query("SELECT 1 FROM progress WHERE request_id=? AND note LIKE 'QUESTION:%'",A.request_id).length,1,'the question is recorded');
  const answered=await admin('/note',{id:A.request_id,text:'Use src/a.mjs'},owner);
  assert.equal(answered.status,200,JSON.stringify(answered.body));
  const seen=parse(await rpc('get',{request_id:A.request_id,claim_id:A.claim_id}));
  assert.ok(JSON.stringify(seen).includes('Use src/a.mjs'),'the answer reaches the held claim: '+JSON.stringify(seen).slice(0,400));
  assert.deepEqual(claimRows(),rows,'receiving the answer needs no grant');
  assert.equal(parse(await rpc('list_pending',{free_slots:LANES})).free_lanes,0,'the lane stays held until finish');
  const done=parse(await rpc('finish',{request_id:A.request_id,claim_id:A.claim_id,outcome:'completed',result:'done A'}));
  assert.equal(done.free_lanes,1,'finish frees the lane');
  assert.equal(reportOf(A.request_id).outcome,'completed');
  assert.equal(claimRows().length,LANES,'finishing granted no new claim row');
  assert.equal(statusOf(ids[LANES]),'queued','finish does not hand the freed lane to queued work');
  // (e) part one: only a fresh list and claim turns the queued admission into a grant.
  const D=await admit('D',ids[LANES]);
  console.log('PASS held attempt asks, is answered and finishes with every lane full');

  // (c) Finish commits first, the stop request second: the result is preserved.
  const beforeB=claimRows();
  assert.equal(parse(await rpc('list_pending',{free_slots:LANES})).free_lanes,0,'lanes are full again');
  parse(await rpc('finish',{request_id:B.request_id,claim_id:B.claim_id,outcome:'completed',result:'done B'}));
  const late=await admin('/cancel',{id:B.request_id},owner);
  assert.equal(reportOf(B.request_id).outcome,'completed','a later cancel keeps the finished result: '+JSON.stringify(late));
  assert.equal(reportOf(B.request_id).claim_id,B.claim_id);
  assert.equal(statusOf(B.request_id)==='cancelled',false,'a finished job is not rewritten to cancelled');
  assert.equal(claimRows().length,beforeB.length,'finishing then cancelling wrote no claim row');
  const E=await admit('E',ids[LANES+1]);
  console.log('PASS finish before revoke preserves the result');

  // (d) The stop request commits first, then the old attempt's authoritative finish is refused.
  assert.equal(parse(await rpc('list_pending',{free_slots:LANES})).free_lanes,0,'lanes are full again');
  const stateBefore=JSON.stringify([statusOf(C.request_id),query('SELECT * FROM reports WHERE request_id=?',C.request_id)]);
  const stop=await admin('/cancel',{id:C.request_id},owner);
  assert.equal(stop.status,200,JSON.stringify(stop.body));
  const afterStop=JSON.stringify([statusOf(C.request_id),query('SELECT * FROM reports WHERE request_id=?',C.request_id)]);
  assert.notEqual(afterStop,stateBefore,'the cancel changed the job');
  const rowsBeforeLate=claimRows();
  const refused=refusal(await rpc('finish',{request_id:C.request_id,claim_id:C.claim_id,outcome:'completed',result:'late C'}));
  console.log('REFUSAL (d):',refused.replace(/\s+/g,' ').slice(0,300));
  assert.equal(JSON.parse(refused).error,'assignment_cancelled','the old attempt gets the existing typed cancellation refusal');
  assert.equal(JSON.stringify([statusOf(C.request_id),query('SELECT * FROM reports WHERE request_id=?',C.request_id)]),afterStop,'the refused finish did not change the job');
  assert.equal(query("SELECT 1 FROM reports WHERE request_id=? AND outcome='completed'",C.request_id).length,0,'no completed result for the revoked attempt');
  assert.deepEqual(claimRows(),rowsBeforeLate,'the refused finish wrote no claim row');
  console.log('PASS revoke before finish rejects the old attempt');

  // (e) part two: control calls granted nothing; the queued admission still waits for a fresh list and claim.
  assert.equal(statusOf(ids[LANES+2]),'queued');
  const F=await admit('F',ids[LANES+2]);
  assert.ok(D.claim_id&&E.claim_id&&F.claim_id);
  console.log('PASS queued admission is granted only by a new list_pending and claim');
} finally {
  if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
  fs.rmSync(home,{recursive:true,force:true});
}
