// Built-in HTTP tests for claim-binding follow-ups: configuration errors never reach a worker, a replacement
// connection cannot recover a grant for a worker with no destination block, and an exact retry by the granting
// connection is not re-admitted against current policy. Each test drives the real server over MCP HTTP.
import assert from 'node:assert/strict';
import {test,after} from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {adminSocketPath} from '../src/admin-socket.mjs';
import {reservedPort} from '../src/test-support/port.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
import os from 'node:os';
import {spawn,execFileSync} from 'node:child_process';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID,createHash} from 'node:crypto';
import {AsStore} from '../src/as-store.mjs';
import {Workspace} from '../src/workspace.mjs';
import {fullSnapshot,fileSnapshot,changedColumns} from '../src/test-support/full-snapshot.mjs';
import {verifyWorkerProbe,workerProbePlan} from './worker-probe-canary.mjs';

const code=path.resolve(new URL('..',import.meta.url).pathname);
const scratch=path.join(os.homedir(),'.tmp');fs.mkdirSync(scratch,{recursive:true});
const root=fs.mkdtempSync(path.join(scratch,'claim-binding-http-'));
const suiteTeardowns=[];
after(async()=>{
  try { for(const teardown of suiteTeardowns) await teardown(); }
  finally { fs.rmSync(root,{recursive:true,force:true}); }
});
const declaration=(provider='Fixture')=>({operator:'Fixture',provider,data_categories:['assignment','results'],retention:'30 days',training:'none',terms:'v1'});
const REPO='acme/project';
const protocol=()=>({profile:'job-v0',source:'fixture',scope:'fixture',policy:'fixture',destination:'fixture',retain_until_ms:Date.now()+3600000});
// A repository job pins a pull request, as the existing built-in admission fixtures do; sha is the fixture repository head.
const assignment=(id,{repo=false,native=false,sha=null,implementation=false}={})=>({schema_version:1,request_id:id,brief:'claim binding fixture',
  inputs:repo?[{github_repo:REPO,pr_number:7,base_sha:sha,head_sha:sha}]:[],expected_output:'report',execution_scope:implementation?'implementation':'read-only',
  ...(implementation?{output_paths:['out.txt']}:{}),
  ...(repo?{scope_paths:['README.md'],prepared_at:new Date(Date.now()-1000).toISOString(),valid_until:new Date(Date.now()+3600000).toISOString()}:{}),
  ...(native?{protocol:protocol()}:{})});

function approve(auth,name,worker='dot',replace=false,grantId='grant-'+name,resource='https://fixture.invalid/mcp') {
  auth.closeWindow();const window=auth.openWindow(worker,10),client_id='client-'+name;
  auth.admission.run(window.generation,()=>auth.upsert('Client',client_id,{client_id}));
  if(!auth.find('Grant',grantId))auth.upsert('Grant',grantId,{clientId:client_id},3600);
  const snapshot={client_id,client_name:name,redirect_uri:'https://fixture.invalid/callback',resource,scopes:'dot-bridge.read dot-bridge.work',interaction_expires_at:Date.now()+600000};
  const pairing=auth.pairingFor('interaction-'+name,snapshot,window);
  // The fixture plays an owner who approves exactly the facts shown; the plan digest binding itself is tested with the approval route.
  const plan={expected:'fixture-plan',digestOf:()=>'fixture-plan'};
  if(!auth.reserve(pairing.code,plan))throw new Error('reserve failed');
  return {...auth.commitApproval({code:pairing.code,worker,grantId,snapshot,replace,plan}),grantId,client_id};
}

