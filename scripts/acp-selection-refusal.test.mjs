import assert from 'node:assert/strict';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {readJsonPrivate,sessionPath} from '../integrations/t3/acp-kit/src/session-store.mjs';
import {startAdapter} from './acp-client.mjs';

const scenarios=[
  {name:'first decline without a work-order verdict'},
  {name:'first decline with a work-order verdict',verdict:true},
  {name:'uncertain submit before decline',submitTimeout:true,verdict:true},
  {name:'uncertain submit before a conflict with no recoverable row',submitTimeout:true,conflict:true},
  {name:'read-only preview retry before decline',previewTimeout:true,verdict:true},
  {name:'no default on a multi-worker bridge asks before PREVIEW or submit', roster:['muse','dot']},
  {name:'one worker without a recorded default is selected', roster:['muse']},
];

for(const scenario of scenarios) test(scenario.name,{timeout:15_000},async()=>{
  const home=await mkdtemp(join(tmpdir(),'acp-selection-'));
  const socket=join(home,'admin.sock'),state=join(home,'acp');
  let previews=0;
  const submitted=[];
  const submittedWorkers = [];
  const respond=(res,status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  const server=createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://fixture.invalid').pathname;
    const chunks=[];
    for await(const chunk of req) chunks.push(chunk);
    const input=chunks.length?JSON.parse(Buffer.concat(chunks)):null;
    if(pathname==='/status') return respond(res,200,scenario.roster
      ? {default_worker:null, by_worker:Object.fromEntries(scenario.roster.map(w=>[w,{}]))}
      : {default_worker:'dot'});
    if(pathname==='/get') return respond(res,404,{error:'assignment not found'});
    if(pathname==='/submit-preview') {
      if(++previews===1&&scenario.previewTimeout) return res.destroy();
      return respond(res,200,{verdict:'admissible',reasons:[]});
    }
    if(pathname==='/submit') {
      submitted.push(input.assignment.request_id);
      submittedWorkers.push(input.worker);
      if(submitted.length===1&&scenario.submitTimeout) return res.destroy();
      if(scenario.conflict) return respond(res,409,{error:'request_id conflict'});
      return respond(res,400,{
        error:'synthetic private detail',code:'no_eligible_worker',request_certainty:'declined',
        ...(scenario.verdict?{verdict:'reject',reasons:[{code:'no_eligible_worker',message:'synthetic private detail',fix:'synthetic private detail'}]}:{}),
      });
    }
    return respond(res,404,{error:'unknown fixture route'});
  });
  let app;
  try {
    server.listen(socket);
    await once(server,'listening');
    app=startAdapter({HOME:home,DALAN_HOME:home,DOT_ACP_SOCKET:socket,DOT_ACP_STATE_DIR:state,
      DOT_ACP_SECRET_FILE:join(home,'fixture-seed'),DOT_ACP_WORKER:scenario.roster?'':'dot'},home);
    assert.ok(await app.init());
    const {sessionId}=await app.newSession(home);
    const reply=await app.prompt(sessionId,'Summarize an inert fixture about parking spaces.');
    if(scenario.roster?.length > 1) {
      assert.equal(reply.error?.data?.code, 'default_worker_ambiguous');
      assert.equal(reply.error?.data?.verdict, 'clarify');
      assert.deepEqual(reply.error?.data?.reasons?.[0]?.candidates, ['dot','muse']);
      assert.equal(previews, 0);
      assert.deepEqual(submitted, []);
      return;
    }
    if(scenario.roster?.length === 1) assert.deepEqual(submittedWorkers, ['muse']);
    const saved=readJsonPrivate(sessionPath(state,sessionId));
    assert.equal(reply.error?.data?.action,'submit');
    assert.doesNotMatch(JSON.stringify(reply),/synthetic private detail/);
    if(scenario.submitTimeout) {
      assert.equal(reply.error?.data?.code,'owner_result_unconfirmed');
      assert.equal(reply.error?.data?.request_certainty,'unconfirmed');
      assert.equal(new Set(submitted).size,1);
      assert.equal(submitted.length,2);
      assert.equal(saved.pending.rid,submitted[0]);
    } else {
      assert.equal(reply.error?.data?.code,'no_eligible_worker');
      assert.equal(reply.error?.data?.request_certainty,'declined');
      assert.match(reply.error?.data?.requester_advice?.[0]?.fix,/dalan worker allow NAME OWNER\/REPO/);
      assert.equal(saved,null,'a definite decline leaves no session checkpoint before work starts');
      assert.equal(previews,scenario.previewTimeout?2:1);
      const correction=await app.prompt(sessionId,'Summarize a corrected inert fixture about flowers.');
      assert.equal(correction.error?.data?.code,'no_eligible_worker');
      assert.equal(new Set(submitted).size,2);
    }
  } finally {
    if(app&&app.child.exitCode===null) { app.kill('SIGKILL');await app.exited; }
    if(server.listening) await new Promise(resolve=>server.close(resolve));
    await rm(home,{force:true,recursive:true});
  }
});

