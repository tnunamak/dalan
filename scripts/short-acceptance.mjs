#!/usr/bin/env node
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {adminRequest} from '../src/admin-http-client.mjs';
import {adminSocketPath} from '../src/admin-socket.mjs';
import {createRequesterWorkRoute,handleFrame} from '../src/mcp-stdio.mjs';
import {ownerToken} from '../src/owner-capability.mjs';
import {defaultPath} from '../src/paths.mjs';
import {harness} from './fault-cancel-finish-e2e.mjs';

export const CLAIM_LATENCY_LIMIT_MS=180_000;
const prompt='Make the toy greeting return hello, run its unit test, and return the tested patch.';
const requestIds=()=>({request_id:'accept_'+randomUUID(),subagent_id:'sg_'+randomUUID()});
const offerArgs=({request_id,subagent_id},brief=prompt)=>({subagent_id,consumer:'owner-digest',assignment:{
  schema_version:1,request_id,brief,inputs:[],expected_output:'The fixture result.',execution_scope:'read-only'
}});
const now=()=>new Date().toISOString();
const text=value=>String(value??'').replace(/\s+/g,' ').replaceAll('|','\\|').trim().slice(0,250);

export async function runToyWorker(home,{red=false}={}) {
  const dir=await mkdtemp(join(home,'toy-worker-'));
  await writeFile(join(dir,'greeting.mjs'),'export const greeting = () => "goodbye";\n');
  await writeFile(join(dir,'greeting.test.mjs'),`import assert from 'node:assert/strict';
import test from 'node:test';
import {greeting} from './greeting.mjs';
test('greets with hello',()=>assert.equal(greeting(),'hello'));
`);
  const patch='diff --git a/greeting.mjs b/greeting.mjs\n--- a/greeting.mjs\n+++ b/greeting.mjs\n@@ -1 +1 @@\n'+
    '-export const greeting = () => "goodbye";\n'+`+export const greeting = () => "${red?'wrong':'hello'}";\n`;
  const options={cwd:dir,env:{HOME:home,PATH:'/usr/bin:/bin',LANG:'C.UTF-8',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null'},
    encoding:'utf8',timeout:10_000,maxBuffer:64*1024};
  const apply=spawnSync('git',['apply','-'],{...options,input:patch});
  assert.equal(apply.status,0,apply.error?.message??apply.stderr);
  const test=spawnSync(process.execPath,['--test','--test-reporter=tap','greeting.test.mjs'],options);
  assert.ifError(test.error);
  assert.ok(Number.isSafeInteger(test.status),'fixture runner did not exit');
  return {patch,sha256:createHash('sha256').update(patch).digest('hex'),exitCode:test.status,stdout:test.stdout};
}

export function checkJourney(trace,view,result) {
  const times=['submittedAt','claimedAt','finishedAt','wakeAt'].map(key=>Date.parse(trace[key]));
  assert.ok(times.every(Number.isFinite)&&times.every((at,i)=>i===0||at>=times[i-1]),'missing or out-of-order fixture milestones');
  assert.ok(Number.isFinite(trace.submitToClaimMs)&&trace.submitToClaimMs>=0&&trace.submitToClaimMs<CLAIM_LATENCY_LIMIT_MS,'fixture pickup took 180 s or more');
  assert.equal(trace.testExit,0,'fixture tests did not pass');
  assert.match(trace.patchSha256,/^[a-f0-9]{64}$/,'tested patch digest missing');
  assert.equal(trace.wakeCount,1,'expected exactly one mock wake');
  assert.equal(view.request_id,trace.requestId);
  assert.equal(view.status,'finished');
  assert.ok(trace.receipt);
  assert.equal(view.report?.receipt_id,trace.receipt);
  assert.equal(view.report?.result,result,'requester did not get the exact tested patch result');
}

export async function runVariants(variants) {
  const rows=[];
  for(const [name,run] of variants) {
    const evidence={};
    try {await run(fields=>Object.assign(evidence,fields));rows.push({name,state:'PASS',...evidence});}
    catch(error) {rows.push({name,state:'FAIL',...evidence,error:error?.message??String(error)});}
  }
  return {ok:rows.length>0&&rows.every(row=>row.state==='PASS'),rows};
}

export function formatAcceptance({rows}) {
  const columns=['Journey','Status','Submit','Claim','Finish','Wake','Evidence'];
  return ['Fixture acceptance: mock wake, not a provider turn. No independent verification or landing.',
    '| '+columns.join(' | ')+' |','| '+columns.map(()=> '---').join(' | ')+' |',
    ...rows.map(r=>'| '+[r.name,r.state,r.submittedAt,r.claimedAt,r.finishedAt,r.wakeAt,
      [r.requestId,r.receipt,Number.isFinite(r.submitToClaimMs)?`claim ${r.submitToClaimMs} ms`:'',
        r.patchSha256?`worker-tested patch sha256 ${r.patchSha256}`:'',r.note,r.error].filter(Boolean).join('; ')]
      .map(text).join(' | ')+' |')].join('\n');
}

function fixtureRequester(socket,secret,{delivery='none',drop=null}={}) {
  const call=async(route,options)=>{
    // The selected destination is a fixture harness seam only. The real
    // requester handler, owner routes and server wake policy still apply.
    const answer=await adminRequest(socket,route,options);
    if(route==='/submit'&&drop===options.payload.assignment.request_id)
      throw Object.assign(new Error('fixture dropped the submit reply after acceptance'),{kind:'transport'});
    return answer;
  };
  const requesterWork=createRequesterWorkRoute({call,credential:id=>ownerToken(secret,'ordinary-stdio-work:'+id),
    homeCredential:id=>ownerToken(secret,id),returnRoute:()=>delivery});
  return async (name,args)=>{
    const message={jsonrpc:'2.0',id:randomUUID(),method:'tools/call',params:{name,arguments:args}};
    const frame=await handleFrame(message,{requesterWork});
    assert.ok(frame.result,frame.error?.message);
    return frame.result;
  };
}

async function ok(request,name,args) {
  const reply=await request(name,args);
  assert.notEqual(reply.isError,true,`${name}: ${JSON.stringify(reply.structuredContent)}`);
  return reply.structuredContent;
}

export async function runAcceptance() {
  let h,passed=false;
  try {
    h=await harness('short-acceptance',{legacyHome:true,isolatedServiceHome:true,cleanEnvironment:true});
    await h.start();
    await h.wakeOn({caps:{chain:2,binding24h:4,owner24h:4}});
    const socket=adminSocketPath(defaultPath(h.home,'.local/share/dot-bridge'));
    // The disposable bridge harness delivers to its one fixed public fake T3 recipient (never a name, thread, secret, port or path
    // taken from the caller's home).
    const createRequester=options=>fixtureRequester(socket,randomBytes(32).toString('hex'),options);
    const wakeCount=async id=>(await h.sends()).filter(s=>s.includes('Result ready for request '+id+'.')).length;
    const wakeDelivered=id=>h.inspect(s=>s.get(id).delivery.some(row=>row.kind==='t3'&&row.state==='delivered'));
    const events=(id,type)=>h.inspect(s=>s.db.prepare('SELECT count(*) n FROM lifecycle_events WHERE request_id=? AND type=?').get(id,type).n);
    let primaryId=null;
    const outcome=await runVariants([
      ['Tested patch and mock wake',async mark=>{
        // A continuing work offer carries the owner's private prose only to a quiet route (none, or a recorded session whose wake is
        // switched on); a T3 recipient is a wake route, so the server refuses dalan_work_offer to it. This journey therefore submits
        // through the bridge's own admission route, as the other T3 fake-recipient fixtures do. The offer, recovery, retry and
        // withdrawal routes of the work tools stay covered by the two journeys below, which use no wake destination.
        const ids=requestIds(), owner=randomBytes(32).toString('hex'), start=performance.now();
        const fixture={id:ids.request_id,owner,assignment:offerArgs(ids).assignment};
        primaryId=ids.request_id;
        const trace={requestId:ids.request_id};
        const step=fields=>{Object.assign(trace,fields);mark(fields);};
        mark({requestId:ids.request_id});
        const placed=await h.submit(fixture);
        assert.equal(placed.request_id,ids.request_id);
        step({submittedAt:now()});
        const claim=await h.tool('claim',{request_id:ids.request_id,claimant:'fixture-worker'});
        assert.ok(claim.claim_id,JSON.stringify(claim));
        step({claimedAt:now(),submitToClaimMs:Math.round(performance.now()-start)});
        const check=await runToyWorker(h.home);
        step({testExit:check.exitCode,patchSha256:check.sha256});
        assert.equal(check.exitCode,0,'toy patch failed its actual test');
        assert.match(check.stdout,/# pass 1/,'fixture did not observe a passing test');
        const summary='Toy patch passed its unit test (synthetic worker, no landing).';
        const result=`${summary}\nSHA-256: ${check.sha256}\n${check.patch}\nTest output:\n${check.stdout}`;
        const finish=await h.tool('finish',{request_id:ids.request_id,claim_id:claim.claim_id,outcome:'completed',summary,result});
        assert.ok(finish.receipt_id,JSON.stringify(finish));
        step({receipt:finish.receipt_id,finishedAt:now()});
        await h.waitFor(async()=>await wakeCount(ids.request_id)>0&&wakeDelivered(ids.request_id),'recorded synthetic wake and settled delivery',15_000);
        step({wakeAt:now(),wakeCount:await wakeCount(ids.request_id)});
        const view=await h.ownerGet(fixture);
        checkJourney(trace,view,result);
      }],
      ['Dropped submit reply',async mark=>{
        const ids=requestIds(), secret=randomBytes(32).toString('hex');
        const lossy=fixtureRequester(socket,secret,{drop:ids.request_id});
        const dropped=await lossy('dalan_work_offer',offerArgs(ids,'Return one inert receipt.'));
        assert.equal(dropped.isError,true);
        assert.equal(dropped.structuredContent.request_certainty,'unconfirmed');
        mark({requestId:ids.request_id,submittedAt:now()});
        const fresh=fixtureRequester(socket,secret);
        const recovery=dropped.structuredContent.recovery;
        assert.equal(recovery.tool,'dalan_work_recover');
        assert.equal(recovery.arguments.request_id,ids.request_id);
        assert.equal(recovery.arguments.subagent_id,ids.subagent_id);
        assert.match(recovery.arguments.offer_fingerprint,/^[a-f0-9]{64}$/);
        const recovered=await ok(fresh,recovery.tool,recovery.arguments);
        assert.equal(recovered.request_id,ids.request_id);
        assert.equal(recovered.subagent_id,ids.subagent_id);
        const retry=await ok(fresh,'dalan_work_offer',offerArgs(ids,'Return one inert receipt.'));
        assert.equal(retry.duplicate,true);
        assert.equal(events(ids.request_id,'queued'),1);
        const claim=await h.tool('claim',{request_id:ids.request_id,claimant:'fixture-worker'});
        assert.ok(claim.claim_id);
        mark({claimedAt:now()});
        const finish=await h.tool('finish',{request_id:ids.request_id,claim_id:claim.claim_id,outcome:'completed',
          summary:'Recovered fixture',result:'Exact result after transport loss.'});
        assert.ok(finish.receipt_id);
        const final=await ok(fresh,'dalan_work_recover',ids);
        assert.equal(final.report.receipt_id,finish.receipt_id);
        assert.equal(final.report.result,'Exact result after transport loss.');
        mark({receipt:finish.receipt_id,finishedAt:now(),note:'one admission'});
      }],
      ['Cancel queued work',async mark=>{
        const ids=requestIds(), request=createRequester();
        await ok(request,'dalan_work_offer',offerArgs(ids,'Hold this inert job until it is cancelled.'));
        mark({requestId:ids.request_id,submittedAt:now()});
        const withdrawn=await ok(request,'dalan_work_withdraw',{...ids,command_key:ids.request_id});
        assert.equal(withdrawn.disposition,'withdrawn_while_queued');
        const view=await ok(request,'dalan_work_recover',ids);
        assert.equal(view.status,'cancelled');
        assert.equal(view.report??null,null);
        const refused=await h.tool('claim',{request_id:ids.request_id,claimant:'fixture-worker'});
        assert.equal(refused.claim_id,undefined);
        assert.equal(events(ids.request_id,'claimed'),0);
        assert.equal(await wakeCount(ids.request_id),0);
        mark({finishedAt:now(),note:'cancelled before claim; no result or mock wake'});
      }]
    ]);
    if(outcome.ok) {
      const sends=await h.sends();
      if(sends.length!==1||!sends[0].includes('Result ready for request '+primaryId+'.')) {
        outcome.ok=false;
        outcome.rows.push({name:'Mock wake isolation',state:'FAIL',error:'expected only one recorded mock wake, for the finished patch'});
      }
    }
    passed=outcome.ok;
    return outcome;
  } catch(error) {
    return {ok:false,rows:[{name:'Disposable bridge startup',state:'FAIL',error:error?.message??String(error)}]};
  } finally {
    if(h){if(passed)h.beginPassedTeardown();await h.close();}
  }
}

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if(process.argv.length!==2) throw new Error('this harness accepts no live mode or connection arguments');
    const outcome=await runAcceptance();
    console.log(formatAcceptance(outcome));
    process.exitCode=outcome.ok?0:1;
  } catch(error) {
    console.log(formatAcceptance({rows:[{name:'Acceptance harness',state:'FAIL',error:error?.message??String(error)}]}));
    process.exitCode=1;
  }
}
