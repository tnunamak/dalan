#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import http from 'node:http';
import { setInterval as ticks } from 'node:timers/promises';
import { adminSocketPath } from '../src/admin-socket.mjs';
import { Store } from '../src/store.mjs';
import { DotBridgeAdapter } from './conformance/adapter-dot-bridge.mjs';

const adapter=new DotBridgeAdapter({serverEnv:{DALAN_QUESTION_REMINDER_MINUTES:'1',CONFORMANCE_ADVANCE_MONOTONIC:'1'}});
const payload=id=>({schema_version:1,request_id:id,brief:'question HTTP fixture',inputs:[],expected_output:'one answer',execution_scope:'read-only'});
const tool=(worker,name,id,grant,extra={})=>adapter.mcp(worker,name,{request_id:id,claim_id:grant.claim_id,...extra});
async function job(name) {
  const id=adapter.requestId(name),cap=adapter.ownerToken(name);
  const result=await adapter.admin('POST','/submit',{consumer:'owner-digest',assignment:payload(id),delivery:'none',owner_token:cap});assert(result.value,JSON.stringify(result));
  const grant=(await adapter.mcp('W1','claim',{request_id:id,claimant:'W1',acquisition_id:'first',lease_ms:100})).value;assert(grant);
  return {id,cap,grant};
}
// The asking run releases (its stop proof); a new run claims the answered job at the next epoch.
async function resume(id,grant,worker='W2',acquisition='resumed',subject='W1'){
  // The protocol-v0 catalog this adapter serves has no `release` tool, so the stop proof goes through the store.
  const store=new Store(adapter.dbFile,{now:()=>adapter.baseMs+adapter.now});
  try {store.releaseWorkerClaim(id,grant.claim_id,grant.epoch,undefined,{subject});} finally {store.db.close();}
  const next=(await adapter.mcp(worker,'claim',{request_id:id,claimant:worker,acquisition_id:acquisition,lease_ms:100})).value;assert(next,JSON.stringify(await adapter.mcp(worker,'claim',{request_id:id,claimant:worker,acquisition_id:acquisition+'x',lease_ms:100})));assert.equal(next.epoch,grant.epoch+1);
  return next;
}
const noMutation=(id)=>JSON.stringify(['job_questions','reports','lifecycle_events','notifications'].map(table=>adapter.q(`SELECT * FROM ${table} WHERE request_id=? ORDER BY rowid`,id)));
try {
  await adapter.init(); await adapter.reset();
  const {id,cap,grant}=await job('question_http');
  let result=await tool('W1','ask_question',id,grant,{question_id:'Q',text:'Which option?'});assert(result.value);
  assert.equal(adapter.q('SELECT count(*) n FROM job_questions WHERE request_id=?',id)[0].n,1);
  // The asking run's grant ended when its question parked, so its get is status-only: no question record, claim or subject.
  result=await adapter.mcp('W1','get',{request_id:id});assert.equal(result.value.questions,undefined);assert.equal(result.value.report,null);assert(!JSON.stringify(result.value).includes('claim_id'));
  const before=noMutation(id);
  const answerRoute='/answer', wrongAnswer={id,question_id:'Q',text:'wrong capability'};
  const wrongOwner=await adapter.admin('POST',answerRoute,wrongAnswer,'incorrect');
  assert.equal(wrongOwner.errorCode,'owner_access_unavailable');
  const missingWork=await adapter.admin('POST',answerRoute,{...wrongAnswer,id:adapter.requestId('unknown_question_http')},'incorrect');
  assert.deepEqual(wrongOwner,missingWork,'wrong-owner and unknown work share the same public refusal');
  assert.equal(noMutation(id),before);
  result=await adapter.admin('POST','/answer',{id,question_id:'absent',text:'missing'},cap);assert.match(result.error,/NO_QUESTION/);assert.equal(noMutation(id),before);
  result=await adapter.admin('POST','/note',{id,text:'ordinary note'},cap);assert(result.value);
  const parkedBefore=noMutation(id);
  result=await tool('W1','consume_answer',id,grant,{question_id:'Q'});assert.match(result.error,/question_parked/);assert.equal(noMutation(id),parkedBefore);
  result=await tool('W1','finish',id,grant,{outcome:'completed',summary:'premature',result:'no answer'});assert.match(result.error,/question_parked/);assert.equal(adapter.q('SELECT count(*) n FROM reports WHERE request_id=?',id)[0].n,0);
  result=await adapter.admin('POST','/answer',{id,question_id:'Q',text:'Option A'},cap);assert(result.value);
  const answered=noMutation(id);result=await adapter.admin('POST','/answer',{id,question_id:'Q',text:'Option B'},cap);assert.match(result.error,/ALREADY_ANSWERED/);assert.equal(noMutation(id),answered);
  result=await tool('W2','consume_answer',id,grant,{question_id:'Q'});assert.match(result.error,/invalid claim|claim_superseded|question_parked/);assert.equal(noMutation(id),answered);
  const resumed=await resume(id,grant);assert.equal(resumed.parked_answer.answer,'Option A');
  result=await tool('W2','finish',id,resumed,{outcome:'completed',summary:'early',result:'not consumed'});assert.match(result.error,/QUESTION_OPEN/);assert.equal(adapter.q('SELECT count(*) n FROM reports WHERE request_id=?',id)[0].n,0);
  await adapter.control({op:'restart'});
  result=await tool('W2','consume_answer',id,resumed,{question_id:'Q'});assert.equal(result.value.answer,'Option A');
  result=await adapter.mcp('W2','get',{request_id:id});assert(result.value);
  result=await tool('W2','finish',id,resumed,{outcome:'completed',summary:'done',result:'Option A'});assert.equal(typeof result.value?.receipt_id,'string');
  const finishedBefore=noMutation(id);result=await tool('W2','consume_answer',id,resumed,{question_id:'Q'});assert.match(result.error,/TERMINAL/);assert.equal(noMutation(id),finishedBefore);
  console.log('PASS actual HTTP question/answer/consume, owner capability, note separation, finish guard, foreign subject and restart');

  // Two programs wait for one job and the first one leaves: the other hears of a question at once, not at the end of its time.
  {
    const shared=await job('question_second_waiter');
    const wait=()=>{ const call={}; call.reply=new Promise(done=>{ call.request=http.get({socketPath:adminSocketPath(path.dirname(adapter.dbFile)),path:`/wait?id=${shared.id}&timeout=60`,headers:{'x-owner-capability':shared.cap}},res=>{ let body='';res.on('data',b=>{body+=b;});res.on('end',()=>done({status:res.statusCode,...JSON.parse(body)})); }); call.request.on('error',()=>done(null)); }); return call; };
    const waiting=async n=>{ const end=Date.now()+20_000; for await(const _ of ticks(25)) { if((await adapter.admin('GET','/status')).value.owner_waiter_count===n) return; if(Date.now()>end) assert.fail(`never ${n} waits`); } };
    const first=wait(); await waiting(1); const second=wait(); await waiting(2); first.request.destroy(); assert.equal(await first.reply,null); await waiting(1);
    const asked=performance.now(); await tool('W1','ask_question',shared.id,shared.grant,{question_id:'Q',text:'Which one?'});
    const heard=await second.reply; assert.equal(heard.waiting_on_answer?.question_id,'Q',JSON.stringify(heard)); assert.ok(performance.now()-asked<20_000,'long before its 60 seconds are over');
    await adapter.admin('POST','/cancel',{id:shared.id},shared.cap);
  }
  console.log('PASS the program that waited second hears of a question at once when the first one has left');

  // A lease lapse alone keeps the parked answer valid; the old grant is fenced and only the new epoch consumes and finishes.
  const lapse=await job('question_lapse');await tool('W1','ask_question',lapse.id,lapse.grant,{question_id:'Q',text:'lapse question'});
  await adapter.control({op:'advance',to:adapter.now+1000});
  result=await adapter.admin('POST','/answer',{id:lapse.id,question_id:'Q',text:'after lapse'},lapse.cap);assert.equal(result.value.answered,true);
  const next=await resume(lapse.id,lapse.grant,'W2','second','W1');assert.equal(next.epoch,2);
  const regrantBefore=noMutation(lapse.id);
  result=await tool('W1','consume_answer',lapse.id,lapse.grant,{question_id:'Q'});assert.match(result.error,/invalid claim|claim_superseded|STALE_EPOCH/);assert.equal(noMutation(lapse.id),regrantBefore);
  result=await tool('W2','consume_answer',lapse.id,next,{question_id:'Q'});assert.equal(result.value.answer,'after lapse');
  result=await tool('W2','finish',lapse.id,next,{outcome:'completed',summary:'done',result:'after lapse'});assert(result.value);
  console.log('PASS lapsed-lease HTTP answer stays valid; old-epoch consume rejected without mutation; current epoch finishes');

  const cancelled=await job('question_cancel');await tool('W1','ask_question',cancelled.id,cancelled.grant,{question_id:'Q',text:'before cancellation'});
  await adapter.admin('POST','/answer',{id:cancelled.id,question_id:'Q',text:'answer before cancellation'},cancelled.cap);
  await adapter.admin('POST','/cancel',{id:cancelled.id},cancelled.cap);const cancelBefore=noMutation(cancelled.id);
  result=await tool('W1','consume_answer',cancelled.id,cancelled.grant,{question_id:'Q'});assert.match(result.error,/TERMINAL|question_parked/);assert.equal(noMutation(cancelled.id),cancelBefore);
  result=await adapter.admin('POST','/answer',{id:cancelled.id,question_id:'Q',text:'late'},cancelled.cap);assert.match(result.error,/ALREADY_ANSWERED/);assert.equal(noMutation(cancelled.id),cancelBefore);
  console.log('PASS cancelled HTTP job cannot receive or consume an answer');
  for(const outcome of ['blocked','failed']) {
    const open=await job('open_'+outcome);await tool('W1','ask_question',open.id,open.grant,{question_id:'Q',text:'missing input'});
    result=await tool('W1','finish',open.id,open.grant,{outcome,summary:'cannot proceed',result:'missing answer'});assert.match(result.error,/question_parked/,'the asking run cannot finish a parked question');
    await adapter.admin('POST','/answer',{id:open.id,question_id:'Q',text:'late input'},open.cap);
    const successor=await resume(open.id,open.grant);
    result=await tool('W2','finish',open.id,successor,{outcome,summary:outcome==='blocked'?'reason: needs_decision, cannot proceed':'cannot proceed',result:'input not used'});assert.ok(result.value?.receipt_id,JSON.stringify(result.value));
    const audit=(await adapter.admin('GET','/questions?id='+open.id,undefined,open.cap)).value.questions[0];
    assert.equal(audit.answer,'late input');assert.equal(audit.consumed_at,null,'the answer is owner-visible but never consumed');
    const before=noMutation(open.id);result=await tool('W2','consume_answer',open.id,successor,{question_id:'Q'});assert.match(result.error,/TERMINAL/);assert.equal(noMutation(open.id),before);
  }
  console.log('PASS HTTP blocked/failed finish by the successor keeps the unconsumed answer owner-visible and denies consumption');

  const cliId='req_question_cli';const file=path.join(adapter.home,'assignment.json');fs.writeFileSync(file,JSON.stringify(payload(cliId)));
  const cli=args=>{const p=spawnSync(process.execPath,['bin/dot-worker.mjs',...args],{cwd:path.resolve(new URL('..',import.meta.url).pathname),env:{...process.env,HOME:adapter.home},encoding:'utf8',timeout:30000});assert.equal(p.status,0,p.stderr);return JSON.parse(p.stdout);};
  cli(['submit','--file',file,'--deliver','none','--json']);
  const cliGrant=(await adapter.mcp('W1','claim',{request_id:cliId,claimant:'W1',lease_ms:100})).value;
  await tool('W1','ask_question',cliId,cliGrant,{question_id:'CLI',text:'Owner CLI?'});
  assert.equal(cli(['questions',cliId,'--json']).questions[0].question_id,'CLI');
  assert.equal(cli(['answer',cliId,'CLI','CLI answer','--json']).answered,true);
  const cliNext=await resume(cliId,cliGrant);
  assert.equal((await tool('W2','consume_answer',cliId,cliNext,{question_id:'CLI'})).value.answer,'CLI answer');
  console.log('PASS actual owner CLI question listing and capability-bound answer');

  // Last of the shared-bridge cases: the 73 hour jump leaves the bridge overdue, so the next block starts a fresh one.
  const stale=await job('question_stale');await tool('W1','ask_question',stale.id,stale.grant,{question_id:'Q',text:'old question'});
  // A lease lapse alone no longer stales an answer; only the 72 hour park limit does.
  await adapter.control({op:'advance',to:adapter.now+73*3_600_000});
  const staleBefore=noMutation(stale.id);result=await adapter.admin('POST','/answer',{id:stale.id,question_id:'Q',text:'late'},stale.cap);assert.equal(result.value.disposition,'stale');assert.equal(noMutation(stale.id),staleBefore);
  result=await tool('W1','consume_answer',stale.id,stale.grant,{question_id:'Q'});assert.ok(result.error);assert.equal(noMutation(stale.id),staleBefore);
  console.log('PASS expired-park HTTP answer is stale and consume rejected without mutation');

  // A fresh, isolated bridge and a plain MCP stdio client, with no native Tasks or external wake.
  await adapter.reset();
  const stdioId='req_stdio_question';
  const argv=['bin/dalan.mjs','mcp'];
  const peer=spawn(process.execPath,argv,{
    cwd:path.resolve(new URL('..',import.meta.url).pathname),
    env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',HOME:adapter.home,DALAN_TOOLS:'full',DALAN_CONSUMER:'owner-digest',DALAN_LEGACY_PROFILE:'1',LANG:'C.UTF-8'},
    stdio:['pipe','pipe','ignore'],
  });
  const peerClosed=once(peer,'close');
  const channel=createInterface({input:peer.stdout,crlfDelay:Infinity});
  const frames=channel[Symbol.asyncIterator]();
  let rpcId=0;
  const rpc=async(method,params)=>{
    const id=++rpcId;
    peer.stdin.write(JSON.stringify({jsonrpc:'2.0',id,method,params})+'\n');
    let timer;
    try {
      const received=await Promise.race([frames.next(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('fixture stdio reply deadline')),10_000);})]);
      assert.equal(received.done,false,'fixture stdio closed before replying');
      const parsed=JSON.parse(received.value);
      assert.equal(parsed.id,id);
      assert.equal(parsed.error,undefined,JSON.stringify(parsed.error));
      return parsed.result;
    } finally {clearTimeout(timer);}
  };
  const call=(name,args)=>rpc('tools/call',{name,arguments:args});
  const ok=async(name,args)=>{
    const reply=await call(name,args);
    assert.equal(Boolean(reply.isError),false,JSON.stringify(reply.structuredContent));
    return reply.structuredContent;
  };
  try {
    await rpc('initialize',{protocolVersion:'2025-11-25',capabilities:{},clientInfo:{name:'ordinary-fixture',version:'0.0.0'}});
    peer.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const catalog=await rpc('tools/list',{});
    const submitted=await ok('dalan_submit',{assignment:payload(stdioId),execution:'none'});
    assert.equal(submitted.request_id,stdioId);
    const current=(await adapter.mcp('W1','claim',{request_id:stdioId,claimant:'stdio-fixture-worker',lease_ms:60_000})).value;
    assert.ok(current?.claim_id);
    let held=current;
    const workerCall=(name,extra)=>tool('W1',name,stdioId,held,extra);
    assert.ok((await workerCall('ask_question',{question_id:'STDIO',text:'Choose the fictional label.'})).value);
    const waiting=await ok('dalan_wait',{request_id:stdioId,timeout_seconds:1});
    assert.equal(waiting.status,'question');
    assert.equal(waiting.waiting_on_answer.question_id,'STDIO');
    assert.deepEqual(waiting.waiting_on_answers.map(q=>q.question_id),['STDIO']);
    const status=await ok('dalan_result',{request_id:stdioId});
    assert.deepEqual(status.waiting_on_answers.map(q=>q.question_id),['STDIO']);
    const summary=spawnSync(process.execPath,['bin/dalan.mjs','get',stdioId],{
      cwd:path.resolve(new URL('..',import.meta.url).pathname),
      env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',HOME:adapter.home,DALAN_TOOLS:'full',DALAN_CONSUMER:'owner-digest',DALAN_LEGACY_PROFILE:'1',LANG:'C.UTF-8'},
      encoding:'utf8',timeout:30000,
    });
    assert.equal(summary.status,0,summary.stderr);
    assert.match(summary.stdout,/waiting on your answer since .*STDIO/);
    const listed=await ok('dalan_questions',{id:stdioId});
    assert.equal(listed.questions[0].question_id,'STDIO');
    assert.equal(listed.questions[0].text,'Choose the fictional label.');

    // Seed the existing Store subscription fixture only. This bridge's dispatcher
    // is manual; do not tick it. Assert the queued wake, never an outbound delivery.
    const subscriber='fixture-stdio-wake';
    const store=new Store(adapter.dbFile,{now:()=>adapter.baseMs+adapter.now});
    try {
      // v3 W2.3: dalan_answer is a model's route; the owner's opt-in lets it answer this clarification.
      store.setModelClarificationOptIn(true);
      store.subscribe(subscriber,'https://fictional-wake.invalid/disabled','whsec_'+'x'.repeat(44),
        new Date(adapter.baseMs+adapter.now+60_000).toISOString(),'W1');
    } finally {store.db.close();}
    const response={id:stdioId,question_id:'STDIO',text:'Fictional choice A.'};
    assert.equal((await ok('dalan_answer',response)).answered,true);
    assert.equal((await ok('dalan_answer',response)).answered,true,'replaying the exact answer is safe');
    const wakes=adapter.q(`SELECT n.body,n.state,w.epoch FROM question_answer_wakes w
      JOIN notifications n ON n.id=w.notification_id
      WHERE w.request_id=? AND w.question_id=? AND n.subscription_id=?`,stdioId,'STDIO',subscriber);
    assert.equal(wakes.length,1,'one accepted answer queues one wake for the existing claim');
    assert.equal(wakes[0].state,'pending','manual scheduler never delivered the fixture wake');
    assert.equal(wakes[0].epoch,current.epoch);
    assert.deepEqual(Object.keys(JSON.parse(wakes[0].body).data).sort(),['request_id','title']);
    assert.doesNotMatch(wakes[0].body,/Fictional choice A/,'the wake does not publish the answer text');
    held=await resume(stdioId,current,'W1','stdio-resumed','W1');
    assert.equal(held.parked_answer.answer,response.text);
    assert.equal((await workerCall('consume_answer',{question_id:'STDIO'})).value.answer,response.text);
    assert.ok((await workerCall('progress',{note:'Fictional alias selected.'})).value);
    let record=await ok('dalan_result',{request_id:stdioId});
    assert.ok(record.progress.some(x=>x.note==='Fictional alias selected.'));

    assert.ok(catalog.tools.some(t=>t.name==='dalan_note'),
      'the ordinary stdio requester must expose the existing owner note command');
    const noteText='--Fictional owner context for this same job.';
    const beforeNoteCount=adapter.q('SELECT count(*) n FROM owner_notes WHERE request_id=?',stdioId)[0].n;
    for(const text of [' ', '\u0000', 'Ω'.repeat(2049)]) {
      assert.equal((await call('dalan_note',{request_id:stdioId,text})).isError,true);
    }
    assert.equal(adapter.q('SELECT count(*) n FROM owner_notes WHERE request_id=?',stdioId)[0].n,beforeNoteCount);
    const unowned=await job('stdio_without_owner_receipt');
    assert.equal((await call('dalan_note',{request_id:unowned.id,text:noteText})).isError,true);
    assert.equal(adapter.q('SELECT count(*) n FROM owner_notes WHERE request_id=?',unowned.id)[0].n,0);

    const noted=await ok('dalan_note',{request_id:stdioId,text:noteText});
    assert.equal(noted.request_id,stdioId);
    assert.match(noted.id,/^note_owner_/);
    assert.equal(Object.hasOwn(noted,'text'),false,'the write acknowledgement need not repeat the note text');
    const pending=(await adapter.mcp('W1','list_pending',{})).value;
    assert.ok(pending.attention.some(x=>x.request_id===stdioId));
    // A note sent after a reclaim reaches the worker that holds the job now, and no other worker.
    const read=await adapter.mcp('W1','get',{request_id:stdioId});
    assert.ok(read.value?.owner_notes?.some(x=>x.text===noteText),read.error??'the current holder reads the note on its second claim');
    const other=await adapter.mcp('W2','get',{request_id:stdioId});
    assert.ok(!JSON.stringify(other).includes(noteText),'another worker does not read the note');
    assert.ok((await ok('dalan_result',{request_id:stdioId})).owner_notes?.some(x=>x.text===noteText),'the owner sees the note');

    const correctedId='req_stdio_question_corrected';
    const correction=await ok('dalan_correct',{revises:stdioId,assignment:{...payload(correctedId),brief:'Use fictional label B.'},execution:'none'});
    assert.equal(correction.request_id,correctedId);
    record=await ok('dalan_result',{request_id:stdioId});
    assert.equal(record.status,'claimed','ordinary correction does not cancel or replace the active claim');
    assert.equal(record.revised_by?.request_id,correctedId);
    assert.ok(record.owner_notes.some(x=>x.text.includes(correctedId)),'the old worker can read the correction note');
    // The earlier synthetic webhook is not part of this fixture; close it before allowing scheduler dispatch.
    const cleanupStore=new Store(adapter.dbFile);
    try { cleanupStore.unsubscribe(subscriber); } finally { cleanupStore.db.close(); }
    // A separate lease can lapse during the clock advance without affecting the earlier handoff.
    const reminderId='req_stdio_due_reminder';
    assert.equal((await ok('dalan_submit',{assignment:payload(reminderId),execution:'none'})).request_id,reminderId);
    const reminderGrant=(await adapter.mcp('W1','claim',{request_id:reminderId,claimant:'stdio-reminder-worker',lease_ms:60_000})).value;
    assert.ok(reminderGrant?.claim_id);
    assert.ok((await tool('W1','ask_question',reminderId,reminderGrant,{question_id:'DUE',text:'Choose another fictional label.'})).value);
    await adapter.control({op:'advance',to:adapter.now+60_001});
    // The controlled advance also clears the reminder's monotonic throttle.
    await adapter.tick();
    const reminders=adapter.q("SELECT id,kind FROM notifications WHERE request_id=? AND json_extract(body,'$.question_reminder')=1",reminderId);
    assert.equal(reminders.length,1,'the production maintenance sweep enqueues the due reminder');
    assert.equal(reminders[0].kind,'wait','an inbox-only fixture never makes an outbound send');
    assert.deepEqual((await ok('dalan_result',{request_id:reminderId})).waiting_on_answers.map(q=>q.question_id),['DUE']);

    console.log('PASS ordinary stdio question, answer, queued wake, progress, authorized note and correction');
  } finally {
    channel.close();
    peer.stdin.end();
    if(peer.exitCode===null&&peer.signalCode===null) peer.kill('SIGTERM');
    await peerClosed;
  }
} finally {await adapter.close();}
