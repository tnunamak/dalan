#!/usr/bin/env node
// Seven jobs under way, each at another stage (reading, patching, uploading, checking, asking, waiting for an answer, handing in),
// go through a restart, an update, an update that rolls back and one that is called off at the last moment. The drain, the seal and the server are the real ones; only the host
// sandbox of a check is replaced. Every worker does what a refusal tells it, repeat the same call, and nothing else. All seven must
// end as they would have without the restart: finished, on the same claim (a question gives its claim back), with no failed check.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fixtureEnv } from '../src/test-support/fixture-env.mjs';
import { seedPinnedFixtureMirror } from '../src/test-support/pinned-fixture-mirror.mjs';
import { sealServiceRestart } from '../src/service-update-runtime.mjs';
import { withConsumer } from './lib/test-consumer.mjs';
import { fetchForPublicHost } from '../src/test-support/public-host-fetch.mjs';

const root=path.resolve(new URL('..',import.meta.url).pathname);
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const REPO='example-owner/fixture',HOST='dalan.example.test',fetch=fetchForPublicHost(HOST);
// The worker is signed in, through a fixture sign-in service that stays up while Dalan restarts.
const {privateKey,publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});
const jwks=http.createServer((req,res)=>res.end(JSON.stringify({keys:[{...publicKey.export({format:'jwk'}),kid:'fixture',use:'sig'}]})));
await new Promise(resolve=>jwks.listen(0,'127.0.0.1',resolve));
const issuer=`http://127.0.0.1:${jwks.address().port}/realm`;
const token=()=>{
  const part=value=>Buffer.from(JSON.stringify(value)).toString('base64url');
  const body=`${part({alg:'RS256',kid:'fixture'})}.${part({iss:issuer,aud:`https://${HOST}`,exp:Math.floor(Date.now()/1000)+300,sub:'dot',azp:'fixture-client',scope:'dot-bridge.read dot-bridge.work'})}`;
  return `${body}.${sign('RSA-SHA256',Buffer.from(body),privateKey).toString('base64url')}`;
};
// The fixture check runs until the file `check-quick` exists. It honours a stop as the host supervisor does: ended, with proof.
const fakeHost=home=>`
import fs from 'node:fs';
import { Workspace } from ${JSON.stringify(new URL('../src/workspace.mjs',import.meta.url).href)};
Workspace.prototype.runConfined=async function(requestId,dir,argv,spec,{cancelled,onStarted}) {
  const started=Date.now(),stop={verified:true,reason:'systemd_control_group_stopped',remaining_pids:[]};
  onStarted?.({phase:'check'});
  let ended=false;
  while(!fs.existsSync(${JSON.stringify(path.join(home,'check-quick'))})&&!(ended=cancelled())) await new Promise(r=>setTimeout(r,50));
  const phase={name:'check',exit:{code:ended?125:0},bytes:Buffer.from('fixture check\\n'),timedOut:false,cancelled:ended,stop};
  return {...phase,phases:[phase],stop,budgets:spec.host_budget,usage:null,usage_complete:true,dependencies:null,duration_ms:Date.now()-started};
};`;

