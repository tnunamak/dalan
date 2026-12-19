// Public-tool requirements through the real server: submit gates, dry-run and
// 400 mapping, queued get hiding, owner status, claim refusal code and batch
// room generation. Fixture admission is injected into main(); the direct
// entry passes none, so installed code stays issuerless and resolverless.
// The fixture state file flips what routeFor resolves: undefined is the
// current route (submit/owner), the exact generation key is list/claim's.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {portFromListeningBanner} from './test-support/port.mjs';
import {stopChild} from './test-support/process.mjs';

const root=path.resolve(new URL('..',import.meta.url).pathname);
const owner='fixture-owner-token';
const assignment=(id,scope='read-only')=>({schema_version:1,request_id:id,brief:'Search the public web for the fixture answer.',
  inputs:[],expected_output:'short report',execution_scope:scope});
const body=(id,over={})=>({assignment:assignment(id),delivery:'none',owner_token:owner,worker:'dot',execution:'none',
  required_capabilities:['web_search'],consumer:'owner-digest',action:'Read the fixture result.',...over});

test('public tool requirements are gated, mapped and hidden through the server',async t=>{
  const home=fs.mkdtempSync(path.join(os.homedir(),'.tmp','dalan-native-tool-'));
  const stateFile=path.join(home,'fixture-route.json');
  const setRoute=(generation,current)=>fs.writeFileSync(stateFile,JSON.stringify({generation,current}));
  setRoute(1,true);
  const childCode=`
    import fs from 'node:fs';
    import {main} from './src/server.mjs';
    import {createNativeToolAdmission,createToolProof} from './src/native-tool-proof.mjs';
    const both=['web_search','web_fetch'];
    const state=()=>JSON.parse(fs.readFileSync(process.env.FIXTURE_ROUTE_FILE,'utf8'));
    const route=()=>({id:'dot',realm:'fixture-realm',generation:state().generation,adapterRevision:'fixture-adapter',catalogRevision:'fixture-catalog'});
    let nonce=0;
    const proof=createToolProof({ttlMs:3600000,nonce:()=>String(++nonce),
      issuer:async challenge=>({...challenge,markerVerified:true,origin:'fixture-only'})});
    for(const tool of both) await proof.observe(route(),tool,both);
    const nativeToolAdmission=createNativeToolAdmission({proof,declaredFor:()=>both,
      routeFor:(worker,key)=>worker==='dot'&&(key==='subject:local-principal'||(key===undefined&&state().current))?route():null});
    await main({nativeToolAdmission});`;
  const env={...process.env,HOME:home,DALAN_LEGACY_PROFILE:'1',DOT_BRIDGE_PORT:'0',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',
    DOT_BRIDGE_BIND_HOST:'127.0.0.1',DALAN_HOST_CHECKS:'0',DALAN_CATALOG_PROFILE:'batch-claim-v1',FIXTURE_ROUTE_FILE:stateFile};
  const child=spawn(process.execPath,['--input-type=module','-e',childCode],{cwd:root,env,stdio:['ignore','pipe','pipe']});
  t.after(async()=>{await stopChild(child,{signal:'SIGTERM'});fs.rmSync(home,{recursive:true,force:true});});
  let out='';
  child.stdout.on('data',c=>{out+=c;});child.stderr.on('data',c=>{out+=c;});
  let port=null;
  for(let i=0;i<400&&!port&&child.exitCode===null;i++){await new Promise(r=>setTimeout(r,50));port=portFromListeningBanner(out);}
  assert(port,`server startup: ${out}`);
  const find=name=>{const found=[];const walk=d=>{for(const e of fs.readdirSync(d,{withFileTypes:true})){
    const f=path.join(d,e.name);if(e.name===name)found.push(f);else if(e.isDirectory())walk(f);}};walk(home);return found[0];};
  const secret=fs.readFileSync(find('env'),'utf8').match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  const operatorKey=fs.readFileSync(find('operator.key'),'utf8').trim();
  const socket=find('admin.sock');
  assert(socket,'admin socket');
  const admin=(route,method,payload,headers={})=>new Promise((resolve,reject)=>{
    const data=payload===undefined?undefined:JSON.stringify(payload);
    const req=http.request({socketPath:socket,path:route,method,
      headers:{'content-type':'application/json',...(data?{'content-length':Buffer.byteLength(data)}:{}),...headers}},
      res=>{let text='';res.on('data',c=>text+=c);res.on('end',()=>{
        let parsed;try{parsed=JSON.parse(text);}catch{parsed={text};}
        resolve({status:res.statusCode,body:parsed});});});
    req.on('error',reject);req.end(data);
  });
  const asOperator={'x-operator-key':operatorKey};
  const rpc=async(name,args)=>{
    const reply=await (await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',
      headers:{'content-type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})})).json();
    const result=reply.result;
    let parsed;try{parsed=JSON.parse(result.content[0].text);}catch{parsed=result.content[0].text;}
    return {isError:result.isError===true,structuredContent:result.structuredContent,parsed};
  };
  const ownerGet=id=>admin(`/get?id=${id}`,'GET',undefined,{'x-owner-capability':owner});
  const exists=async id=>(await admin(`/admission?id=${id}`,'GET')).body.exists;

  // Owner-only gate, then pinned/read-only/no-host/no-attachments gate.
  const noOwner=await admin('/submit','POST',body('tool_no_owner_job'));
  // The owner-only gate's public face is the masked owner denial.
  assert.equal(noOwner.status,400,JSON.stringify(noOwner.body));
  assert.equal(noOwner.body.code,'owner_access_unavailable');
  assert.equal(await exists('tool_no_owner_job'),false);
  for(const [id,over] of [
    ['tool_unpinned_job',{worker:undefined}],
    ['tool_implementation_job',{assignment:assignment('tool_implementation_job','implementation')}],
    ['tool_host_job',{execution:'host'}],
    ['tool_attached_job',{tools:[{name:'fixture_tool'}]}],
  ]){
    const reply=await admin('/submit','POST',body(id,over),asOperator);
    assert.equal(reply.status,400,`${id}: ${JSON.stringify(reply.body)}`);
    assert.match(JSON.stringify(reply.body),/pinned ordinary read-only work without host execution or attachments/);
    assert.equal(await exists(id),false);
  }

  // Verified current route: dry-run accepts without storing, submit queues.
  const dry=await admin('/submit-preview','POST',body('tool_dry_job'),asOperator);
  assert.equal(dry.status,200,JSON.stringify(dry.body));
  assert.equal(await exists('tool_dry_job'),false);
  for(const id of ['tool_first_job','tool_second_job']){
    const reply=await admin('/submit','POST',body(id),asOperator);
    assert.equal(reply.status,200,JSON.stringify(reply.body));
    assert.equal(reply.body.status,'queued');
  }
  const listed=await rpc('list_pending',{});
  assert.deepEqual(listed.parsed.assignments.map(row=>row.request_id).sort(),['tool_first_job','tool_second_job']);
  const workerGet=await rpc('get',{request_id:'tool_first_job'});
  assert.equal(workerGet.isError,false,JSON.stringify(workerGet.parsed));
  const ownerRead=await ownerGet('tool_first_job');
  assert.equal(ownerRead.status,200,JSON.stringify(ownerRead.body));
  assert.deepEqual(ownerRead.body.required_tool_status.map(tool=>[tool.capability,tool.state]),[['web_search','verified_until']]);
  assert.equal(ownerRead.body.required_tool_reason,undefined);

  // Current route gone, exact generation still verified: submit and owner
  // status (undefined) refuse/report unverified, list/get/batch (exact
  // generation) still see and grant the queued work.
  setRoute(1,false);
  const refused=await admin('/submit','POST',body('tool_refused_job'),asOperator);
  assert.equal(refused.status,400,JSON.stringify(refused.body));
  assert.equal(refused.body.code,'required_tool_unavailable');
  assert.deepEqual(refused.body.required_tools,['web_search']);
  assert.equal(refused.body.verdict,'reject');
  assert.equal(await exists('tool_refused_job'),false);
  const dryRefused=await admin('/submit-preview','POST',body('tool_dry_refused_job'),asOperator);
  assert.equal(dryRefused.status,200,JSON.stringify(dryRefused.body));
  assert.deepEqual([dryRefused.body.dry_run,dryRefused.body.stored,dryRefused.body.verdict,dryRefused.body.code],
    [true,false,'reject','required_tool_unavailable']);
  const ownerStale=await ownerGet('tool_first_job');
  assert.deepEqual(ownerStale.body.required_tool_status,[{capability:'web_search',state:'unverified'}]);
  assert.equal(ownerStale.body.required_tool_reason,'required_tool_unavailable');
  const stillListed=await rpc('list_pending',{});
  assert.equal(stillListed.parsed.assignments.length,2,'exact generation still lists both jobs');
  const batch=await rpc('claim',{next:1,claimant:'fixture-worker',acquisition_id:`fixture-${randomUUID()}`});
  assert.equal(batch.isError,false,JSON.stringify(batch.parsed));
  assert.equal(batch.parsed.claims.length,1,'batch room judged the exact generation, not the current route');
  const claimedId=batch.parsed.claims[0].request_id;
  const queuedId=claimedId==='tool_first_job'?'tool_second_job':'tool_first_job';

  // Generation rotated: proof no longer counts anywhere. The queued job is
  // hidden from list and worker get, batch grants nothing, and a direct
  // claim refuses with the structured code; the owner still sees it queued
  // with the unverified reason.
  setRoute(2,true);
  const hidden=await rpc('list_pending',{});
  assert.deepEqual(hidden.parsed.assignments,[]);
  const hiddenGet=await rpc('get',{request_id:queuedId});
  assert.equal(hiddenGet.isError,true);
  assert.match(JSON.stringify(hiddenGet.parsed),/assignment not found/);
  const emptyBatch=await rpc('claim',{next:1,claimant:'fixture-worker',acquisition_id:`fixture-${randomUUID()}`});
  assert.deepEqual(emptyBatch.parsed.claims,[]);
  const claimRefused=await rpc('claim',{request_id:queuedId,claimant:'fixture-worker'});
  assert.equal(claimRefused.isError,true);
  assert.equal(claimRefused.structuredContent?.code,'required_tool_unavailable');
  const ownerQueued=await ownerGet(queuedId);
  assert.equal(ownerQueued.body.status,'queued');
  assert.deepEqual(ownerQueued.body.required_tool_status,[{capability:'web_search',state:'unverified'}]);
  assert.equal(ownerQueued.body.required_tool_reason,'required_tool_unavailable');
});
