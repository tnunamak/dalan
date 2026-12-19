#!/usr/bin/env node
// A-15: capacity advice is advice, never an authority. A worker that declares N free slots can hold N claims
// even when every advisory number the bridge holds for it (the worker_claim_hint, the undeclared-poll advice,
// the single-seat route width before a record) is lower than N.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { describePullOffer } from '../src/pull-pacing.mjs';
import { withConsumer } from './lib/test-consumer.mjs';

const N=4, ADVISED_HINT=1;

// The pure offer: advice never replaces a declared number, whatever it says.
for(const advised of [0,1,N-1]) {
  const offer=describePullOffer({declared:N,advised,free:N,available:N,ready:N});
  assert.equal(offer.evidence.declared_worker_free_slots,N);
  assert.equal(offer.evidence.advised_worker_free_slots,null,'a declared poll reports no advice as a limit');
  assert.equal(offer.evidence.effective_worker_slots,N,`advice ${advised} must not shrink declared slots`);
  assert.equal(offer.next,N);
}
assert.equal(describePullOffer({declared:undefined,advised:1,free:N,available:N,ready:N}).evidence.advised_worker_free_slots,1,
  'advice is labelled advised_worker_free_slots only when nothing was declared');

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'advice-not-authority-'));
const env={...fixtureEnv(home),DALAN_W1_LIVE:'1',HOME:home,DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_RESUME_IDLE_MS:'0',DALAN_CATALOG_PROFILE:'batch-claim-v1'};
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify({max_claimed_outer_assignments:N,worker_claim_hint:{dot:ADVISED_HINT}}),{mode:0o600});
fs.writeFileSync(path.join(home,'.config/dalan/workers.json'),JSON.stringify({
  workers:{dot:{connections:[{issuer:'https://issuer.test',subject:'local-principal',client_id:'fixture'}],finish_handoff:{wait_ms:0,only_when_empty:true}}}
}),{mode:0o600});
const server=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,detached:true,stdio:['ignore','pipe','pipe']});
let output='',errors='',exited=false,port,secret,call=0;
const closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on (?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
server.stderr.on('data',b=>errors+=b);
const admin=(route,body,headers={})=>new Promise((resolve,reject)=>{
  const q=http.request({socketPath:path.join(home,'.local/share/dalan/admin.sock'),path:route,method:'POST',headers:{'content-type':'application/json',...headers}},r=>{let b='';r.on('data',x=>b+=x);r.on('end',()=>resolve({status:r.statusCode,body:JSON.parse(b)}));});
  q.on('error',reject);q.end(JSON.stringify(withConsumer(route,body)));
});
async function rpc(name,args={}) {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'tools/call',params:{name,arguments:args}})});
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await new Promise(r=>setTimeout(r,25));
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const ids=Array.from({length:N+1},(_,i)=>`req_advice_${i}`);
  for(const id of ids)assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);

  // Advice exists and is lower than N: an undeclared poll gets advice only, below N before the route has a width record.
  const advisory=parse(await rpc('list_pending'));
  assert.equal(advisory.demand_source,'hosted_advice');
  assert.equal(advisory.claim_offer.declared_worker_free_slots,null);
  assert.ok(advisory.claim_offer.advised_worker_free_slots!==null,'an undeclared poll labels its number as advised');
  assert.ok(advisory.recommended_claims<N,`advice (${advisory.recommended_claims}) must be below the declared ${N} for this test to bite`);

  const owner=fs.readFileSync(path.join(home,'.config/dalan/operator.key'),'utf8').trim();
  const width=await admin('/pool',{op:'set_width',pool:'dot',width:N,evidence:'fixture: N jobs start from one poll',generation:0},{'x-operator-key':owner});
  assert.equal(width.status,200);

  // The declared poll: advice is not reported as a limit, the effective slots are the declared N.
  const declared=parse(await rpc('list_pending',{free_slots:N}));
  assert.equal(declared.demand_source,'worker_declared');
  assert.equal(declared.claim_offer.declared_worker_free_slots,N);
  assert.equal(declared.claim_offer.advised_worker_free_slots,null,'advice is not offered as a limit once the worker declares slots');
  assert.equal(declared.claim_offer.effective_worker_slots,N);
  // A route-width record is bound to a live paired connection (r091-v3-w1-route-width): this unpaired local caller gets one seat per
  // poll, whatever it declares. Declared slots still stand in the evidence; the limit comes from the route, not from advice.
  assert.equal(declared.recommended_claims,1,'the unpaired caller gets one seat per poll, not the declared slots');
  assert.equal(declared.claim_offer.route_width.source,'unqualified_connection');

  // The claim outcome: one seat per poll, but nothing is refused or deferred for the advice; N polls hold all N declared slots.
  const batch=parse(await rpc('claim',{next:N,claimant:'fixture-worker',acquisition_id:'advice-not-authority'}));
  assert.equal(batch.claims.length,1,'the unpaired poll receives one grant');
  assert.equal(batch.acquisition_receipt.route_width.source,'unqualified_connection');
  assert.deepEqual(batch.acquisition_receipt.slots.slice(1).map(s=>s.reason),Array(N-1).fill('reservation_width'),'the extra slots are refused for the route width, not for advice');
  const claims=[...batch.claims];
  for(let i=1;i<N;i++) {
    const more=parse(await rpc('claim',{next:N,claimant:'fixture-worker',acquisition_id:`advice-not-authority-${i}`}));
    assert.equal(more.claims.length,1,`poll ${i+1} receives one grant`);
    claims.push(...more.claims);
  }
  assert.equal(claims.length,N,'a worker keeps all its declared slots');
  assert.equal(new Set(claims.map(c=>c.claim_id)).size,N);
  assert.equal(parse(await rpc('claim',{next:N,claimant:'fixture-worker',acquisition_id:'advice-not-authority-full'})).free_lanes,0);
  for(const id of claims.map(c=>c.request_id??c.assignment.request_id))assert.equal(parse(await rpc('get',{request_id:id})).status,'claimed');
  assert.equal(parse(await rpc('get',{request_id:ids[N]})).status,'queued','only the extra job beyond N waits');
  console.log(`PASS advice is not authority: ${N} declared slots all granted while advice was ${advisory.recommended_claims} and the claim hint ${ADVISED_HINT}`);
} finally {
  if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
  if(process.env.KEEP_TEST_FIXTURES!=='1') fs.rmSync(home,{recursive:true,force:true});
}
