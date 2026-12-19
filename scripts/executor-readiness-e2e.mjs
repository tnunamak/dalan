// Amendment 14 over the built-in HTTP route: a worker's readiness rides on its list_pending poll, the claim route refuses
// a fresh grant before it commits (exact and batch), and with the opt-in off nothing about the catalog or the claim changes.
import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import os from 'node:os';
import {randomUUID} from 'node:crypto';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {adminSocketPath} from '../src/admin-socket.mjs';
import {reservedPort} from '../src/test-support/port.mjs';
import {AsStore} from '../src/as-store.mjs';
import {withConsumer} from './lib/test-consumer.mjs';
import {until,childOutput} from '../src/test-support/until.mjs';
const code=path.resolve(new URL('..',import.meta.url).pathname);
const scratch=path.join(os.homedir(),'.tmp');fs.mkdirSync(scratch,{recursive:true});
const root=fs.mkdtempSync(path.join(scratch,'executor-readiness-e2e-'));
after(()=>fs.rmSync(root,{recursive:true,force:true}));
const declaration={operator:'Fixture',provider:'Fixture',data_categories:['assignment','results'],retention:'30 days',training:'none',terms:'v1'};
const assignment=id=>({schema_version:1,request_id:id,brief:'readiness fixture',inputs:[],expected_output:'report',execution_scope:'read-only'});
const plan={expected:'plan',digestOf:()=>'plan'};
function approve(auth,name,worker,resource) {
  auth.closeWindow();const window=auth.openWindow(worker,10),client_id='client-'+name,grantId='grant-'+name;
  auth.admission.run(window.generation,()=>auth.upsert('Client',client_id,{client_id}));
  auth.upsert('Grant',grantId,{clientId:client_id},3600);
  const snapshot={client_id,client_name:name,redirect_uri:'https://fixture.invalid/callback',resource,scopes:'dot-bridge.read dot-bridge.work',interaction_expires_at:Date.now()+600000};
  const pairing=auth.pairingFor('interaction-'+name,snapshot,window);
  if(!auth.reserve(pairing.code,plan))throw new Error('reserve failed');
  return {...auth.commitApproval({code:pairing.code,worker,grantId,snapshot,replace:false,plan}),grantId,client_id};
}

async function fixture(t,{readiness}) {
  const home=fs.mkdtempSync(path.join(root,'http-')),config=path.join(home,'.config/dalan'),data=path.join(home,'.local/share/dalan');
  const socket=adminSocketPath(data);
  const env={...process.env};for(const k of Object.keys(env))if(k.startsWith('DALAN_')||k.startsWith('DOT_BRIDGE_'))delete env[k];
  let port,child,auth;
  Object.assign(env,{HOME:home,NODE_ENV:'test',DALAN_LOOPBACK:'1',DALAN_AUTH_MODE:'builtin',DALAN_CATALOG_PROFILE:'batch-claim-v1',...(readiness?{DALAN_EXECUTOR_READINESS:'1'}:{})});
  fs.mkdirSync(config,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'limits.json'),JSON.stringify({max_claimed_outer_assignments:6,requester_allowance:'off'}),{mode:0o600});
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({default_execution:'worker',workers:{dot:{destination:declaration}}}),{mode:0o600});
  t.after(async()=>{if(child&&child.exitCode===null&&child.signalCode===null){const stopped=once(child,'exit');child.kill('SIGTERM');await stopped;}auth?.close();fs.rmSync(socket,{force:true});fs.rmSync(home,{recursive:true,force:true});});
  await reservedPort({start:async candidate=>{
    port=candidate;env.DALAN_PORT=String(port);
    for(const file of ['as.json','as-jwks.json','as-cookie-keys.json','as.sqlite','as.sqlite-wal','as.sqlite-shm'])fs.rmSync(path.join(config,file),{force:true});
    execFileSync(process.execPath,['bin/dalan.mjs','as-init','--public-url',`http://127.0.0.1:${port}`],{cwd:code,env,stdio:'pipe'});
    child=spawn(process.execPath,['src/server.mjs'],{cwd:code,env,stdio:['ignore','pipe','pipe']});
    let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    await until(()=>stdout.includes('MCP listening on')||child.exitCode!==null,childOutput(child),{timeoutMs:10000,label:'the bridge to listen'});
    if(!stdout.includes('MCP listening on')) {
      if(child.exitCode===null&&child.signalCode===null){const stopped=once(child,'exit');child.kill('SIGTERM');await stopped;}
      const error=new Error('bridge did not start: '+stderr);if(/EADDRINUSE/.test(stderr)&&stderr.includes(':'+port))error.code='EADDRINUSE';throw error;
    }
  }});
  const secret=fs.readFileSync(path.join(config,'env'),'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1],resource=`http://127.0.0.1:${port}/${secret}/mcp`;
  auth=new AsStore(path.join(config,'as.sqlite'));
  const c=approve(auth,'A','dot',resource),iat=Math.floor(Date.now()/1000),token=randomUUID().replaceAll('-','');
  auth.upsert('Grant',c.grantId,{jti:c.grantId,kind:'Grant',accountId:'owner',clientId:c.client_id,iat,exp:iat+3600},3600);
  auth.upsert('AccessToken',token,{jti:token,kind:'AccessToken',accountId:'owner',clientId:c.client_id,grantId:c.grantId,aud:resource,scope:'dot-bridge.read dot-bridge.work',iat,exp:iat+3600},3600);
  const admin=(route,body)=>new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path:route,method:'POST',headers:{'content-type':'application/json'}},res=>{let s='';res.on('data',b=>s+=b);res.on('end',()=>resolve(JSON.parse(s)));});req.on('error',reject);req.end(JSON.stringify(withConsumer(route,body)));});
  const call=async(method,params)=>{
    const r=await fetch(resource,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method,params})});
    if(!r.ok)return {error:`HTTP ${r.status}`};
    const b=await r.json();if(b.error)return {error:JSON.stringify(b.error)};return b.result;
  };
  const rpc=async(name,args={})=>{const result=await call('tools/call',{name,arguments:args});if(result.error)return result;if(result.isError)return {error:result.content[0].text};return JSON.parse(result.content[0].text);};
  const submit=async id=>{
    const body={assignment:assignment(id),worker:'dot',owner_token:'owner',delivery:'none',execution:'worker'};
    const preview=await admin('/submit-preview',body);assert.ok(preview.destination_disclosure,JSON.stringify(preview));
    const result=await admin('/submit',{...body,destination_revision:preview.destination_disclosure.revision});assert.ok(!result.error,JSON.stringify(result));
  };
  const tools=async()=>(await call('tools/list',{})).tools;
  return {rpc,submit,tools,dbFile:path.join(data,'bridge.db')};
}
const report=(sequence,extra={})=>({generation:1,sequence,free_disk_bytes:50*1024**3,workspace_available:true,...extra});