for (const scenario of ['ten tries','known sender','lost reply','cancel']) test(`ACP first download: ${scenario}`, {timeout:60_000}, async()=>{
  const home=await mkdtemp(join(tmpdir(),'acp-download-'));
  const socket=join(home,'admin.sock'),state=join(home,'acp');
  const previews=[],submits=[],headers=[];
  let entered;
  const firstSubmit=new Promise(resolve=>{entered=resolve;});
  const send=(res,status,body)=>{res.writeHead(status,{'content-type':'application/json'});res.end(JSON.stringify(body));};
  const progress=(res,n)=>send(res,503,{error:'repository still downloading',request_certainty:'declined',stored:false,
    repository_download:{bytes:n*1000,files_have:n,files_total:20}});
  const server=createServer(async(req,res)=>{
    const pathname=new URL(req.url,'http://fixture.invalid').pathname;
    const chunks=[];for await(const chunk of req)chunks.push(chunk);
    const body=chunks.length?JSON.parse(Buffer.concat(chunks)):null;
    if(pathname==='/status')return send(res,200,{default_worker:'dot'});
    if(pathname==='/get')return send(res,404,{error:'assignment not found'});
    if(pathname==='/submit-preview'){
      previews.push(body);
      if(scenario==='ten tries'&&previews.length<=10)return progress(res,previews.length);
      return send(res,200,{verdict:'admissible',reasons:[]});
    }
    if(pathname==='/submit'){
      submits.push(body);headers.push(req.headers['x-dalan-sent-by']);entered();
      if(scenario==='cancel'||scenario==='ten tries'&&submits.length<=10||scenario==='lost reply'&&submits.length===1)return progress(res,submits.length);
      if(scenario==='lost reply'&&submits.length===2)return res.destroy();
      return send(res,400,{error:'fixture declined',code:'no_eligible_worker',request_certainty:'declined'});
    }
    return send(res,404,{error:'unknown fixture route'});
  });
  let app;
  try {
    server.listen(socket);await once(server,'listening');
    app=startAdapter({HOME:home,DALAN_HOME:home,DOT_ACP_SOCKET:socket,DOT_ACP_STATE_DIR:state,
      DOT_ACP_SECRET_FILE:join(home,'fixture-seed'),DOT_ACP_WORKER:'dot',T3CODE_THREAD_ID:scenario==='known sender'?'fixture-thread-123':'',CLAUDE_CODE_SESSION_ID:'',CODEX_THREAD_ID:''},home);
    assert.ok(await app.init());const {sessionId}=await app.newSession(home);
    const pending=app.prompt(sessionId,'Summarize an inert fixture about parking spaces.');
    if(scenario==='cancel'){
      await firstSubmit;app.cancel(sessionId,{dalanControl:{intent:'interrupt_wait'}});
      assert.equal((await pending).result?.stopReason,'cancelled');
      assert.equal(submits.length,1,'no send after cancellation');return;
    }
    const reply=await pending;
    if(scenario==='ten tries'){
      assert.equal(previews.length,11);assert.equal(submits.length,11);
      assert.ok(previews.every(x=>JSON.stringify(x)===JSON.stringify(previews[0])));
      assert.ok(submits.every(x=>JSON.stringify(x)===JSON.stringify(submits[0])));
      assert.equal(previews[0].assignment.request_id,submits[0].assignment.request_id);
      assert.ok(app.updates.filter(u=>u.content.text.includes('first download')).length<=2);
    }
    if(scenario==='lost reply'){
      assert.equal(reply.error?.data?.request_certainty,'unconfirmed');
      assert.equal(new Set(submits.map(x=>x.assignment.request_id)).size,1);
      assert.equal(readJsonPrivate(sessionPath(state,sessionId))?.pending?.rid,submits[0].assignment.request_id);
    }
    assert.deepEqual(JSON.parse(headers[0]),{session:null,thread:scenario==='known sender'?'fixture-thread-123':null});
  } finally {
    if(app&&app.child.exitCode===null){app.kill('SIGKILL');await app.exited;}
    if(server.listening)await new Promise(resolve=>server.close(resolve));
    await rm(home,{force:true,recursive:true});
  }
});