const delay=ms=>new Promise(r=>setTimeout(r,ms));
// workers: the workers.json object written at 0600, or null for a legacy profile with no file.
async function fixture(t,{workers,native=false}) {
  const home=fs.mkdtempSync(path.join(root,'http-')),config=path.join(home,'.config/dalan'),data=path.join(home,'.local/share/dalan');
  const socket=adminSocketPath(data);
  let port;
  const repository=path.join(home,'repository');fs.mkdirSync(repository);
  const git=args=>execFileSync('git',args,{encoding:'utf8',cwd:repository}).trim();
  git(['init','-q']);git(['config','user.name','Fixture']);git(['config','user.email','fixture@example.invalid']);
  fs.writeFileSync(path.join(repository,'README.md'),'fixture');git(['add','README.md']);git(['commit','-qm','fixture']);
  const sha=git(['rev-parse','HEAD']);
  // The only remote call a claim makes for a pinned pull request is the GitHub API read; answer it locally.
  const stub=path.join(home,'gh-stub.mjs');
  fs.writeFileSync(stub,`import childProcess from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
const iterate=http.IncomingMessage.prototype[Symbol.asyncIterator];
http.IncomingMessage.prototype[Symbol.asyncIterator]=function(...args){
  // The MCP handler starts readBody only after verifyBearer and resolveWorker.
  const barrier=this.headers['x-claim-body-barrier'];
  if(typeof barrier==='string'&&/^[0-9a-f-]{36}$/.test(barrier)&&this.url?.endsWith('/mcp'))
    fs.writeFileSync(process.env.TEST_CLAIM_BODY_READY+'-'+barrier,'authenticated');
  return iterate.apply(this,args);
};
import {syncBuiltinESMExports} from 'node:module';
import {promisify} from 'node:util';
const originalParse=JSON.parse;
JSON.parse=(text,...args)=>{
  if(typeof text==='string'&&text.includes('NESTED_CONFIG_CAUSE_FIXTURE'))throw new Error('configuration wrapper',{cause:new Error('NESTED_PRIVATE_CAUSE')});
  if(typeof text==='string'&&text.includes('CYCLIC_CONFIG_FIXTURE')){
    const error=new Error('cyclic configuration wrapper');error.self=error;error.cause=new Error('inner',{cause:error});
    error.blob='B'.repeat(300000);error.list=Array.from({length:500},(_, i)=>'item'+i);
    let deep={level:0};const top=deep;for(let i=1;i<40;i++){deep.next={level:i};deep=deep.next;}error.deep=top;
    throw error;
  }
  return originalParse(text,...args);
};
const original=childProcess.execFile,run=promisify(original);
const fixtureExec=(...args)=>original(...args);
fixtureExec[promisify.custom]=async(file,args,options)=>{
  if(file!=='gh')return run(file,args,options);
  if(args.join(' ')!=='api --hostname github.com repos/acme/project/pulls/7')throw new Error('unexpected fixture command');
  return {stdout:JSON.stringify({state:'open',draft:false,merged:false,head:{sha:process.env.TEST_CLAIM_SHA,repo:{full_name:'acme/project'}},base:{sha:process.env.TEST_CLAIM_SHA,repo:{full_name:'acme/project'}}}),stderr:''};
};
childProcess.execFile=fixtureExec;syncBuiltinESMExports();
`);
  const env={...process.env};for(const k of Object.keys(env))if(k.startsWith('DALAN_')||k.startsWith('DOT_BRIDGE_'))delete env[k];
  Object.assign(env,{HOME:home,NODE_ENV:'test',DALAN_LOOPBACK:'1',DALAN_AUTH_MODE:'builtin',DALAN_PORT:String(port),DALAN_ENABLE_WORKSPACE:'1',
    DALAN_GITHUB_URL_ACME_PROJECT:repository,TEST_CLAIM_SHA:sha,TEST_CLAIM_BODY_READY:path.join(home,'body-ready'),...(native?{DALAN_CATALOG_PROFILE:'protocol-v0'}:{})});
  fs.mkdirSync(config,{recursive:true,mode:0o700});
  fs.writeFileSync(path.join(config,'limits.json'),JSON.stringify({max_claimed_outer_assignments:6}),{mode:0o600});
  const workersFile=path.join(config,'workers.json');
  const writeWorkers=(value,mode=0o600)=>{fs.writeFileSync(workersFile,typeof value==='string'?value:JSON.stringify(value),{mode});fs.chmodSync(workersFile,mode);};
  if(workers)writeWorkers(workers);
  else { fs.mkdirSync(path.join(home,'.local/share/dalan'),{recursive:true,mode:0o700});{const fixture=new DatabaseSync(path.join(home,'.local/share/dalan/bridge.db'));fixture.exec('PRAGMA user_version=1');fixture.close();fs.chmodSync(path.join(home,'.local/share/dalan/bridge.db'),0o600);} } // an install that predates workers.json already has a database

  let child=null,stdout='',stderr='',auth;
  async function stop() {
    if(child&&child.exitCode===null&&child.signalCode===null){const stopped=once(child,'exit');child.kill('SIGTERM');await stopped;}
  }
  async function start(extraEnv={}) {
    stdout='';stderr='';
    child=spawn(process.execPath,['--import',stub,'src/server.mjs'],{cwd:code,env:{...env,...extraEnv},stdio:['ignore','pipe','pipe']});
    child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);
    for (const deadline=performance.now()+60_000; performance.now()<deadline && !stdout.includes('MCP listening on') && child.exitCode===null && child.signalCode===null;)await delay(25);
    if(!stdout.includes('MCP listening on')) {
      await stop();
      const error=new Error('bridge did not start: '+stderr);
      if(/EADDRINUSE/.test(stderr)&&stderr.includes(':'+port))error.code='EADDRINUSE';
      throw error;
    }
  }
  t.after(async()=>{await stop();auth?.close();fs.rmSync(socket,{force:true});fs.rmSync(home,{recursive:true,force:true});});
  await reservedPort({start:async candidate=>{
    port=candidate;env.DALAN_PORT=String(port);
    for(const file of ['as.json','as-jwks.json','as-cookie-keys.json','as.sqlite','as.sqlite-wal','as.sqlite-shm'])fs.rmSync(path.join(config,file),{force:true});
    execFileSync(process.execPath,['bin/dalan.mjs','as-init','--public-url',`http://127.0.0.1:${port}`],{cwd:code,env,stdio:'pipe'});
    await start();
  }});
  const secret=fs.readFileSync(path.join(config,'env'),'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1],resource=`http://127.0.0.1:${port}/${secret}/mcp`;
  auth=new AsStore(path.join(config,'as.sqlite'));
  function connect(name,worker='dot',replace=false) {
    const c=approve(auth,name,worker,replace,'grant-'+name,resource),iat=Math.floor(Date.now()/1000),token=randomUUID().replaceAll('-','');
    auth.upsert('Grant',c.grantId,{jti:c.grantId,kind:'Grant',accountId:'owner',clientId:c.client_id,iat,exp:iat+3600},3600);
    auth.upsert('AccessToken',token,{jti:token,kind:'AccessToken',accountId:'owner',clientId:c.client_id,grantId:c.grantId,aud:resource,scope:'dot-bridge.read dot-bridge.work',iat,exp:iat+3600},3600);
    return {...c,token};
  }
  function admin(route,body) {return new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path:route,method:'POST',headers:{'content-type':'application/json'}},res=>{let s='';res.on('data',b=>s+=b);res.on('end',()=>resolve(JSON.parse(s)));});req.on('error',reject);req.end(JSON.stringify(withConsumer(route,body)));});}
  async function rpc(c,name,args={}) {
    const r=await fetch(resource,{method:'POST',headers:{authorization:'Bearer '+c.token,'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}})});
    if(!r.ok)return {error:`HTTP ${r.status}`};
    const b=await r.json();if(b.error)return {error:JSON.stringify(b.error)};if(b.result?.isError)return {error:b.result.content[0].text};return JSON.parse(b.result.content[0].text);
  }
  async function heldRpc(c,name,args,caseContext=t) {
    const barrier=randomUUID(),marker=path.join(home,'body-ready-'+barrier);
    const body=JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}});
    let req;
    const result=new Promise((resolve,reject)=>{
      req=http.request(resource,{method:'POST',headers:{authorization:'Bearer '+c.token,'content-type':'application/json',
        'content-length':Buffer.byteLength(body),'x-claim-body-barrier':barrier}},res=>{
        let text='';res.on('data',b=>text+=b);res.on('end',()=>{
          try {resolve({status:res.statusCode,body:JSON.parse(text)});}catch(e){reject(e);}
        });
      });req.on('error',reject);req.write(body.slice(0,-1));
    });
    caseContext.after(()=>{req.destroy();fs.rmSync(marker,{force:true});});
    // Avoid an unhandled rejection if setup fails before the caller completes the body.
    result.catch(()=>{});
    for(let i=0;i<400&&!fs.existsSync(marker);i++)await delay(10);
    assert.equal(fs.existsSync(marker),true,'request never reached the post-auth body barrier');
    return async()=>{req.end(body.slice(-1));return result;};
  }
  function mutationState(id) {
    const d=db();try {
      const all=(table,key='request_id')=>d.prepare('SELECT * FROM '+table+' WHERE '+key+'=?').all(id);
      return {claims:all('claims'),progress:all('progress'),reports:all('reports'),late:all('late_evidence'),
        revision:all('claim_command_revisions','job'),receipts:all('claim_command_receipts','job'),
        events:all('protocol_events'),notifications:all('notifications'),status:all('assignments')};
    }finally{d.close();}
  }
  // Owner submit through the admin socket. Returns the body so a test can also assert an owner-side refusal.
  async function submitRaw(id,opts={},destinationRevision) {
    const body={assignment:assignment(id,{native,sha,...opts}),worker:'dot',owner_token:'owner',delivery:'none',execution:'worker'};
    const preview=await admin('/submit-preview',body);
    if(preview.error||preview.verdict==='reject')return preview;
    const revision=destinationRevision??preview.destination_disclosure?.revision;
    return admin('/submit',{...body,...(revision?{destination_revision:revision}:{})});
  }
  async function submit(id,opts={}) {const result=await submitRaw(id,opts);assert.ok(!result.error&&result.verdict!=='reject',JSON.stringify(result));return result;}
  const claimArgs=(id,extra={})=>({request_id:id,claimant:'run',acquisition_id:'acq',...(native?{command_key:'claim-'+id,expected_revision:1}:{}),...extra});
  const db=()=>new DatabaseSync(path.join(data,'bridge.db'),{readOnly:true});
  // Everything a retry must leave alone: the grant, refusal blocks, notifications and native receipts. Activity
  // counters (tool_calls, last_tool_*) move on every call, successful or refused, and are not part of the grant.
  function state(id) {
    const d=db();
    try {
      const all=(sql)=>d.prepare(sql).all(id);
      return {claims:all('SELECT request_id,claimant,claim_id,claimed_at,subject,worker,epoch,state,acquisition_id,lease_ms,connection_id FROM claims WHERE request_id=?'),blocks:all('SELECT * FROM destination_blocks WHERE request_id=?'),
        notifications:all('SELECT * FROM notifications WHERE request_id=?'),receipts:d.prepare('SELECT * FROM claim_command_receipts WHERE job=?').all(id),
        status:d.prepare('SELECT status FROM assignments WHERE request_id=?').get(id)?.status};
    } finally {d.close();}
  }
  // Every table row for the assignment plus its files on disk; see src/test-support/full-snapshot.mjs.
  // A refused call by a holder whose connection is no longer live records one credential_revoked fact after the
  // rollback, by design (store.assertMutationConnection). It is an observation of the refusal, not a change the call
  // made, so the oracle leaves it out; revokedFacts reads it for the tests that check it.
  function snapshot(id) {const d=db();try {const tables=fullSnapshot(d,id);
    tables.continuing_events=tables.continuing_events.filter(e=>e.kind!=='credential_revoked');
    return {tables,files:fileSnapshot(home,id)};}finally{d.close();}}
  function revokedFacts(id) {const d=db();try {return d.prepare("SELECT claim_id,reason FROM continuing_events WHERE request_id=? AND kind='credential_revoked'").all(id);}finally{d.close();}}
  function claimRow(id) {const d=db();try {return d.prepare('SELECT * FROM claims WHERE request_id=?').get(id);}finally{d.close();}}
  function revision(id) {const d=db();try {return d.prepare('SELECT revision FROM claim_command_revisions WHERE job=?').get(id)?.revision;}finally{d.close();}}
  // Owner-side calls go through the admin socket with the capability the fixture submits with.
  function ownerPost(route,body,headers={}) {return new Promise((resolve,reject)=>{const req=http.request({socketPath:socket,path:route,method:'POST',headers:{'content-type':'application/json','x-owner-capability':'owner',...headers}},res=>{let s='';res.on('data',b=>s+=b);res.on('end',()=>resolve(JSON.parse(s)));});req.on('error',reject);req.end(JSON.stringify(withConsumer(route,body)));});}
  return {auth,connect,submit,submitRaw,rpc,heldRpc,mutationState,snapshot,revokedFacts,claimRow,revision,ownerPost,claimArgs,state,writeWorkers,workersFile,home,config,stop,start,getOutput:()=>stdout+stderr,logFile:path.join(home,'.local/state/dalan/requests.jsonl')};
}

