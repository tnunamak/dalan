#!/usr/bin/env node
// v3 row A-07 ("Configuration reads and validates owner settings, client profiles, and tool definitions. It supplies values
// to the entry point; a setting is not a grant, and reading it does not schedule work."). An isolated bridge with built-in
// bearer authentication:
//   (a) configuring a worker, reloading and reading that configuration creates no assignment, claim, wake notification or tool
//       grant, and leaves an already queued job queued;
//   (b) a configured worker without a valid bearer is refused list_pending and claim, and no claim row is written;
//   (c) a tool that is only declared (owner_declared_unenforced) is not a grant, and callTool refuses to run it even once granted.
import assert from 'node:assert/strict';
import {withConsumer} from './lib/test-consumer.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { reservedPort } from '../src/test-support/port.mjs';
import { AsStore } from '../src/as-store.mjs';

const code=path.resolve(new URL('..',import.meta.url).pathname);
const scratch=path.join(os.homedir(),'.tmp');fs.mkdirSync(scratch,{recursive:true});
const home=fs.mkdtempSync(path.join(scratch,'setting-not-grant-'));
const config=path.join(home,'.config/dalan'),data=path.join(home,'.local/share/dalan'),socket=adminSocketPath(data);
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const env={...process.env};for(const k of Object.keys(env))if(k.startsWith('DALAN_')||k.startsWith('DOT_BRIDGE_'))delete env[k];
let port,child,auth;
Object.assign(env,{HOME:home,NODE_ENV:'test',DALAN_LOOPBACK:'1',DALAN_AUTH_MODE:'builtin'});
fs.mkdirSync(config,{recursive:true,mode:0o700});
const workersFile=path.join(config,'workers.json');
const writeWorkers=workers=>fs.writeFileSync(workersFile,JSON.stringify({default_execution:'worker',workers}),{mode:0o600});
writeWorkers({dot:{}});