async function scenario(mode) {
  const home=fs.mkdtempSync(path.join(os.homedir(),'.tmp','seven-')),config=path.join(home,'.config/dalan'),data=path.join(home,'.local/share/dalan');
  const repo=path.join(home,'repo'),work=path.join(home,'work');
  const git=(...args)=>{const r=spawnSync('git',['-C',repo,...args],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
  fs.mkdirSync(repo);fs.mkdirSync(config,{recursive:true,mode:0o700});
  git('init','-q');git('config','user.name','Fixture');git('config','user.email','fixture@example.test');
  fs.writeFileSync(path.join(repo,'hello.txt'),'base\n');git('add','.');git('commit','-qm','base');
  const base=git('rev-parse','HEAD');
  seedPinnedFixtureMirror(repo,work,'dot',REPO);
  const budget={cpu_ms:10000,wall_ms:60000,memory_bytes:256*1024**2,processes:32,disk_write_bytes:8*1024**2,output_bytes:8192};
  fs.writeFileSync(path.join(config,'checks.json'),JSON.stringify({[REPO]:{checks:{default:{argv:['/runtime/node','-e','0'],host_budget:budget,timeout_ms:60000,output_bytes:8192}}}}),{mode:0o600});
  fs.writeFileSync(path.join(config,'host-check-allowlist.json'),JSON.stringify({version:1,checks:[{repo:REPO,check_id:'default'}]}),{mode:0o600});
  fs.writeFileSync(path.join(config,'limits.json'),JSON.stringify({max_claimed_outer_assignments:10}),{mode:0o600});
  fs.writeFileSync(path.join(config,'oauth.env'),`OAUTH_ISSUER=${issuer}\nOAUTH_AUDIENCE=https://${HOST}\nOAUTH_JWKS_URI=${issuer.replace('/realm','/jwks')}\nOAUTH_ALLOWED_SUBJECTS=dot\n`,{mode:0o600});
  fs.writeFileSync(path.join(config,'workers.json'),JSON.stringify({default_execution:'host',workers:{dot:{workspaceAllowed:true,max_concurrent:8,connections:[{issuer,subject:'dot',client_id:'fixture-client'}],repos:[REPO]}}}),{mode:0o600});
  const fixture=fixtureEnv(home,{DOT_BRIDGE_PORT:'0',DOT_BRIDGE_AUTH_MODE:'oauth',DOT_BRIDGE_TEST_OAUTH:'1',DOT_BRIDGE_RESUME_IDLE_MS:'0',
    DOT_BRIDGE_ENABLE_WORKSPACE:'1',DOT_BRIDGE_WORKSPACE_ROOT:work,DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE:repo,DALAN_HOST_CHECKS:'1'});
  const preload=path.join(home,'fake-host.mjs');fs.writeFileSync(preload,fakeHost(home));
  const env={...fixture,NODE_OPTIONS:`${fixture.NODE_OPTIONS} --import=${preload}`};
  let server,closed,port,output='',errors='',exited=true;
  const start=async()=>{
    output='';exited=false;port=undefined;
    server=spawn(process.execPath,['src/server.mjs'],{cwd:root,env,detached:true,stdio:['ignore','pipe','pipe']});
    closed=new Promise(resolve=>server.once('exit',()=>{exited=true;resolve();}));
    server.stdout.on('data',b=>{output+=b;const m=/^MCP listening on [\d.]+:(\d+)\r?\n/m.exec(output);if(m)port=Number(m[1]);});
    server.stderr.on('data',b=>{errors=(errors+b).slice(-6000);});
    for(const limit=Date.now()+20000;!port&&!exited&&Date.now()<limit;) await sleep(20);
    assert.ok(port,'server did not start: '+errors);
  };
  const stop=async()=>{if(!exited){try{process.kill(-server.pid,'SIGTERM');}catch{}await closed;}};
  const admin=(route,body)=>new Promise((resolve,reject)=>{
    const q=http.request({socketPath:path.join(data,'admin.sock'),path:route,method:body?'POST':'GET',headers:{'content-type':'application/json','x-owner-capability':'synthetic-owner-capability',
      'x-operator-key':fs.readFileSync(path.join(config,'operator.key'),'utf8').trim()}},r=>{let s='';r.on('data',b=>s+=b);r.on('end',()=>resolve(JSON.parse(s)));});
    q.on('error',reject);q.end(body?JSON.stringify(withConsumer(route,body)):undefined);
  });
  let secret,calls=0;
  const refusals=[];
  // One call as an MCP client makes it. A lost connection is null.
  const once=async(name,args)=>{
    let response;
    try {
      response=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json',authorization:`Bearer ${token()}`},body:JSON.stringify({jsonrpc:'2.0',id:++calls,method:'tools/call',params:{name,arguments:args}})});
      const body=await response.json();
      assert.equal(response.status,200,`${name}: HTTP ${response.status} ${JSON.stringify(body)}`);
      return body.result;
    } catch(error) { if(error.code==='ERR_ASSERTION') throw error; return null; }
  };
  const told=result=>result?.isError===true&&result.structuredContent?.retryable===true&&result.structuredContent.carried_out===false;
  // The worker: repeats a call that was not carried out, or whose answer was lost, with the same arguments.
  const persist=async(name,args)=>{
    for(const limit=Date.now()+60000;Date.now()<limit;) {
      const result=await once(name,args);
      if(result===null||told(result)) { if(result) refusals.push([name,result.structuredContent.code]);await sleep(150);continue; }
      assert.notEqual(result.isError,true,`${name}: ${JSON.stringify(result.content)}`);
      return JSON.parse(result.content[0].text);
    }
    assert.fail(`${name} was never carried out`);
  };
  const query=(sql,...args)=>{const db=new DatabaseSync(path.join(data,'bridge.db'),{readOnly:true});try{return db.prepare(sql).all(...args);}finally{db.close();}};
  const patchOf=name=>`diff --git a/${name} b/${name}\nnew file mode 100644\n--- /dev/null\n+++ b/${name}\n@@ -0,0 +1 @@\n+${name}\n`;
  try {
    await start();
    secret=fs.readFileSync(path.join(config,'env'),'utf8').match(/^BRIDGE_PATH_SECRET=(.+)$/m)[1];
    const jobs={};
    for(const stage of ['reading','patching','uploading','checking','asking','waiting','handing_in']) {
      const request_id=`req_${stage}`;
      const sent=await admin('/submit',{delivery:'none',execution:'host',owner_token:'synthetic-owner-capability',assignment:{schema_version:1,request_id,brief:'fixture',
        inputs:[{github_repo:REPO,base_sha:base}],expected_output:'patch',execution_scope:'implementation',scope_paths:['.']}});
      assert.equal(sent.error,undefined,JSON.stringify(sent));
      const claim=await persist('claim',{request_id,claimant:'fixture-worker'});
      assert.ok(claim.claim_id,JSON.stringify(claim));
      jobs[stage]={request_id,claim_id:claim.claim_id};
    }
    const {reading,patching,uploading,checking,asking,waiting,handing_in:handing}=jobs;
    const file=Buffer.from('a small upload in two parts\n'),sha256=createHash('sha256').update(file).digest('hex');
    const part=(from,to,final)=>({...uploading,artifact_id:'art_fixture_upload_1',offset:from,data_base64:file.subarray(from,to).toString('base64'),sha256,final});
    // Questions go through call_tool_write, as in the tool list that workers have. Asking ends the run on the job: the worker gives the
    // claim back, and the job returns with the answer.
    const hashes=new Map((await persist('list_tools',{})).tools.map(tool=>[tool.name,tool.schema_hash]));
    const wrapped=(tool,args)=>['call_tool_write',{tool,arguments:args,schema_hash:hashes.get(tool),idempotency_key:`${tool}-${args.request_id}`}];
    const ask=async(job,question_id)=>{
      await persist(...wrapped('ask_question',{...job,question_id,text:'Which one?'}));
      await persist('release',{...job,epoch:1});
    };
    // Each job reaches its stage.
    await persist('read_file',{...reading,path:'hello.txt'});
    await persist('apply_patch',{...patching,patch:patchOf('one.txt')});
    await persist('artifact_chunk',part(0,10,false));
    await persist('apply_patch',{...checking,patch:patchOf('checked.txt')});
    const running=once('run_check',{...checking,check_id:'default'});
    await ask(waiting,'q-waiting');
    // This one hands in its change as an uploaded patch, which Dalan applies before its own check.
    const change=Buffer.from(patchOf('handed.txt')),handIn={...handing,outcome:'completed',summary:'done',result:'done',artifact_ids:['art_fixture_patch_1']};
    await persist('artifact_chunk',{...handing,artifact_id:'art_fixture_patch_1',offset:0,data_base64:change.toString('base64'),sha256:createHash('sha256').update(change).digest('hex'),final:true});
    const handingIn=once('finish',handIn);
    for(const limit=Date.now()+15000;query("SELECT 1 FROM check_jobs WHERE status='running'").length<2;) { assert.ok(Date.now()<limit,'both checks run: '+errors);await sleep(50); }
    const before=new Map(query('SELECT request_id,claim_id,epoch,lease_deadline_at FROM claims').map(row=>[row.request_id,row]));

    // Room for a slow machine. A stop that never ends uses it up and fails the test.
    process.env.DALAN_UPGRADE_DRAIN_TIMEOUT_MS='60000';
    const sealed=sealServiceRestart(home);
    for(const limit=Date.now()+5000;(await admin('/quiesce')).phase!=='draining';) { assert.ok(Date.now()<limit);await sleep(50); }
    // While Dalan drains, a worker goes on with the job it holds.
    assert.notEqual((await once('apply_patch',{...patching,patch:patchOf('two.txt')})).isError,true,'a held job still takes a patch');
    assert.notEqual((await once('artifact_chunk',part(10,20,false))).isError,true,'a held job still takes an upload');
    assert.ok(told(await once('claim',{request_id:'req_none',claimant:'fixture-worker'})),'new work waits');
    // The checks never end by themselves. The drain would stop them late in its budget (upgrade-drain-quiescent-test); after 20 s
    // Dalan answers a hand-in without its check, so ask for the stop now, with the same call.
    assert.equal((await admin('/quiesce',{on:true,phase:'draining',stop_checks:true})).checks_stopping,true);
    const drained=await sealed;
    assert.equal(drained.phase,'sealed');
    const cut=await handingIn;
    assert.ok(told(cut),'a hand-in whose check was stopped is not taken: '+JSON.stringify(cut));
    assert.equal(query('SELECT 1 FROM reports').length,0);
    const stopped=JSON.parse((await running).content[0].text);
    assert.equal(stopped.status,'interrupted',JSON.stringify(stopped));
    assert.match(stopped.error,/did not fail/);
    assert.ok(told(await once('get',{request_id:reading.request_id,claim_id:reading.claim_id})),'sealed: told when to repeat');

    const copy=path.join(home,'sealed-copy');
    if(mode==='rollback') { fs.mkdirSync(copy);for(const name of fs.readdirSync(data).filter(name=>/^bridge\.db(?:-|$)/.test(name)))fs.copyFileSync(path.join(data,name),path.join(copy,name)); }
    if(mode!=='called-off') await stop();
    fs.writeFileSync(path.join(home,'check-quick'),'');
    // All seven workers go on calling from here, through the stop and the start.
    const steps=Promise.all([
      persist('read_file',{...reading,path:'hello.txt'}),
      persist('apply_patch',{...patching,patch:patchOf('three.txt')}),
      persist('artifact_chunk',part(20,file.length,true)),
      persist('workspace_result',checking),
      ask(asking,'q-asking'),
      persist('list_pending',{}),
      persist('finish',handIn)]);
    void steps.catch(()=>{});
    const journal=path.join(home,'update-transaction.json');
    const updating=mode==='update'||mode==='rollback';
    if(updating) fs.writeFileSync(journal,JSON.stringify({home,phase:'switched'}),{mode:0o600});
    if(mode==='called-off') { await sleep(500);assert.equal((await admin('/quiesce',{on:false})).on,false); }
    else await start();
    if(updating) {
      await sleep(1200);
      assert.ok(refusals.some(([,code])=>code==='service_updating'),'a new version that is not confirmed says when to repeat');
      if(mode==='rollback') {
        await stop();
        for(const name of fs.readdirSync(data).filter(name=>/^bridge\.db(?:-|$)/.test(name)))fs.rmSync(path.join(data,name));
        for(const name of fs.readdirSync(copy))fs.copyFileSync(path.join(copy,name),path.join(data,name));
        fs.rmSync(journal);await start();
      } else fs.rmSync(journal);
    }
    await steps;
    const after=new Map(query('SELECT request_id,claim_id,epoch,lease_deadline_at FROM claims').map(row=>[row.request_id,row]));
    for(const [id,row] of before) {
      if(id===asking.request_id||id===waiting.request_id) continue; // given back with their question
      assert.equal(after.get(id).claim_id,row.claim_id,`${id} keeps its claim`);
      assert.equal(after.get(id).epoch,row.epoch);
      assert.ok(after.get(id).lease_deadline_at>=row.lease_deadline_at,`${id}: a lease only ends later`);
    }
    // The stopped check starts again by itself, under the id that the worker was given.
    let resumed;
    for(const limit=Date.now()+15000;;) {
      resumed=(await persist('workspace_result',checking)).checks.find(check=>check.check_run_id===stopped.resumed_as);
      assert.ok(resumed,'the promised check is there');
      if(!['queued','running'].includes(resumed.status)) break;
      assert.ok(Date.now()<limit,JSON.stringify(resumed));await sleep(200);
    }
    assert.equal(resumed.status,'completed',JSON.stringify(resumed).slice(0,600));
    for(const [job,question_id] of [[asking,'q-asking'],[waiting,'q-waiting']]) {
      const answered=await admin('/answer',{id:job.request_id,question_id,text:'This one'});
      assert.equal(answered.error,undefined,JSON.stringify(answered));
      const again=await persist('claim',{request_id:job.request_id,claimant:'fixture-worker'});
      assert.ok(again.claim_id,JSON.stringify(again));job.claim_id=again.claim_id;
      assert.equal((await persist(...wrapped('consume_answer',{...job,question_id}))).answer,'This one');
    }
    for(const job of [reading,patching,checking,asking,waiting]) await persist('finish',{...job,outcome:'completed',summary:'done',result:'done'});
    await persist('finish',{...uploading,outcome:'completed',summary:'done',result:'done',artifact_ids:['art_fixture_upload_1']});
    assert.deepEqual(query('SELECT a.request_id,a.status,r.outcome FROM assignments a LEFT JOIN reports r USING(request_id) ORDER BY 1').map(row=>({...row})),
      Object.values(jobs).map(({request_id})=>({request_id,status:'finished',outcome:'completed'})).sort((a,b)=>a.request_id<b.request_id?-1:1));
    const failed=query("SELECT request_id,reason FROM lifecycle_events WHERE type='check_failed'");
    assert.ok(failed.every(row=>/;interrupted$/.test(row.reason)),'no check counts as failed: '+JSON.stringify(failed));
    console.log(`PASS ${mode}: seven jobs under way all finished`);
  } finally {
    await stop();
    if(process.env.KEEP_TEST_FIXTURES==='1') console.log('kept '+home,errors); else fs.rmSync(home,{recursive:true,force:true});
  }
}
fs.mkdirSync(path.join(os.homedir(),'.tmp'),{recursive:true});
// Two at a time.
try { for(const modes of process.argv[2]?[[process.argv[2]]]:[['restart','update'],['rollback','called-off']]) await Promise.all(modes.map(scenario)); }
finally { jwks.close(); }