const baseWorkers=(over={})=>({default_execution:'worker',workers:{dot:{destination:declaration(),repos:[REPO],workspaceAllowed:true,...over},other:{}}});
const noDestination=()=>({default_execution:'worker',workers:{dot:{repos:[REPO],workspaceAllowed:true},other:{}}});

test('scoped artifact requires the live granting connection even for the same subject',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:noDestination()});
  const a=f.connect('scoped-a');
  const id='req_scoped_holder',control='req_scoped_other_holder';
  await f.submit(id,{repo:true});
  await f.submit(control);
  const granted=await f.rpc(a,'claim',f.claimArgs(id));
  assert.ok(granted.claim_id,JSON.stringify(granted));
  const tool='fetch_scoped_input';
  const operator=fs.readFileSync(path.join(f.config,'operator.key'),'utf8').trim();
  const permission=await f.ownerPost('/tools/grant',{name:tool,worker:'dot'},{'x-operator-key':operator});
  assert.ok(!permission.error,JSON.stringify(permission));
  const listed=await f.rpc(a,'list_tools');
  const schema_hash=listed.tools.find(definition=>definition.name===tool)?.schema_hash;
  assert.ok(schema_hash,JSON.stringify(listed));
  const args={tool,schema_hash,arguments:{request_id:id,claim_id:granted.claim_id}};
  const controlResult=await f.rpc(a,'call_tool_read',args);
  assert.ok(controlResult.data_base64,JSON.stringify(controlResult));
  const complete=await f.heldRpc(a,'call_tool_read',args);
  const b=f.connect('scoped-b','dot',true);
  const other=await f.rpc(b,'claim',f.claimArgs(control));
  assert.ok(other.claim_id,JSON.stringify(other));
  assert.equal(f.claimRow(id).subject,f.claimRow(control).subject);
  assert.notEqual(f.claimRow(id).connection_id,f.claimRow(control).connection_id);
  const refused=await f.rpc(b,'call_tool_read',args);
  assert.match(refused.error,/granting connection is not live or does not match|tool_unavailable: tool unavailable/);
  assert.doesNotMatch(JSON.stringify(refused),/data_base64/);
  const after=await complete();
  assert.equal(after.body.result?.isError,true,JSON.stringify(after));
  assert.match(after.body.result.content[0].text,/granting connection is not live or does not match|tool_unavailable|"error":"connection_not_live"/);
  assert.doesNotMatch(JSON.stringify(after),/data_base64/);
});

const CANARY='PRIVATE_CONFIG_CANARY_7f3a';
const ENROLLMENT_UNVERIFIED='Current worker enrollment could not be verified. No new work or effect was authorized.';
for(const kind of ['invalid-json','invalid-shape','wrong-mode','deleted']) test('invalid workers.json blocks new claims and workspace access without leaking config: '+kind,{timeout:60000},async t=>{
  const f=await fixture(t,{workers:baseWorkers()});
  const a=f.connect('A');
  await f.submit('req_cfg_live',{repo:true,implementation:true});await f.submit('req_cfg_queued',{repo:true});
  // A live grant on an implementation job, so `get` reaches repository-policy metadata preparation.
  const liveId='req_cfg_live',queuedId='req_cfg_queued';
  const grant=await f.rpc(a,'claim',f.claimArgs(liveId));
  assert.ok(grant.claim_id,JSON.stringify(grant));
  const liveBefore=f.state(liveId);
  const bad={
    'invalid-json':()=>f.writeWorkers(`{"${CANARY}": not json`),
    'invalid-shape':()=>f.writeWorkers({[CANARY]:{unknown:true}}),
    'wrong-mode':()=>f.writeWorkers(baseWorkers(),0o644),
    'deleted':()=>fs.rmSync(f.workersFile),
  }[kind];
  bad();
  const queuedBefore=f.state(queuedId);
  const freshClaim=await f.rpc(a,'claim',f.claimArgs(queuedId));
  // With the worker profile unreadable the bridge cannot verify the worker's current enrollment, so a new claim stops there with one
  // fixed sentence (row r091-v3-w6-revoked-worker) before any destination configuration is consulted; it reveals nothing either way.
  assert.equal(freshClaim.error,ENROLLMENT_UNVERIFIED,'new claim reports only the generic enrollment refusal');
  const leak=new RegExp(CANARY+'|workers\\.json|'+f.home.replaceAll('.','\\.')+'|Unexpected token|not valid JSON|mode 0600|worker profile disappeared|EACCES|ENOENT');
  assert.doesNotMatch(freshClaim.error,leak,'fresh claim leaked configuration detail');

  // The live holder's own calls stop at the same fixed sentence: with the roster unreadable no old claim keeps using the bridge,
  // and the refusal changes neither the grant nor the assignment (row r091-v3-w6-revoked-worker).
  const liveGet=await f.rpc(a,'get',{request_id:liveId});
  assert.equal(liveGet.error,ENROLLMENT_UNVERIFIED,JSON.stringify(liveGet));
  const liveGetText=JSON.stringify(liveGet);
  assert.doesNotMatch(liveGetText,leak,'live get leaked configuration detail');
  assert.doesNotMatch(liveGetText,/\"(?:claim_id|acquisition_id)\"\s*:/,'live get exposed a grant capability field');
  assert.equal(liveGetText.includes(grant.claim_id),false,'live get exposed the claim ID');
  assert.deepEqual(f.state(liveId).claims,liveBefore.claims,'the refusal changed the existing grant');
  assert.deepEqual(f.state(liveId).status,liveBefore.status,'the refusal changed the live assignment');

  const workspaceEffects=()=>{
    const snapshot=f.snapshot(liveId);
    return {tables:Object.fromEntries(Object.entries(snapshot.tables).filter(([name])=>/workspace|check|artifact/i.test(name))),files:snapshot.files};
  };
  const effectsBefore=workspaceEffects();
  for(const [tool,args] of [
    ['list_files',{request_id:liveId,claim_id:grant.claim_id}],
    ['read_file',{request_id:liveId,claim_id:grant.claim_id,path:'README.md'}],
  ]) {
    const refused=await f.rpc(a,tool,args);
    assert.equal(refused.error,ENROLLMENT_UNVERIFIED,tool+' must fail closed with the generic enrollment refusal');
    assert.doesNotMatch(refused.error,leak,tool+' leaked configuration detail');
  }
  assert.deepEqual(workspaceEffects(),effectsBefore,'workspace denial created or changed a workspace/check effect');
  assert.deepEqual(f.state(queuedId),queuedBefore,'refused fresh claim changed queued state');
});

test('server log keeps the real configuration error that the worker never sees',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:baseWorkers()});
  const a=f.connect('A');
  await f.submit('req_cfg_log',{repo:true});
  f.writeWorkers(`{"${CANARY}": not json`);
  const result=await f.rpc(a,'claim',f.claimArgs('req_cfg_log'));
  assert.equal(result.error,ENROLLMENT_UNVERIFIED);
  const log=fs.readFileSync(f.logFile,'utf8');
  assert.match(log,/destination_configuration_error/);
  assert.match(log,/SyntaxError/);
});

