#!/usr/bin/env node
import assert from 'node:assert/strict';
import http from 'node:http';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { turnWakeOn } from './lib/wake-on-fixture.mjs';
import { startT3ResultFixture } from '../src/test-support/t3-result-fixture.mjs';

const repo=resolve(new URL('..',import.meta.url).pathname),home=await mkdtemp(join(tmpdir(),'dalan-bridge-wait-'));
const threadId='00000000-0000-4000-8000-000000000001';
let port;
const env={...process.env,HOME:home, DALAN_LEGACY_PROFILE: '1',DOT_BRIDGE_ALLOW_INSECURE_PUBLIC:'1',DOT_BRIDGE_BIND_HOST:'127.0.0.1',DOT_BRIDGE_WAIT_RESPONSE_DELAY_MS:'500',DOT_BRIDGE_PORT:'0',PATH:`${join(home,'bin')}:${process.env.PATH}`,NODE_ENV:'test',DALAN_T3CODE_BIN:join(home,'bin','t3code')};
const sleep=ms=>new Promise(resolveSleep=>setTimeout(resolveSleep,ms));
function run(argv,input) { return new Promise(resolveRun=>{const child=spawn(argv[0],argv.slice(1),{cwd:repo,env,stdio:['pipe','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);child.on('close',code=>resolveRun({code,stdout,stderr}));child.stdin.end(input);}); }
function start(argv) { const child=spawn(argv[0],argv.slice(1),{cwd:repo,env,stdio:['ignore','pipe','pipe']});let stdout='',stderr='';child.stdout.on('data',b=>stdout+=b);child.stderr.on('data',b=>stderr+=b);const done=new Promise(resolveDone=>child.on('close',(code,signal)=>resolveDone({code,signal,stdout,stderr})));return {child,done}; }
async function waitFor(test,label) { for(const deadline=performance.now()+5000;performance.now()<deadline;) { if(await test()) return; await sleep(25); } throw new Error(`timed out waiting for ${label}`); }
await mkdir(join(home,'.config','dot-bridge'),{recursive:true}); await mkdir(join(home,'bin'),{recursive:true});
await writeFile(join(home,'bin','t3code'),`#!/usr/bin/env node
const fs=require('fs'); const args=process.argv.slice(2);
if(args.includes('inspect')) console.log(JSON.stringify({ok:true,data:{runtime:{environmentId:'fake-environment'},thread:{id:'${threadId}',status:'active'}}}));
else if(args.includes('send')) { let body='';process.stdin.on('data',b=>body+=b);process.stdin.on('end',()=>{fs.appendFileSync(process.env.HOME+'/sent.jsonl',JSON.stringify(body)+'\\n');console.log(JSON.stringify({ok:true,data:{}}));}); }
else console.log(JSON.stringify({ok:true,data:{}}));
`,{mode:0o755});
const t3Fixture=await startT3ResultFixture({home,threadId,fakeCommand:join(home,'bin','t3code'),messageFile:'sent.jsonl'});
Object.assign(env,t3Fixture.env);
let service,serviceDone,serviceOutcome,scenarioPassed=false;
async function stopService() {
  if(!serviceDone)return;
  if(service.exitCode===null&&service.signalCode===null)service.kill('SIGTERM');
  let timer;
  const stopped=await Promise.race([serviceDone.then(()=>true),new Promise(resolveStop=>{timer=setTimeout(()=>resolveStop(false),5000);})]);
  clearTimeout(timer);
  if(!stopped) {service.kill('SIGKILL');await serviceDone;}
}
try {
  service=spawn(process.execPath,['src/server.mjs'],{cwd:repo,env,stdio:['ignore','pipe','pipe']});let output='';
  serviceDone=new Promise(resolveDone=>{
    service.once('error',error=>{serviceOutcome={error:error.message};resolveDone(serviceOutcome);});
    service.once('close',(code,signal)=>{serviceOutcome={code,signal};resolveDone(serviceOutcome);});
  });
  service.stdout.on('data',b=>{output+=b;port=Number(/MCP listening on [^:]+:(\d+)/.exec(output)?.[1])||undefined;});service.stderr.on('data',b=>process.stderr.write(b));
  await waitFor(()=>port||serviceOutcome,'service');
  assert.equal(serviceOutcome,undefined,`service exited before readiness: ${JSON.stringify(serviceOutcome)}`);
  assert.ok(port>0,'service did not report its bound port');
  // The raced request's fallback goes to a T3 thread, which is a wake: the owner turns wake on first (scripts/lib/wake-on-fixture.mjs).
  await turnWakeOn({home,caps:{chain:2,binding24h:8,owner24h:8}});
  const secret=(await readFile(join(home,'.config','dot-bridge','env'),'utf8')).match(/BRIDGE_PATH_SECRET=(.+)/)[1];
  async function rpc(name,arguments_) { const response=await fetch(`http://127.0.0.1:${port}/${secret}/mcp`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:arguments_}})});const body=await response.json();assert(!body.result.isError,body.result.content[0].text);return JSON.parse(body.result.content[0].text); }
  async function submit() { const request_id=`req_${randomUUID()}`,payload={schema_version:1,request_id,brief:'wait test',inputs:[],expected_output:'wait outcome',execution_scope:'read-only'};const result=await run([process.execPath,'bin/dalan.mjs','submit','--thread',threadId,'--stdin','--json'],JSON.stringify(payload));assert.equal(result.code,0,result.stderr);const claim=await rpc('claim',{request_id,claimant:'wait-test'});return {request_id,claim_id:claim.claim_id}; }
  async function finish(item,summary='done',result='done',outcome='completed') { return rpc('finish',{...item,outcome,summary,result}); }
  async function sentPayloads() {
    let text;
    try { text=await readFile(join(home,'sent.jsonl'),'utf8'); }
    catch(error) { if(error.code==='ENOENT')return [];throw error; }
    return text.split('\n').filter(Boolean).map(line=>{const payload=JSON.parse(line);assert.equal(typeof payload,'string');return payload;});
  }
  async function sentCount() { return (await sentPayloads()).length; }
  function deliveries(payloads,requestId) {
    return payloads.filter(text=>text.split(/[^A-Za-z0-9_-]+/).includes(requestId));
  }
  function assertRaceDelivery(payloads,requestId,summary) {
    const matches=deliveries(payloads,requestId);
    assert.equal(matches.length,1,'expected exactly one fallback for the raced request');
    // The wake names the finished request and a reference to the authorized result; it carries neither the summary nor the body.
    assert.ok(matches[0].includes('Result ready for request '+requestId+'.'),'fallback names the finished request');
    assert.ok(!matches[0].includes(summary),'fallback carries a reference, not the summary');
  }

  async function waitAttached() { await waitFor(()=>new Promise((resolve,reject)=>{const req=http.get({socketPath:join(home,'.local/share/dot-bridge/admin.sock'),path:'/status'},res=>{let out='';res.on('data',b=>out+=b);res.on('end',()=>resolve(JSON.parse(out).owner_waiter_count===1));});req.on('error',reject);}), 'owner waiter attachment'); }

  const completed=await submit(),completeWait=start([process.execPath,'bin/dalan.mjs','wait',completed.request_id,'--timeout','5']);await waitAttached();const exact='Original owner text ☕\r\n';const sealed=await finish(completed,'done',exact);const complete=await completeWait.done;assert.equal(complete.code,0,complete.stderr);const completedBody=JSON.parse(complete.stdout);assert.equal(completedBody.status,'finished');assert.equal(completedBody.request_id,completed.request_id);assert.ok(sealed.receipt_id);assert.equal(completedBody.receipt_id,sealed.receipt_id);assert.equal(completedBody.report_result,exact);assert.equal(await sentCount(),0,'finished waiter also sent T3 message');

  const ownerGet = await run([process.execPath, 'bin/dalan.mjs', 'get', completed.request_id, '--json']);
  assert.equal(ownerGet.code, 0, ownerGet.stderr);
  const getBody = JSON.parse(ownerGet.stdout);
  assert.match(getBody.result_cost ?? '', /^Cost: waited .*; worked .*; tokens not reported; allowance not reported\.$/);
  assert.equal(completedBody.result_cost, getBody.result_cost);
  assert.equal(completedBody.decide_command, undefined, 'ordinary answers are settled on reading');

  const blocked=await submit(),blockWait=start([process.execPath,'bin/dalan.mjs','wait',blocked.request_id,'--timeout','5']);await waitAttached();await rpc('progress',{...blocked,note:'QUESTION: choose a format',blocker:true});const blocker=await blockWait.done;assert.equal(blocker.code,3,blocker.stderr);assert.equal(JSON.parse(blocker.stdout).status,'question');assert.equal(await sentCount(),0,'blocker waiter also sent T3 message');
  await run([process.execPath,'bin/dalan.mjs','cancel',blocked.request_id,'--json']);

  const cancelled=await submit(),cancelWait=start([process.execPath,'bin/dalan.mjs','wait',cancelled.request_id,'--timeout','5']);await waitAttached();const receipt=await run([process.execPath,'bin/dalan.mjs','cancel',cancelled.request_id,'--json']);assert.equal(receipt.code,0,receipt.stderr);const cancelledResult=await cancelWait.done;assert.equal(cancelledResult.code,4,cancelledResult.stderr);assert.equal(JSON.parse(cancelledResult.stdout).status,'cancelled');

  const timedOut=await submit(),timeout=await run([process.execPath,'bin/dalan.mjs','wait',timedOut.request_id,'--timeout','1']);assert.equal(timeout.code,124,timeout.stderr);const idle=JSON.parse(timeout.stdout);assert.equal(idle.status,'timeout');assert.equal(idle.request_id,timedOut.request_id);
  for(const key of ['receipt_id','report_result','observed_turns','observed_tokens'])assert.equal(Object.hasOwn(idle,key),false);
  const later=await finish(timedOut,'done',exact);
  const original=await run([process.execPath,'bin/dalan.mjs','wait',timedOut.request_id,'--timeout','1']);
  const originalBody=JSON.parse(original.stdout);
  assert.equal(originalBody.request_id,timedOut.request_id);
  assert.equal(originalBody.receipt_id,later.receipt_id);
  assert.equal(originalBody.report_result,exact);

  const failed = await submit();
  await finish(failed, 'Could not finish', 'No result', 'failed');
  const failedWait = await run([process.execPath, 'bin/dalan.mjs', 'wait', failed.request_id, '--timeout', '1']);
  assert.equal(failedWait.code, 0, failedWait.stderr);
  const failedBody = JSON.parse(failedWait.stdout);
  assert.match(failedBody.decide_command, new RegExp(`decide ${failed.request_id} WORD`));
  assert.match(failedWait.stderr, /Decision on the failed job:/);
  const decided = await run([process.execPath, 'bin/dalan.mjs', 'decide', failed.request_id, 'useful_negative', '--json']);
  assert.equal(decided.code, 0, decided.stderr);
  const decidedGet = await run([process.execPath, 'bin/dalan.mjs', 'get', failed.request_id, '--json']);
  assert.equal(decidedGet.code, 0, decidedGet.stderr);
  assert.equal(JSON.parse(decidedGet.stdout).decide_command, undefined);

  const baseline=await sentPayloads();
  const raced=await submit(),raceWait=start([process.execPath,'bin/dalan.mjs','wait',raced.request_id,'--timeout','5']);
  const expectedSummary='race-summary-'+randomUUID();
  assert.equal(deliveries(baseline,raced.request_id).length,0,'race request was already delivered at baseline');
  await waitAttached();
  await finish(raced,expectedSummary);
  assert.equal(deliveries(await sentPayloads(),raced.request_id).length,0,'race request delivered before waiter kill');
  assert.equal(raceWait.child.exitCode,null,'race waiter already completed before kill');
  assert.equal(raceWait.child.signalCode,null,'race waiter already terminated before kill');
  assert.ok(raceWait.child.kill('SIGKILL'),'failed to kill pending race waiter');
  const killed=await raceWait.done;
  assert.equal(killed.signal,'SIGKILL','race waiter completed instead of being killed');
  // Wait up to 5 s (monotonic) for the raced request's own fallback, then keep watching briefly for a duplicate.
  // Unrelated traffic cannot satisfy the oracle: only a message that names this request counts.
  const deadline=performance.now()+5000;
  let observed=[],settleUntil=null;
  do {
    const payloads=await sentPayloads();
    assert.deepEqual(payloads.slice(0,baseline.length),baseline,'delivery baseline changed');
    observed=payloads.slice(baseline.length);
    const matches=deliveries(observed,raced.request_id);
    assert.ok(matches.length<=1,'duplicate fallback for raced request');
    if(matches.length) { assertRaceDelivery(observed,raced.request_id,expectedSummary);settleUntil??=performance.now()+500; }
    const now=performance.now();
    if(settleUntil!==null?now>=settleUntil:now>=deadline)break;
    await sleep(25);
  } while(true);
  assertRaceDelivery(observed,raced.request_id,expectedSummary);
  // Regression guard for the old shared-count false positive.
  assert.throws(()=>assertRaceDelivery(['unrelated delivery'],raced.request_id,expectedSummary));
  scenarioPassed=true;
  console.log('PASS wait exit codes, timeout, attached waiter suppression, and disconnect fallback');
} finally { if(scenarioPassed)t3Fixture.beginPassedTeardown();try {await stopService();} finally {try {await t3Fixture.close();} finally {await rm(home,{recursive:true,force:true});}} }