test('opt-in on: the poll carries readiness, and exact and batch claims are refused before grant until a newer ready report',{timeout:60000},async t=>{
  const f=await fixture(t,{readiness:true});
  const list=(await f.tools()).find(x=>x.name==='list_pending');
  assert.ok(list.inputSchema.properties.readiness,'the poll advertises the readiness field');
  for(const id of ['req_ready_a','req_ready_b','req_ready_c'])await f.submit(id);
  const queued=()=>{const db=new DatabaseSync(f.dbFile,{readOnly:true});try{return db.prepare("SELECT request_id,status FROM assignments ORDER BY request_id").all().map(r=>`${r.request_id}:${r.status}`);}finally{db.close();}};
  // No report yet: nothing binds the claim to an observation.
  assert.match((await f.rpc('claim',{request_id:'req_ready_a',claimant:'run',acquisition_id:'acq-a'})).error,/workspace_unavailable/);
  assert.ok((await f.rpc('list_pending',{free_slots:3,readiness:report(1)})).assignments.length>0);
  const a=await f.rpc('claim',{request_id:'req_ready_a',claimant:'run',acquisition_id:'acq-a'});assert.ok(a.claim_id,JSON.stringify(a));
  // The executor runs out of disk: an exact claim and a batch slot are both refused, and the queue is untouched.
  await f.rpc('list_pending',{free_slots:3,readiness:report(2,{free_disk_bytes:1024})});
  assert.match((await f.rpc('claim',{request_id:'req_ready_b',claimant:'run',acquisition_id:'acq-b'})).error,/worker_disk_full/);
  const refused=await f.rpc('claim',{next:1,claimant:'run',acquisition_id:'acq-batch-1'});
  assert.deepEqual(refused.claims,[]);
  assert.deepEqual(refused.acquisition_receipt.slots.map(s=>s.reason),['worker_disk_full']);
  assert.deepEqual(queued(),['req_ready_a:claimed','req_ready_b:queued','req_ready_c:queued']);
  // An old or repeated report cannot revive it; the executor must report again after its local check.
  await f.rpc('list_pending',{free_slots:3,readiness:report(2)});
  assert.match((await f.rpc('claim',{request_id:'req_ready_b',claimant:'run',acquisition_id:'acq-b'})).error,/worker_disk_full/);
  await f.rpc('list_pending',{free_slots:3,readiness:report(3)});
  assert.ok((await f.rpc('claim',{request_id:'req_ready_b',claimant:'run',acquisition_id:'acq-b'})).claim_id);
  // The held job still replays its own grant.
  assert.equal((await f.rpc('claim',{request_id:'req_ready_a',claimant:'run',acquisition_id:'acq-a'})).claim_id,a.claim_id);
  // A malformed report fails the poll instead of being stored.
  assert.ok((await f.rpc('list_pending',{readiness:{generation:1,sequence:0,free_disk_bytes:1,workspace_available:true}})).error);
});

test('opt-in off: the catalog has no readiness field, a report is refused, and claims need no observation',{timeout:60000},async t=>{
  const f=await fixture(t,{readiness:false});
  assert.equal((await f.tools()).find(x=>x.name==='list_pending').inputSchema.properties.readiness,undefined);
  await f.submit('req_off_a');
  assert.ok((await f.rpc('list_pending',{readiness:report(1)})).error,'a report is not part of the default catalog');
  assert.ok((await f.rpc('claim',{request_id:'req_off_a',claimant:'run',acquisition_id:'acq-a'})).claim_id);
});