test('server log retains nested configuration causes without exposing them to workers',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:baseWorkers()});
  const a=f.connect('nested-log');
  await f.submit('req_nested_log',{repo:true});
  f.writeWorkers('{"NESTED_CONFIG_CAUSE_FIXTURE":true}');
  const result=await f.rpc(a,'claim',f.claimArgs('req_nested_log'));
  // The caller gets the complete fixed error, nothing more: not a prefix, and not the wrapper or its cause.
  assert.equal(result.error,ENROLLMENT_UNVERIFIED);
  const log=fs.readFileSync(f.logFile,'utf8');
  assert.match(log,/configuration wrapper/);
  assert.match(log,/NESTED_PRIVATE_CAUSE/);
});

test('server log bounds a cyclic configuration error with a huge attached string',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:baseWorkers()});
  const a=f.connect('cyclic-log');
  await f.submit('req_cyclic_log',{repo:true});
  f.writeWorkers('{"CYCLIC_CONFIG_FIXTURE":true}');
  const result=await f.rpc(a,'claim',f.claimArgs('req_cyclic_log'));
  assert.equal(result.error,ENROLLMENT_UNVERIFIED);
  const lines=fs.readFileSync(f.logFile,'utf8').split('\n').filter(l=>l.includes('destination_configuration_error'));
  assert.ok(lines.length>=1,'no configuration error was logged');
  for(const line of lines){
    const reason=JSON.parse(line).reason;
    assert.ok(line.length<20000,'log line is '+line.length+' bytes, not bounded');
    assert.match(reason,/cyclic configuration wrapper/);
    assert.match(reason,/\[Circular/);
    assert.match(reason,/more characters/);
    assert.match(reason,/more items/);
    assert.doesNotMatch(reason,/B{9000}/);
    assert.doesNotMatch(reason,/item60\b/);
    assert.doesNotMatch(reason,/level: 39/);
  }
});

// ---- Legacy profile: no workers.json is not a configuration error ----------------------------------------------

test('legacy profile without workers.json keeps its own repository refusal through the real policy loader',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:null});
  const a=f.connect('A');
  assert.equal(fs.existsSync(f.workersFile),false);
  // A repository job is refused with the migration hint, not a configuration error.
  const refused=await f.submitRaw('req_legacy_repo',{repo:true});
  const text=JSON.stringify(refused);
  assert.match(text,/not allowed for worker \\"dot\\"/,text);
  assert.match(text,/no workers\.json/,text);
  assert.doesNotMatch(text,/destination_configuration_invalid/);
  // A job with no repository still claims through the same server.
  await f.submit('req_legacy_plain');
  const got=await f.rpc(a,'claim',f.claimArgs('req_legacy_plain'));
  assert.ok(got.claim_id,JSON.stringify(got));
  assert.equal((await f.rpc(a,'claim',f.claimArgs('req_legacy_plain'))).claim_id,got.claim_id);
});

test('legacy restart: a queued repository job gets the legacy refusal on claim, not a configuration error',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:baseWorkers()});
  const a=f.connect('A');
  await f.submit('req_legacy_restart',{repo:true});
  await f.stop();
  fs.rmSync(f.workersFile);
  await f.start({DALAN_LEGACY_PROFILE:'1'});
  const result=await f.rpc(a,'claim',f.claimArgs('req_legacy_restart'));
  assert.ok(result.error,JSON.stringify(result));
  assert.match(result.error,/not allowed for worker "dot"/);
  assert.match(result.error,/no workers\.json/);
  assert.doesNotMatch(result.error,/destination_configuration_invalid/);
});

test('two conversations sharing one approved connector do not share claim custody', {timeout:60000}, async t => {
  const f = await fixture(t, {workers:noDestination()});
  const approved = f.connect('one-approved-connection');
  const id = 'req_shared_session_claim', a1 = 'conversation-a-1', b1 = 'conversation-b-1';
  await f.submit(id);
  const argsA = f.claimArgs(id, {acquisition_id:a1});
  const grantA = await f.rpc(approved, 'claim', argsA);
  assert.ok(grantA.claim_id, 'conversation A acquired the fixture job');

  // B uses the same approved token and claimant, but a different acquisition.
  // The worker lists the queue and claims by request id; a job A holds is not offered to B.
  const other = 'req_shared_session_other';
  await f.submit(other);
  const listed = await f.rpc(approved, 'list_pending', {});
  assert.equal(listed.error, undefined, JSON.stringify(listed));
  assert.ok(JSON.stringify(listed).includes(other), 'list_pending offers B genuinely unclaimed work');
  assert.ok(!JSON.stringify(listed).includes(id), 'list_pending does not offer B the job A holds');
  const explicit = await f.rpc(approved, 'claim', f.claimArgs(id, {acquisition_id:b1}));
  assert.match(explicit.error ?? '', /busy|already claimed/i);
  assert.ok(!Object.hasOwn(explicit, 'claim_id'), 'busy does not return a grant');
  assert.doesNotMatch(JSON.stringify(explicit), new RegExp(grantA.claim_id), 'busy does not echo A\u2019s claim_id');

  const metadata = await f.rpc(approved, 'get', {request_id:id});
  assert.equal(metadata.status, 'claimed');
  assert.doesNotMatch(JSON.stringify(metadata), /"(?:claim_id|acquisition_id)"\s*:/);
  const before = f.mutationState(id);
  assert.ok((await f.rpc(approved, 'progress', {request_id:id, note:'fixture should not record'})).error);
  assert.ok((await f.rpc(approved, 'finish', {request_id:id, outcome:'completed', result:'fixture should not record'})).error);
  const after = f.mutationState(id);
  assert.deepEqual(after.progress, before.progress);
  assert.deepEqual(after.reports, before.reports);
  assert.equal(after.status[0].status, 'claimed');

  const retry = await f.rpc(approved, 'claim', argsA);
  assert.equal(retry.claim_id, grantA.claim_id, 'conversation A retains its exact retry grant');

  // Positive control: B claims genuinely unclaimed work by request id with its own acquisition.


  const picked = await f.rpc(approved, 'claim', f.claimArgs(other, {acquisition_id:'conversation-b-2'}));
  assert.ok(picked.claim_id, JSON.stringify(picked));
  assert.notEqual(picked.claim_id, grantA.claim_id);
});

// ---- A worker with no destination block is fenced to its granting connection ----------------------------------

