#!/usr/bin/env node
import assert from 'node:assert/strict';
import {withConsumer} from './lib/test-consumer.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';

const repo=path.resolve(new URL('..',import.meta.url).pathname);
const root=process.env.DOT_BRIDGE_TEST_TMP||path.join(os.homedir(),'.tmp');fs.mkdirSync(root,{recursive:true});
const home=fs.mkdtempSync(path.join(root,'worker-starvation-live-'));
const env={...fixtureEnv(home),HOME:home,DALAN_CATALOG_PROFILE:'batch-claim-v1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_T3_DRY_RUN:'1',DOT_BRIDGE_ALLOW_PRIVATE_WEBHOOKS:'1',DOT_BRIDGE_RESUME_IDLE_MS:'300000'};
fs.mkdirSync(path.join(home,'.config/dalan'),{recursive:true,mode:0o700});
fs.writeFileSync(path.join(home,'.config/dalan/limits.json'),JSON.stringify({max_claimed_outer_assignments:8,worker_lane_capacity:8}),{mode:0o600});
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
async function rpc(name,args={},method='tools/call') {
  const r=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method,params:method==='tools/list'?{}:{name,arguments:args}})});
  const b=await r.json();assert.equal(r.status,200,JSON.stringify(b));return b.result;
}
const parse=r=>{assert.equal(r.isError,false,JSON.stringify(r));return JSON.parse(r.content[0].text);};
const assignment=request_id=>({schema_version:1,request_id,brief:'Synthetic fixture',inputs:[],expected_output:'One line',execution_scope:'read-only'});
let webhook;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
try {
  const deadline=Date.now()+10000;
  while(!port&&!exited&&Date.now()<deadline)await sleep(25);
  assert.ok(port,'isolated server did not become ready: '+errors);
  secret=fs.readFileSync(path.join(home,'.config/dalan/env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
  const rows=()=>{
    const db=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'),{readOnly:true});
    try {return db.prepare('SELECT worker,state,end_ms-start_ms AS ms FROM worker_starvation_intervals').all();}
    finally {db.close();}
  };
  // A live subscription for the polling worker, as a hosted worker has.
  webhook=http.createServer(async(req,res)=>{let b='';for await(const c of req)b+=c;const v=JSON.parse(b);
    if(v.type==='verification')res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({challenge:v.challenge}));else res.writeHead(204).end();});
  await new Promise(r=>webhook.listen(0,'127.0.0.1',r));
  const subscribed=await (await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:++call,method:'events/subscribe',params:{name:'assignment.available',arguments:{},delivery:{mode:'webhook',url:`http://127.0.0.1:${webhook.address().port}/hook`,secret:`whsec_${randomBytes(32).toString('base64')}`}}})})).json();
  const sub=subscribed.result;
  assert.ok(sub.id,'subscription failed');
  for(const id of ['req_starve_a','req_starve_b'])
    assert.equal((await admin('/submit',{delivery:'none',owner_token:'synthetic-owner-capability',assignment:assignment(id)})).status,200);

  // No declaration: the poll carries no demand, so no capacity is inferred and no row appears.
  for(let i=0;i<3;i++){
    const r=parse(await rpc('list_pending'));
    assert.equal(r.demand_source,'hosted_advice');
    await sleep(1100);
  }
  assert.deepEqual(rows(),[],'an undeclared poll must not record starvation');

  // Declaration with free slots while eligible work waits: two samples give a starved interval.
  for(let i=0;i<2;i++){
    const r=parse(await rpc('list_pending',{free_slots:2}));
    assert.equal(r.demand_source,'worker_declared');
    assert.ok(r.ready_queued>0);
    await sleep(1100);
  }
  const starved=rows();
  assert.equal(starved.length,1,JSON.stringify(starved));
  assert.equal(starved[0].state,'starved');
  assert.ok(starved[0].ms>0);
  console.log('PASS a declared free slot with eligible queued work records starvation; an undeclared poll records none');
} finally {
  webhook?.close();
  if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}
  fs.rmSync(home,{recursive:true,force:true});
}