async function start(candidate) {
  port=candidate;env.DALAN_PORT=String(port);
  let stdout='',stderr='';
  child=spawn(process.execPath,['src/server.mjs'],{cwd:code,env,stdio:['ignore','pipe','pipe']});
  child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
  for(let i=0;i<400&&!stdout.includes('MCP listening on')&&child.exitCode===null;i++)await delay(25);
  if(!stdout.includes('MCP listening on')) {
    if(child.exitCode===null&&child.signalCode===null){const stopped=once(child,'exit');child.kill('SIGTERM');await stopped;}
    const error=new Error('bridge did not start: '+stderr);if(/EADDRINUSE/.test(stderr)&&stderr.includes(':'+port))error.code='EADDRINUSE';throw error;
  }
}
async function stop() {
  if(child&&child.exitCode===null&&child.signalCode===null){const stopped=once(child,'exit');child.kill('SIGTERM');await stopped;}
}
const rows=sql=>{const db=new DatabaseSync(path.join(data,'bridge.db'),{readOnly:true,timeout:5000});try{return db.prepare(sql).all();}finally{db.close();}};
// Everything a setting must not create. Counted before and after each step.
const COUNTED=['assignments','claims','notifications','messages','subscriptions','progress','reports'];
const counts=()=>Object.fromEntries(COUNTED.map(table=>[table,rows(`SELECT COUNT(*) AS n FROM ${table}`)[0].n]));
const operatorKey=()=>fs.readFileSync(path.join(config,'operator.key'),'utf8').trim();
function admin(route,body,{method='POST',operator=false}={}) {
  return new Promise((resolve,reject)=>{
    const text=body===undefined?'':JSON.stringify(withConsumer(route,body));
    const req=http.request({socketPath:socket,path:route,method,headers:{'content-type':'application/json',...(operator?{'x-operator-key':operatorKey()}:{})}},res=>{
      let s='';res.on('data',b=>s+=b);res.on('end',()=>{let json;try{json=JSON.parse(s);}catch{json=s;}resolve({status:res.statusCode,body:json});});});
    req.on('error',reject);req.end(text);
  });
}
const resource=()=>`http://127.0.0.1:${port}/${fs.readFileSync(path.join(config,'env'),'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1]}/mcp`;
// The HTTP reply only; a refusal before dispatch never reaches a tool.
async function post(name,args,token) {
  const r=await fetch(resource(),{method:'POST',headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},
    body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}})});
  const text=await r.text();let json;try{json=JSON.parse(text);}catch{json=null;}
  return {status:r.status,json,text};
}
const ok=reply=>{assert.equal(reply.status,200,reply.text);assert.equal(reply.json.result.isError,false,reply.text);return JSON.parse(reply.json.result.content[0].text);};
const refusedTool=reply=>{assert.equal(reply.status,200,reply.text);assert.equal(reply.json.result.isError,true,reply.text);return reply.json.result.content[0].text;};
function connect(name,replace=false,worker='dot') {
  auth.closeWindow();const window=auth.openWindow(worker,10),client_id='client-'+name,grantId='grant-'+name,res=resource();
  auth.admission.run(window.generation,()=>auth.upsert('Client',client_id,{client_id}));
  auth.upsert('Grant',grantId,{clientId:client_id},3600);
  const snapshot={client_id,client_name:name,redirect_uri:'https://fixture.invalid/callback',resource:res,scopes:'dot-bridge.read dot-bridge.work',interaction_expires_at:Date.now()+600000};
  const pairing=auth.pairingFor('interaction-'+name,snapshot,window);
  // The fixture plays an owner who approves exactly the facts shown; the plan digest binding itself is tested with the approval route.
  const plan={expected:'fixture-plan',digestOf:()=>'fixture-plan'};
  assert.ok(auth.reserve(pairing.code,plan));
  auth.commitApproval({code:pairing.code,worker,grantId,snapshot,replace,plan});
  const iat=Math.floor(Date.now()/1000),token=randomUUID().replaceAll('-','');
  auth.upsert('Grant',grantId,{jti:grantId,kind:'Grant',accountId:'owner',clientId:client_id,iat,exp:iat+3600},3600);
  auth.upsert('AccessToken',token,{jti:token,kind:'AccessToken',accountId:'owner',clientId:client_id,grantId,aud:res,scope:'dot-bridge.read dot-bridge.work',iat,exp:iat+3600},3600);
  return {token,grantId};
}
const assignment=id=>({schema_version:1,request_id:id,brief:'setting fixture',inputs:[],expected_output:'report',execution_scope:'read-only'});
try {
  await reservedPort({start:async candidate=>{
    for(const file of ['as.json','as-jwks.json','as-cookie-keys.json','as.sqlite','as.sqlite-wal','as.sqlite-shm'])fs.rmSync(path.join(config,file),{force:true});
    env.DALAN_PORT=String(candidate);
    const {execFileSync}=await import('node:child_process');
    execFileSync(process.execPath,['bin/dalan.mjs','as-init','--public-url',`http://127.0.0.1:${candidate}`],{cwd:code,env,stdio:'pipe'});
    await start(candidate);
  }});
  auth=new AsStore(path.join(config,'as.sqlite'));
  const submitted=await admin('/submit',{assignment:assignment('req_setting_queued'),worker:'dot',owner_token:'owner',delivery:'none',execution:'worker'});
  assert.equal(submitted.status,200,JSON.stringify(submitted.body));

  // (a) Configure another worker, reload the server and read the configuration through the owner routes.
  const before=counts(),grantRows=()=>rows('SELECT tool,worker FROM tool_grants ORDER BY worker,tool').map(r=>`${r.worker}:${r.tool}`);
  const grantsBefore=grantRows();
  assert.equal(before.assignments,1);
  assert.equal(before.claims,0);
  writeWorkers({dot:{},extra:{workspaceAllowed:true,repos:['acme/project']}});
  await stop();
  await start(port);
  const status=await admin('/status',undefined,{method:'GET'});
  assert.equal(status.status,200,JSON.stringify(status.body));
  assert.equal((await admin('/grants',undefined,{method:'GET',operator:true})).status,200);
  // The one thing a worker entry brings with it is the built-in, claim-bound verbs every worker already has (worker_question,
  // worker_refusal and checkpoint handlers, and the claim-scoped archive input reader). Pin that set exactly; any other tool grant
  // from configuration is a setting acting as a grant.
  const addedGrants=grantRows().filter(row=>!grantsBefore.includes(row));
  assert.deepEqual(addedGrants,['extra:ask_question','extra:checkpoint','extra:consume_answer','extra:finish_provider_refusal','extra:read_archive_input'],'configuring a worker adds only the built-in claim-bound verbs');
  assert.deepEqual(grantRows().filter(row=>grantsBefore.includes(row)),grantsBefore,'no existing grant changed');
  assert.deepEqual(counts(),before,'configuring a worker, reloading and reading the configuration created no assignment, claim, notification or tool grant');
  assert.equal(rows("SELECT status FROM assignments WHERE request_id='req_setting_queued'")[0].status,'queued','the configured worker did not pick up queued work');
  console.log('PASS configuring and reloading a worker creates no work, claim, wake or grant');

  // (b) A configured worker with no valid bearer is refused, and nothing is claimed.
  auth.close();auth=new AsStore(path.join(config,'as.sqlite'));
  const revoked=connect('revoked');
  auth.revokeGrant(revoked.grantId,'fixture');
  const valid=connect('valid',true);
  const refusals=[];
  for(const [label,token] of [['no bearer',undefined],['unknown bearer','not-a-token'],['revoked grant',revoked.token]]) {
    for(const [tool,args] of [['list_pending',{}],['claim',{request_id:'req_setting_queued',claimant:'run',acquisition_id:'acq-'+label.replace(/ /g,'-')}],['claim',{next:1,claimant:'run',acquisition_id:'batch-'+label.replace(/ /g,'-')}]]) {
      const reply=await post(tool,args,token);
      refusals.push(`${label}/${tool}=${reply.status}`);
      assert.equal(reply.status,401,`${label} ${tool}: ${reply.text}`);
      assert.equal(reply.json?.result,undefined,`${label} ${tool} reached a tool`);
    }
  }
  assert.deepEqual(counts(),before,'refused calls wrote no claim row');
  assert.equal(rows("SELECT status FROM assignments WHERE request_id='req_setting_queued'")[0].status,'queued');
  console.log('PASS unauthenticated worker refused:',refusals.join(' '));
  // Control: the same worker with a live bearer is served, so the refusal above came from the missing credential.
  const listed=ok(await post('list_pending',{},valid.token));
  assert.ok(listed.assignments.some(row=>row.request_id==='req_setting_queued'));
  assert.equal(counts().claims,0,'listing alone writes no claim row');

  // The built-in verbs a worker entry brings are claim-bound: with no held claim they authorize nothing.
  const catalog=JSON.parse((await (await fetch(resource(),{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+valid.token},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'list_tools',arguments:{}}})})).json()).result.content[0].text);
  const askTool=catalog.tools.find(t=>t.name==='ask_question');
  assert.ok(askTool,'the configured worker lists ask_question');
  const unheld=refusedTool(await post('call_tool_write',{tool:'ask_question',arguments:{request_id:'req_setting_queued',claim_id:'claim_none',question_id:'Q1',text:'x'},schema_hash:askTool.schema_hash,idempotency_key:'unheld'},valid.token));
  console.log('REFUSAL (unheld built-in):',unheld.replace(/\s+/g,' ').slice(0,200));
  assert.equal(counts().claims,0);
  assert.equal(rows("SELECT COUNT(*) AS n FROM progress")[0].n,0,'the unheld question wrote nothing');

  // (c) A declared tool is not a grant, and even a granted declaration cannot run.
  const spec={name:'declared_reader',description:'Fictional reader declaration.',class:'read',inputSchema:{type:'object',properties:{},additionalProperties:false},
    handler:{kind:'command',argv:['not-a-fixture-executable']}};
  const toolGrantsBefore=grantRows();
  const added=await admin('/tools/add',{spec},{operator:true});
  assert.equal(added.status,200,JSON.stringify(added.body));
  assert.equal(added.body.read_only_declaration.status,'owner_declared_unenforced');
  assert.equal(added.body.class,'write','a read-only declaration is cataloged as write');
  assert.deepEqual(grantRows(),toolGrantsBefore,'declaring a tool granted it to nobody');
  const schemaHash=added.body.schema_hash;
  const call={tool:'declared_reader',arguments:{},schema_hash:schemaHash};
  assert.match(refusedTool(await post('call_tool_read',call,valid.token)),/tool_unavailable|tool unavailable/,'declared but ungranted: unavailable to read calls');
  assert.match(refusedTool(await post('call_tool_write',{...call,idempotency_key:'k1'},valid.token)),/tool_unavailable|tool unavailable/,'declared but ungranted: unavailable to write calls');
  const granted=await admin('/tools/grant',{name:'declared_reader',worker:'dot'},{operator:true});
  assert.equal(granted.status,200,JSON.stringify(granted.body));
  const listedTool=JSON.parse((await post('list_tools',{},valid.token)).json.result.content[0].text).tools.find(t=>t.name==='declared_reader');
  assert.equal(listedTool.read_only_declaration.status,'owner_declared_unenforced');
  call.schema_hash=listedTool.schema_hash;
  assert.match(refusedTool(await post('call_tool_read',call,valid.token)),/wrong class|wrong_class/,'granted declaration: read call is refused');
  assert.match(refusedTool(await post('call_tool_write',{...call,idempotency_key:'k2'},valid.token)),/read_only_not_enforced/,'granted declaration: write call is refused and never runs');
  console.log('PASS a declared tool is not a grant and cannot run');
} finally {
  await stop();
  auth?.close();
  fs.rmSync(socket,{force:true});
  fs.rmSync(home,{recursive:true,force:true});
}