for(const native of [false,true]) test('replacement connection cannot recover a grant for a worker with no destination ('+(native?'native receipt':'duplicate')+')',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:noDestination(),native});
  const a=f.connect('A'),id='req_undeclared_'+native;
  await f.submit(id);await f.submit(id+'_fresh');
  const first=await f.rpc(a,'claim',f.claimArgs(id));
  assert.ok(first.claim_id,JSON.stringify(first));
  assert.equal((await f.rpc(a,'claim',f.claimArgs(id))).claim_id,first.claim_id,'the granting connection still recovers its own grant');
  const grantedTo=f.state(id).claims[0].connection_id;
  assert.equal(grantedTo,a.connection_id,'the claim records the connection that was granted');
  const before=f.state(id);
  const b=f.connect('B','dot',true);
  const stolen=await f.rpc(b,'claim',f.claimArgs(id));
  assert.ok(stolen.error,'replacement connection recovered the old grant: '+JSON.stringify(stolen));
  assert.match(stolen.error,/destination_changed/);
  assert.doesNotMatch(stolen.error,new RegExp(first.claim_id));
  assert.deepEqual(f.state(id),before,'refusal changed state');
  assert.equal((await f.rpc(a,'claim',f.claimArgs(id))).error,'HTTP 401','the replaced connection is gone');
  // Control: B still claims fresh work, and that grant is bound to B.
  const fresh=await f.rpc(b,'claim',f.claimArgs(id+'_fresh'));
  assert.ok(fresh.claim_id,JSON.stringify(fresh));
  assert.equal(f.state(id+'_fresh').claims[0].connection_id,b.connection_id);
});

// ---- An exact retry by the granting connection is not a new admission ------------------------------------------

for(const native of [false,true]) test('same-connection retry survives allowlist and destination edits without writing a refusal ('+(native?'native receipt':'duplicate')+')',{timeout:90000},async t=>{
  const f=await fixture(t,{workers:baseWorkers(),native});
  const a=f.connect('A'),id='req_retry_edit_'+native;
  await f.submit(id,{repo:true});await f.submit(id+'_fresh',{repo:true});
  const first=await f.rpc(a,'claim',f.claimArgs(id));
  assert.ok(first.claim_id,JSON.stringify(first));
  const before=f.state(id);
  const edits={
    'allowlist removes the repository':()=>f.writeWorkers(baseWorkers({repos:['acme/other']})),
    'destination text changes':()=>f.writeWorkers(baseWorkers({destination:declaration('Provider B')})),
    'both change':()=>f.writeWorkers(baseWorkers({destination:declaration('Provider C'),repos:[]})),
  };
  for(const [label,edit] of Object.entries(edits)) {
    edit();
    const retry=await f.rpc(a,'claim',f.claimArgs(id));
    assert.equal(retry.claim_id,first.claim_id,label+': '+JSON.stringify(retry));
    assert.deepEqual(f.state(id),before,label+': the retry wrote state');
  }
  // Current policy still gates every new grant: the same edit refuses a fresh claim.
  const fresh=await f.rpc(a,'claim',f.claimArgs(id+'_fresh'));
  assert.ok(fresh.error,'a fresh claim must still obey current policy: '+JSON.stringify(fresh));
  assert.equal(f.state(id+'_fresh').claims.length,0);
});


// ---- Commit-time connection authority after authentication, while the HTTP body is held --------------------
const heldArgs=(operation,id,claim,native)=>({request_id:id,claim_id:claim.claim_id,
  ...(operation==='progress'?{note:'must not persist'}:operation==='renew_claim'?{lease_ms:60000}:
    {outcome:'completed',summary:'held',result:native?JSON.stringify({source:'fixture',policy:'fixture'}):'must not persist'}),
  ...(native?{command_key:'held-'+operation,expected_revision:claim.revision,...(operation==='finish'?{artifact_ids:[]}:{})}:{})});
for(const native of [false,true]) for(const operation of native?['progress','renew_claim','finish']:['progress','finish'])
test('control: held authenticated '+operation+' by the live holder succeeds ('+(native?'native':'legacy')+')',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:noDestination(),native}),a=f.connect('held-a');
  const id='req_control_'+operation+'_'+native;await f.submit(id);
  const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
  const complete=await f.heldRpc(a,operation,heldArgs(operation,id,claim,native)),reply=await complete();
  assert.equal(reply.body.result?.isError,false,JSON.stringify(reply));
});
for(const native of [false,true]) for(const change of ['revoke','replace'])
for(const operation of native?['progress','renew_claim','finish']:['progress','finish'])
test('held authenticated '+operation+' refuses '+change+' ('+(native?'native':'legacy')+')',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:noDestination(),native}),a=f.connect('held-a');
  const id='req_commit_'+operation+'_'+change+'_'+native;await f.submit(id);
  const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
  const args=heldArgs(operation,id,claim,native);
  const complete=await f.heldRpc(a,operation,args),before=f.mutationState(id);
  if(change==='revoke')f.auth.revokeGrant(a.grantId,'fixture');else f.connect('held-b','dot',true);
  const reply=await complete();
  assert.equal(reply.status,200,'must reach dispatch using the already authenticated principal');
  assert.equal(reply.body.result?.isError,true,JSON.stringify(reply));
  assert.match(reply.body.result.content[0].text,/connection_not_live/);
  assert.deepEqual(f.mutationState(id),before,'refusal changed claim/lease, revision, progress, report or receipt');
});


// ---- Complete fence: native upload, workspace tools, ask/consume and the get cursor -------------------------------
// Each refusal compares a full snapshot (every table row for the assignment, plus its files), not only the error.
async function heldChange(f,holder,change,name,args,id) {
  const complete=await f.heldRpc(holder,name,args),before=f.snapshot(id);
  if(change==='revoke')f.auth.revokeGrant(holder.grantId,'fixture');else f.connect('held-b','dot',true);
  const reply=await complete();
  return {reply,before,after:f.snapshot(id),revoked:f.revokedFacts(id)};
}
function assertRefused({reply,before,after,revoked},label) {
  assert.equal(reply.status,200,label+': must reach dispatch using the already authenticated principal');
  assert.equal(reply.body.result?.isError,true,label+': '+JSON.stringify(reply));
  assert.match(reply.body.result.content[0].text,/connection_not_live/,label);
  assert.deepEqual(after,before,label+': the refusal changed state');
  assert.deepEqual(revoked?.map(e=>e.reason),['connection_not_live'],label+': the refusal records one revoked-connection fact');
}
const uploadArgs=(id,claim,tag)=>{const bytes=Buffer.from('held upload '+tag);
  return {request_id:id,claim_id:claim.claim_id,artifact_id:'art_held_'+tag,offset:0,data_base64:bytes.toString('base64'),final:true,
    sha256:createHash('sha256').update(bytes).digest('hex'),command_key:'chunk-'+tag,expected_revision:claim.revision};};
const NEW_FILE_PATCH='diff --git a/out.txt b/out.txt\nnew file mode 100644\n--- /dev/null\n+++ b/out.txt\n@@ -0,0 +1 @@\n+held patch\n';

test('workspace normalizes additions only for absent granted output files',()=> {
  const dir=fs.mkdtempSync(path.join(root,'output-header-'));
  try {
    const git=(...args)=>execFileSync('git',['-C',dir,...args],{stdio:'ignore'});
    git('init','-q');
    fs.writeFileSync(path.join(dir,'README.md'),'fixture\n');
    git('add','README.md');
    git('-c','user.email=fixture@example.invalid','-c','user.name=Fixture','commit','-qm','fixture');
    const assignment={execution_scope:'implementation',scope_paths:['.'],output_paths:['out.txt','canonical.txt']};
    const current={status:'claimed',assignment};
    const workspace={context(){},checkedPatchReapplication:()=>null,ensure:()=>({dir,input:{},a:current}),
      store:{get:()=>current,assignmentMetadata:()=>current,transaction:fn=>fn(),assertClaim(){}},noteIgnoredWritten(){},diff:()=>({sha256:'fixture',paths:[],omissions:[]})};
    const apply=patch=>Workspace.prototype.apply.call(workspace,'request','claim','subject',patch);
    const short=file=>`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1 @@\n+fixture line\n`;
    assert.deepEqual(apply(short('out.txt')).files,['out.txt']);
    assert.equal(fs.readFileSync(path.join(dir,'out.txt'),'utf8'),'fixture line\n');
    assert.throws(()=>apply(short('other.txt')),/patch rejected: other\.txt:.*new file mode 100644/);
    assert.equal(fs.existsSync(path.join(dir,'other.txt')),false);
    assert.throws(()=>apply(short('out.txt')),/already exists/);
    assert.deepEqual(apply(NEW_FILE_PATCH.replaceAll('out.txt','canonical.txt')).files,['canonical.txt']);
    assert.equal(fs.readFileSync(path.join(dir,'canonical.txt'),'utf8'),'held patch\n');
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

const workspaceArgs=(tool,id,claim)=>({request_id:id,claim_id:claim.claim_id,
  ...({list_files:{},read_file:{path:'README.md'},apply_patch:{patch:NEW_FILE_PATCH},run_check:{check_id:'default'},workspace_result:{}})[tool]});

test('control: held native artifact_chunk by the live holder seals the upload',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:noDestination(),native:true}),a=f.connect('held-a'),id='req_chunk_control';
  await f.submit(id);const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
  const reply=await (await f.heldRpc(a,'artifact_chunk',uploadArgs(id,claim,'control')))();
  assert.equal(reply.body.result?.isError,false,JSON.stringify(reply));
  assert.equal(f.revision(id),claim.revision+1,'a sealed upload is a protocol command');
});
for(const change of ['revoke','replace']) test('held native artifact_chunk refuses '+change+' and changes nothing',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:noDestination(),native:true}),a=f.connect('held-a'),id='req_chunk_'+change;
  await f.submit(id);const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
  const attempt=await heldChange(f,a,change,'artifact_chunk',uploadArgs(id,claim,change),id);
  assertRefused(attempt,'artifact_chunk');
  assert.equal(f.revision(id),claim.revision,'the protocol revision did not move');
  assert.deepEqual(attempt.after.tables.artifacts,[],'no artifact row');
});

test('held legacy artifact_chunk refuses revoke and changes nothing (legacy upload is fenced by the activity touch)',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:noDestination()}),a=f.connect('held-a'),id='req_chunk_legacy';
  await f.submit(id);const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
  const {command_key,expected_revision,...legacyArgs}=uploadArgs(id,claim,'legacy');
  const attempt=await heldChange(f,a,'revoke','artifact_chunk',legacyArgs,id);
  assertRefused(attempt,'legacy artifact_chunk');
  assert.deepEqual(attempt.after.tables.artifacts,[]);
});

test('workspace listing shows authorized future files before creation only on the first page',()=>{
  const dir=fs.mkdtempSync(path.join(root,'creatable-'));
  try {
    const assignment={scope_paths:['tests','elsewhere'],output_paths:['tests/new.test.mjs','tests/another.test.mjs']};
    const list=(p='',limit=200,cursor='')=>Workspace.prototype.list.call(
      {ensure:()=>({dir,a:{assignment}})},'id','claim','subject',p,limit,'dot',cursor);
    const future=['tests/another.test.mjs','tests/new.test.mjs'];
    assert.deepEqual(list().creatable,future);
    assert.deepEqual(list('tests'),{files:[],truncated:false,creatable:future});
    assert.throws(()=>list('elsewhere'),/file not found/);
    assert.throws(()=>list('tests',1,'tests/old.test.mjs'),/cursor not found/);

    fs.mkdirSync(path.join(dir,'elsewhere'));
    fs.symlinkSync('elsewhere',path.join(dir,'tests'));
    assert.throws(()=>list('tests'),/symlink traversal denied/);
    fs.unlinkSync(path.join(dir,'tests'));

    fs.mkdirSync(path.join(dir,'tests'));
    fs.writeFileSync(path.join(dir,'tests','existing.mjs'),'fixture');
    fs.writeFileSync(path.join(dir,'elsewhere','existing.mjs'),'fixture');
    assert.deepEqual(list('tests').creatable,future);
    assert.deepEqual(list('elsewhere').creatable,[]);
    const page=list('',1);
    assert.deepEqual(page.creatable,future);
    assert.equal(Object.hasOwn(list('',1,page.next_cursor),'creatable'),false);
    fs.writeFileSync(path.join(dir,'tests','new.test.mjs'),'fixture');
    assert.deepEqual(list('tests').creatable,['tests/another.test.mjs']);
    assert.ok(list('tests').files.includes('tests/new.test.mjs'));
    delete assignment.output_paths;
    assert.equal(Object.hasOwn(list(),'creatable'),false);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

// Share only the serial native workspace matrix. Every case has a fresh
// authenticated connection and work ID. The case closes its held requests,
// cancels its job and revokes its credentials before the next test.
// Tests with other profiles, configuration edits or restarts keep their own server.
// A cancelled native job whose run has no stop proof keeps its lane charged, so each case
// uses up one of the bridge's 6 claim lanes (limits.json). A new bridge starts every 6 cases.
const WORKSPACE_CASES_PER_BRIDGE=6;
let workspaceBridge;
let workspaceCase=0;
async function workspaceFixture(t) {
  if(workspaceCase%WORKSPACE_CASES_PER_BRIDGE===0)workspaceBridge=null;
  const f=await (workspaceBridge??=fixture({after:fn=>suiteTeardowns.push(fn)},{workers:baseWorkers(),native:true}));
  const caseId=++workspaceCase;
  const grants=[],jobs=[],requests=[];
  const c = {
    ...f,
    connect(name,...args) {
      const grant=f.connect(caseId+'-'+name,...args);
      grants.push(grant);
      return grant;
    },
    async submit(id,...args) {
      assert.equal(f.state(id).status,undefined,'case job already exists');
      const result=await f.submit(id,...args);
      jobs.push(id);
      return result;
    },
    heldRpc:(client,name,args)=>f.heldRpc(client,name,args,{after:fn=>requests.push(fn)}),
  };
  t.after(async()=>{
    try {
      for(const close of requests) close();
      for(const id of jobs) {
        const result=await f.ownerPost('/cancel',{id,command_key:'fixture-close-'+id,expected_revision:f.revision(id)});
        assert.equal(result.error,undefined,JSON.stringify(result));
        assert.equal(f.state(id).status,'cancelled','case still has an active job');
      }
      assert.equal(fs.readFileSync(f.workersFile,'utf8'),JSON.stringify(baseWorkers()),'shared config changed');
    } finally {
      for(const grant of grants) f.auth.revokeGrant(grant.grantId,'fixture case complete');
    }
    for(const grant of grants) {
      assert.equal((await f.rpc(grant,'list_tools')).error,'HTTP 401','previous case can still use its credential');
    }
  });
  return c;
}

const WORKSPACE_TOOLS=['list_files','read_file','apply_patch','run_check','workspace_result'];
for(const tool of WORKSPACE_TOOLS) test('control: held native '+tool+' by the live holder succeeds',{timeout:90000},async t=>{
  const f=await workspaceFixture(t),a=f.connect('held-a'),id='req_ws_control_'+tool;
  await f.submit(id,{repo:true,implementation:true});const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
  const reply=await (await f.heldRpc(a,tool,workspaceArgs(tool,id,claim)))();
  assert.equal(reply.body.result?.isError,false,JSON.stringify(reply));
});
for(const tool of WORKSPACE_TOOLS) for(const change of ['revoke','replace'])
test('held native '+tool+' refuses '+change+' and changes nothing (read-only tools included)',{timeout:90000},async t=>{
  const f=await workspaceFixture(t),a=f.connect('held-a'),id='req_ws_'+tool+'_'+change;
  await f.submit(id,{repo:true,implementation:true});const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
  // Create the worktree first, so a refused call that wrote to it would show in the file snapshot.
  assert.equal((await f.rpc(a,'list_files',{request_id:id,claim_id:claim.claim_id})).error,undefined);
  const attempt=await heldChange(f,a,change,tool,workspaceArgs(tool,id,claim),id);
  assertRefused(attempt,tool);
  assert.ok(Object.keys(attempt.after.files).length>0,'the snapshot covers the worktree files');
  assert.equal(f.revision(id),claim.revision,'the protocol revision did not move');
});
test('held legacy apply_patch refuses revoke and changes nothing (the fence is not native-only)',{timeout:90000},async t=>{
  const f=await fixture(t,{workers:baseWorkers()}),a=f.connect('held-a'),id='req_ws_legacy_patch';
  await f.submit(id,{repo:true,implementation:true});const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
  assert.equal((await f.rpc(a,'list_files',{request_id:id,claim_id:claim.claim_id})).error,undefined);
  assertRefused(await heldChange(f,a,'revoke','apply_patch',workspaceArgs('apply_patch',id,claim),id),'legacy apply_patch');
});

// Built-in HTTP ask and consume: the server must pass the authenticated connection (removing it fails the controls too).
const askArgs=(id,claim,native,tag)=>({request_id:id,claim_id:claim.claim_id,question_id:'Q_'+tag,text:'held question',
  ...(native?{command_key:'ask-'+tag,expected_revision:claim.revision}:{})});
// ask_question and consume_answer exist only in the protocol-v0 catalog, so the HTTP tests are native; the Store tests cover legacy.
for(const native of [true]) {
  const mode=native?'native':'legacy';
  test('control: held ask_question then consume_answer by the live holder succeed ('+mode+')',{timeout:60000},async t=>{
    const f=await fixture(t,{workers:noDestination(),native}),a=f.connect('held-a'),id='req_qa_control_'+mode;
    await f.submit(id);const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
    const asked=await (await f.heldRpc(a,'ask_question',askArgs(id,claim,native,'c')))();
    assert.equal(asked.body.result?.isError,false,JSON.stringify(asked));
    const answered=await f.ownerPost('/answer',{id,question_id:'Q_c',text:'because',...(native?{command_key:'answer-c',expected_revision:f.revision(id)}:{})});
    assert.ok(!answered.error,JSON.stringify(answered));
    const consumed=await (await f.heldRpc(a,'consume_answer',{request_id:id,claim_id:claim.claim_id,question_id:'Q_c',
      ...(native?{command_key:'consume-c',expected_revision:f.revision(id)}:{})}))();
    assert.equal(consumed.body.result?.isError,false,JSON.stringify(consumed));
    assert.match(consumed.body.result.content[0].text,/because/);
  });
  for(const change of ['revoke','replace']) {
    test('held ask_question refuses '+change+' and records nothing ('+mode+')',{timeout:60000},async t=>{
      const f=await fixture(t,{workers:noDestination(),native}),a=f.connect('held-a'),id='req_ask_'+change+'_'+mode;
      await f.submit(id);const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
      const attempt=await heldChange(f,a,change,'ask_question',askArgs(id,claim,native,'h'),id);
      assertRefused(attempt,'ask_question');
      assert.deepEqual(attempt.after.tables.job_questions,[]);
    });
    test('held consume_answer refuses '+change+', consumes nothing and does not leak the answer ('+mode+')',{timeout:60000},async t=>{
      const f=await fixture(t,{workers:noDestination(),native}),a=f.connect('held-a'),id='req_consume_'+change+'_'+mode;
      await f.submit(id);const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
      assert.ok((await f.rpc(a,'ask_question',askArgs(id,claim,native,'h'))).recorded);
      const answered=await f.ownerPost('/answer',{id,question_id:'Q_h',text:'SECRET_ANSWER_TEXT',...(native?{command_key:'answer-h',expected_revision:f.revision(id)}:{})});
      assert.ok(!answered.error,JSON.stringify(answered));
      const attempt=await heldChange(f,a,change,'consume_answer',{request_id:id,claim_id:claim.claim_id,question_id:'Q_h',
        ...(native?{command_key:'consume-h',expected_revision:f.revision(id)}:{})},id);
      assertRefused(attempt,'consume_answer');
      assert.doesNotMatch(JSON.stringify(attempt.reply),/SECRET_ANSWER_TEXT/);
      assert.equal(attempt.after.tables.job_questions[0].consumed_at,null);
    });
  }
}

// The get note-seen cursor: only the live holding connection moves it. Anyone else still reads, and nothing changes.
const CURSOR_ACTIVITY=['last_seen_note_seq','last_tool','last_tool_at','tool_calls'];
for(const native of [false,true]) {
  const mode=native?'native':'legacy';
  async function cursorFixture(t,tag) {
    const f=await fixture(t,{workers:noDestination(),native}),a=f.connect('cursor-a'),id='req_cursor_'+tag+'_'+mode;
    await f.submit(id);const claim=await f.rpc(a,'claim',f.claimArgs(id));assert.ok(claim.claim_id,JSON.stringify(claim));
    const note=await f.ownerPost('/note',{id,text:'owner note after the claim'});assert.ok(!note.error,JSON.stringify(note));
    assert.equal(f.claimRow(id).last_seen_note_seq,0,'the note is unseen');
    return {f,a,id,claim};
  }
  // A request that was under way when its sign-in ended is told so, and gets nothing of the job.
  const assertRefusedUnchanged=(reply,before,after,label)=>{
    assert.equal(reply.body.result?.isError,true,label+': get is refused: '+JSON.stringify(reply));
    assert.equal(JSON.parse(reply.body.result.content[0].text).error,'connection_not_live',label);
    for(const own of [before.tables.assignments[0].request_id,'owner note after the claim'])
      assert.equal(JSON.stringify(reply.body).includes(own),false,label+': the refusal holds '+own);
    assert.deepEqual(after,before,label+': get changed state');
    assert.equal(after.tables.claims[0].last_seen_note_seq,0,label+': cursor moved');
  };
  test('control: the granting connection get advances the note cursor ('+mode+')',{timeout:60000},async t=>{
    const {f,a,id}=await cursorFixture(t,'control'),before=f.snapshot(id);
    const lastObserved = Math.max(Date.parse(before.tables.claims[0].last_claim_activity_at),
      Date.parse(before.tables.claims[0].last_tool_at));
    assert.ok(Number.isFinite(lastObserved), 'the initial grant has an activity timestamp');
    const stopWaiting = performance.now() + 1000;
    while (Date.now() <= lastObserved) {
      assert.ok(performance.now() < stopWaiting, 'fixture clock did not advance beyond the persisted timestamps');
      await new Promise(resolve => setImmediate(resolve));
    }
    const got=await f.rpc(a,'get',{request_id:id});assert.equal(got.error,undefined,JSON.stringify(got));
    const after=f.snapshot(id);
    const previous=before.tables.claims[0], current=after.tables.claims[0];
    assert.equal(current.last_seen_note_seq,1);
    assert.ok(Date.parse(current.last_claim_activity_at)>Date.parse(previous.last_claim_activity_at),'holder get did not record activity');
    assert.equal(current.tool_calls,previous.tool_calls+1);
    assert.equal(current.last_tool,'get');
    const leaseFields=['lease_deadline_at','lease_deadline_monotonic_ms','lease_boot_id','lease_ms'];
    const changed=changedColumns(previous,current);
    assert.deepEqual(changed.filter(key=>!leaseFields.includes(key)).sort(),[...CURSOR_ACTIVITY,'last_claim_activity_at'].sort());
    assert.deepEqual(changed.filter(key=>leaseFields.includes(key)),[],'get must not renew the deadline');
    // The holder's get also records that the note reached this claim (a correction receipt); nothing else changes.
    assert.equal(after.tables.note_deliveries.length,before.tables.note_deliveries.length+1,'note_deliveries');
    assert.ok(after.tables.note_deliveries.every(row=>row.request_id===id&&row.claim_id===current.claim_id),'note_deliveries');
    assert.equal(after.tables.note_ack_carriers.length,before.tables.note_ack_carriers.length+1,'note_ack_carriers');
    for(const table of Object.keys(before.tables).filter(x=>!['claims','note_deliveries','note_ack_carriers'].includes(x)))assert.deepEqual(after.tables[table],before.tables[table],table);
    assert.deepEqual(after.files,before.files);
  });
  for(const change of ['revoke','replace']) test('held get after '+change+' is refused and leaves the note cursor and all state unchanged ('+mode+')',{timeout:60000},async t=>{
    const {f,a,id}=await cursorFixture(t,change),complete=await f.heldRpc(a,'get',{request_id:id}),before=f.snapshot(id);
    if(change==='revoke')f.auth.revokeGrant(a.grantId,'fixture');else f.connect('cursor-b','dot',true);
    const reply=await complete();
    assertRefusedUnchanged(reply,before,f.snapshot(id),'held get');
  });
  test('a different live connection (the replacement) get reads but does not move the old holder\'s cursor ('+mode+')',{timeout:60000},async t=>{
    const {f,id}=await cursorFixture(t,'other'),b=f.connect('cursor-b','dot',true),before=f.snapshot(id);
    assert.equal(f.claimRow(id).connection_id!==b.connection_id,true,'the claim stays bound to the replaced connection');
    const got=await f.rpc(b,'get',{request_id:id});assert.equal(got.error,undefined,JSON.stringify(got));
    assert.equal(got.request_id??got.assignment?.request_id,id);
    const current=(await f.ownerPost('/status',{})).worker_instruction_release.workers.find(row=>row.worker==='dot');
    const after=f.snapshot(id);
    // A successful read sends release instructions to the live caller. This is per connection and leaves the job unchanged.
    const original=before.tables.worker_instruction_receipts, observed=after.tables.worker_instruction_receipts;
    const added=observed.filter(row=>!original.some(prior=>prior.principal_key===row.principal_key&&prior.release_id===row.release_id&&prior.worker===row.worker));
    assert.equal(added.length,1,JSON.stringify({original:original.length,observed:observed.length,released:!!got.worker_release,current}));
    const [receipt]=added;
    assert.equal(receipt.worker,'dot');
    assert.equal(receipt.release_id,got.worker_release.release_id);
    assert.ok(Number.isFinite(Date.parse(receipt.sent_at)));
    assert.equal(receipt.acknowledged_at,null);
    assert.equal(receipt.work_observed_at,null);
    assert.equal(current.identity_binding,'current');    assert.equal(current.sent_at,receipt.sent_at);
    assert.deepEqual({...after,tables:{...after.tables,worker_instruction_receipts:observed.filter(row=>row!==receipt)}},before);
    assert.equal(after.tables.claims[0].last_seen_note_seq,0);
  });
  test('get with no claim advances nothing and creates no claim ('+mode+')',{timeout:60000},async t=>{
    const f=await fixture(t,{workers:noDestination(),native}),a=f.connect('cursor-a'),id='req_cursor_noclaim_'+mode;
    await f.submit(id);assert.ok(!(await f.ownerPost('/note',{id,text:'owner note'})).error);
    const before=f.snapshot(id);
    const got=await f.rpc(a,'get',{request_id:id});assert.equal(got.error,undefined,JSON.stringify(got));
    const after=f.snapshot(id);
    const sent=after.tables.worker_instruction_receipts.filter(row=>!before.tables.worker_instruction_receipts
      .some(prior=>prior.worker===row.worker&&prior.principal_key===row.principal_key&&prior.release_id===row.release_id));
    assert.ok(sent.length<=1,'a passive read cannot record multiple instruction sends');
    for(const row of sent) {
      assert.equal(row.worker,'dot');
      assert.equal(row.release_id,got.worker_release?.release_id);
      assert.ok(Number.isFinite(Date.parse(row.sent_at)));
      assert.equal(row.acknowledged_at,null);
      assert.equal(row.work_observed_at,null);
    }
    assert.deepEqual({...after,tables:{...after.tables,worker_instruction_receipts:after.tables.worker_instruction_receipts
      .filter(row=>!sent.includes(row))}},before);
    assert.deepEqual(after.tables.claims,[]);
  });
}

test('a free eligible default-worker lane takes its first fixture job without changing its tool catalog',{timeout:60000},async t=>{
  const f=await fixture(t,{workers:baseWorkers(),native:true});
  const a=f.connect('first-eligible'), id='req_first_eligible_positive';
  const catalog=await f.rpc(a,'list_tools');
  assert.ok(catalog.tools?.some(tool=>tool.name==='finish_provider_refusal'&&tool.schema_hash),JSON.stringify(catalog));
  await f.submit(id);
  assert.equal(f.state(id).status,'queued');
  assert.equal(f.state(id).claims.length,0);
  const claim=await f.rpc(a,'claim',f.claimArgs(id));
  assert.ok(claim.claim_id,JSON.stringify(claim));
  const accepted=f.state(id);
  assert.equal(accepted.status,'claimed');
  assert.equal(accepted.claims.length,1);
  assert.equal(accepted.claims[0].claim_id,claim.claim_id);
  assert.equal(accepted.claims[0].worker,'dot');
  assert.deepEqual((await f.rpc(a,'list_tools')).tools,catalog.tools);
});

test('one current default-worker release receipt verifies with sealed owner report bytes',()=>{
  const config={release_id:'a'.repeat(64),activated_at:'2026-01-01T00:00:00.000Z',
    principals:{dot:{subject:'fixture-dot',connection_id:'fixture-connection'}}};
  const serving={activation_bound:true,release_id:config.release_id,
    instructions_sha256:'b'.repeat(64),schema_sha256:'c'.repeat(64)};
  const plan=workerProbePlan(config,'dot');
  const claim={claim_id:'fixture-claim',worker:'dot',...config.principals.dot,
    claimed_at:'2026-01-01T00:02:00.000Z'};
  const {activation_bound,...stamp}=serving;
  const result=JSON.stringify(stamp);
  const artifact=Buffer.from(JSON.stringify({format:'dalan-owner-report',result}));
  const row={request_id:plan.request_id,target_worker:'dot',status:'finished',
    assignment:plan,created_at:'2026-01-01T00:01:00.000Z',claim,
    report:{request_id:plan.request_id,claim_id:claim.claim_id,worker:'dot',result_authority:true,
      terminal:true,outcome:'completed',receipt_id:'report_fixture',created_at:'2026-01-01T00:03:00.000Z',
      result,workspace_evidence:{owner_report_artifact:{kind:'owner-report',
        artifact_id:'fixture-artifact',size:artifact.length,sha256:createHash('sha256').update(artifact).digest('hex')}}}};
  assert.deepEqual(verifyWorkerProbe(config,serving,'dot',row,artifact),
    {pass:true,worker:'dot',request_id:plan.request_id,receipt_id:'report_fixture'});
});
