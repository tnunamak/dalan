#!/usr/bin/env node
// A worker usage break holds the child turn through the old OUTAGE_MS limit; requester cancel still interrupts it.
// This evaluates the real waitLoop from bin/dot-acp-agent.mjs with a scripted `call`, a real AbortSignal and real timers.
import assert from 'node:assert/strict';
import { REPORT_NOTICE_LINE, workerLines } from '../src/owner-report-return.mjs';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { Store } from '../src/store.mjs';
import { parsePrompt } from '../src/acp-bridge.mjs';
import { safeRequesterAdvice } from '../src/requester-advice.mjs';
import { isRequesterResultChecking } from '../src/requester-result-view.mjs';

const source = await readFile(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
const start = source.indexOf('\nasync function waitLoop('), end = source.indexOf('\nasync function handleQuestions(', start);
assert.ok(start >= 0 && end > start, 'waitLoop not found');
const keepAlive = setInterval(() => {}, 1000); // AbortSignal.timeout timers do not hold the process open
setTimeout(() => { console.error('FAIL worker-break-wait-test exceeded 10 s (a wait was not bounded)'); process.exit(1); }, 10000).unref();
const OUTAGE_MS = 150;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// `steps` entries: a status string, {status, after: ms to advance the clock}, or 'hang' (pending until abort).
// `breakActive` is the owner-confirmed state, a full status reply, or a function returning the reply for each poll.
function scenario(steps, breakActive = false, confirmMs = 20, {row=()=>({}),cancelOnRelay=false} = {}) {
  let index = 0, now = 0;
  const ctl = { cancelled: false, pending: { rid: 'fixture' }, abort: new AbortController() };
  const seen = [];
  const currentStart=source.indexOf('function currentTurn('), currentEnd=source.indexOf('\nfunction publishPending(',currentStart);
  assert.ok(currentStart>=0&&currentEnd>currentStart);
  const session={ctl};
  const run = runInNewContext(source.slice(currentStart,currentEnd)+'\n'+source.slice(start, end) + '\nwaitLoop', {
    Date: {now: () => now}, handleQuestions: async () => {}, path: { join: (...parts) => parts.join('/') }, fs: { existsSync: () => false }, P: { stateDir: '/fixture-state' }, acp: { RequestError: class extends Error {} }, Refusal: class extends Error {}, AbortSignal, Math, encodeURIComponent, HEARTBEAT_MS: 10, OUTAGE_MS,
    sleep, transient: () => false, publishPending: () => {}, REPORT_NOTICE_LINE, workerLines,
    // Signal-aware like the real one: an aborted signal means no reply. The bridge answers after confirmMs.
    heartbeat: async (_s, _c, say, _note, signal) => {
      await say('agent_thought_chunk', `worker ${row(index).status ?? 'unknown'}`);
      await sleep(confirmMs);
      if (signal.aborted) return null;
      if (typeof breakActive === 'function') return breakActive(index);
      if(breakActive && typeof breakActive==='object') return breakActive;
      return breakActive === null ? null : { refill: breakActive === 'absent' ? {} : { worker_break: breakActive } };
    },
    call: async (_path, _rid, { signal }) => {
      const step = steps[index++];
      assert.ok(step, 'unexpected extra wait');
      if (step === 'hang') {
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }));
      }
      const { status, after = 0 } = typeof step === 'string' ? { status: step } : step;
      now += after;
      return { status };
    },
    safeRequesterAdvice, isRequesterResultChecking,
    refuse: (message, details) => Object.assign(new Error(message), details),
    readRowOrThrow: async () => row(index), resultText: async () => 'synthetic result', takeIn: async () => null, trackBuild: () => {},
  });
  const say=async (channel,text)=>{
    seen.push([channel,text]);
    if(cancelOnRelay&&channel==='agent_message_chunk'&&/last update/.test(text)) {ctl.cancelled=true;ctl.abort.abort();}
    return true;
  };
  return { completion: run(session,ctl,say),seen,ctl };
}

// A rejected notification must not advance the durable cursor; retry sends only the unconfirmed suffix.
{
  const from=source.indexOf('async function relayProgress('),to=source.indexOf('\nasync function handleQuestions(',from);
  assert.ok(from>=0&&to>from);
  const receipts=[];
  const relay=runInNewContext(source.slice(from,to)+'\nrelayProgress',{
    currentTurn:(session,ctl)=>session.ctl===ctl,
    publishPending:(_session,ctl)=>receipts.push(ctl.pending.progress_count),
    REPORT_NOTICE_LINE,workerLines,
  });
  const ctl={pending:{progress_count:0}},session={ctl};
  const row={progress:[{note:'one'},{note:'two'}]};
  const seen=[];
  const noteOf=text=>{const [notice,note]=text.trim().split('\n');assert.equal(notice,REPORT_NOTICE_LINE);return note.replace(/^  \| /,'');};
  await relay(session,ctl,async (_channel,text)=>{seen.push(noteOf(text));return noteOf(text)==='one';},row);
  assert.equal(ctl.pending.progress_count,1);
  await relay(session,ctl,async (_channel,text)=>{seen.push(noteOf(text));return true;},row);
  assert.deepEqual(seen,['one','two','two']);
  assert.deepEqual(receipts,[1,2]);
}

// Repeated breaks, quiet polls, and absent recovery evidence never fail the turn.
for (const active of [true, false, 'absent', null]) {
  const s = scenario(['worker_break', {status:'timeout',after:OUTAGE_MS+30}, 'worker_break', 'finished'],active);
  assert.equal((await s.completion).text,'synthetic result');
  assert.ok(s.seen.some(([channel,text])=>channel==='agent_message_chunk' && /usage break.*expected end/.test(text)));
}
// A terminal reply after the old deadline still finishes the original turn.
{
  const s=scenario(['worker_break',{status:'finished',after:OUTAGE_MS+30}],true);
  assert.equal((await s.completion).text,'synthetic result');
}
// A stalled wait stays held past the old break deadline, then requester cancel releases it.
{
  const s=scenario(['worker_break','hang'],true);
  let settled=false;s.completion.then(()=>{settled=true;});
  await sleep(OUTAGE_MS+60);assert.equal(settled,false);
  s.ctl.cancelled=true;s.ctl.abort.abort();
  assert.equal((await s.completion).cancelled,true);
}
// The counterexample: notice, wait past the queue bound, then another notice while the job is open.
for (const status of ['queued', 'claimed']) {
  const s = scenario(['worker_break', {status:'worker_break',after:35}, 'finished'], true, 5,
    {row:()=>({status,target_worker:'dot'})});
  assert.equal((await s.completion).text, 'synthetic result', `${status} work stays held through the break`);
}
// A break notice is an event. Later polls may time out while the owner still reports a break.
for (const active of [true, 'absent', null]) {
  const s = scenario(['worker_break', 'timeout', {status:'timeout',after:35}, 'finished'], active, 5,
    {row:()=>({status:'queued',target_worker:'dot'})});
  assert.equal((await s.completion).text, 'synthetic result', 'a quiet poll does not clear a known break');
}
{
  const s = scenario(['timeout', {status:'timeout',after:35}, 'finished'], true, 5,
    {row:()=>({status:'queued',target_worker:'dot'})});
  assert.equal((await s.completion).text, 'synthetic result');
  assert.ok(s.seen.some(([,text])=>text.includes('worker usage break; expected end: unknown')));
}
{
  const s = scenario(['worker_break', 'timeout', {status:'timeout',after:35}, 'finished'], false, 5,
    {row:()=>({status:'queued',target_worker:'dot'})});
  assert.equal((await s.completion).text, 'synthetic result', 'work stays held after a break ends');
}
// Poll past the old 30-minute cutoff, then see a claim and finish in the original turn.
{
  const oldQueueLimit = 30 * 60_000;
  const s = scenario(['timeout', {status:'timeout',after:oldQueueLimit+1}, 'timeout', 'finished'], false, 5,
    {row:n=>({status:n<3?'queued':'claimed'})});
  assert.equal((await s.completion).text, 'synthetic result');
  assert.deepEqual(s.seen.map(([,text])=>text), ['worker queued', 'worker queued', 'worker claimed']);
}
// Cancel inside the awaited progress relay on a queued poll.
{
  const s=scenario(['timeout',{status:'timeout',after:35}],false,5,{row:n=>({status:'queued',progress:n===2?[{note:'last update'}]:[]}),cancelOnRelay:true});
  const result=await s.completion;
  assert.equal(result.cancelled,true);
  assert.equal(result.text,undefined);
  assert(s.seen.some(([,text])=>/last update/.test(text)));
}
// A held sibling survives another worker's MCP call; only that sibling can recover its wait.
{
  const store=new Store(':memory:');
  try {
    const expectedEnd=new Date(Date.now()+60_000).toISOString();
    store.setBreak('primary owner hold');
    store.setBreak('secondary owner hold',null,expectedEnd,'lark');
    assert.notEqual(store.holdingBreak().id,store.holdingBreak('lark').id);
    store.recordWorkerCall('dot-fixture','list_pending','dot');
    assert.equal(store.holdingBreak(),null);
    assert.equal(store.holdingBreak('lark')?.reason,'secondary owner hold');
    assert.equal(store.admissionAnswer('lark','read-only','normal').until,expectedEnd);
    assert.notEqual(store.admissionAnswer('dot','read-only','normal').worker_state,'break');
    const legacyOpen=store.db.prepare('SELECT id FROM worker_breaks WHERE until IS NULL').get();
    assert.equal(legacyOpen,undefined,'older bridge query cannot mistake the sibling hold for a primary hold');
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,92);
    store.setBreak('primary new hold');
    store.recordWorkerCall('secondary-fixture','list_pending','lark');
    assert.equal(store.holdingBreak('lark'),null);
    assert.equal(store.holdingBreak()?.reason,'primary new hold');
    store.setBreak('secondary new hold',null,undefined,'lark');
    const sibling=store.clearBreak('lark');
    assert.equal(sibling.cleared,true);
    assert.equal(store.holdingBreak('lark'),null);
    assert.equal(store.holdingBreak()?.reason,'primary new hold');
  } finally { store.db.close(); }
}
{
  const status = poll => ({states:[{request_id:'fixture',worker_break:poll===3}],refill:{worker_break:true}});
  const s = scenario(['worker_break','timeout','timeout','finished'], status, 5,
    {row:()=>({status:'queued',target_worker:'lark'})});
  assert.equal((await s.completion).text,'synthetic result');
  assert.equal(s.seen.filter(([,text])=>text.includes('usage break')).length,2,'an owned break can restart after an owned release, even while a sibling remains on break');
}
{
  const isolated={states:[{request_id:'fixture',worker_break:true}],refill:{worker_break:false}};
  const s=scenario(['timeout',{status:'timeout',after:35},'finished'],isolated,5,
    {row:()=>({status:'queued',target_worker:'lark'})});
  const settled=await s.completion;
  assert.equal(settled.text,'synthetic result','a sibling legacy release does not end the owned wait');
  assert.ok(s.seen.some(([,text])=>text.includes('usage break')));
}
clearInterval(keepAlive);
console.log('worker-break-wait-test: PASS (held-break, worker isolation and cancel scenarios)');


// The VM exercises the production helpers, not a parallel cancellation rule.
const withdrawalAt=source.indexOf('\nconst isKeyedWithdrawal = ');
const withdrawalEnd=source.indexOf('\n// Find the assignment',withdrawalAt);
assert(withdrawalAt>=0&&withdrawalEnd>withdrawalAt);
const withdrawalHelpers=source.slice(withdrawalAt,withdrawalEnd);

// Run the production cancellation functions in isolation using saved session state.
{
  const a=source.indexOf('\nasync function cancelYieldedSession('),b=source.indexOf('\n}',source.indexOf('\nasync function cancelPending(',a));
  assert(a>=0&&b>a);
  const replayAt=source.indexOf('\nfunction completedReplay(');
  const acquireAt=source.indexOf('\nasync function acquire(');
  const beforeSubmit=source.indexOf('\n  const briefHash =',acquireAt);
  assert(acquireAt>=0&&beforeSubmit>acquireAt);
  // Continued ordinary work reconstructed from the exact owner row lacks an
  // old root alias. Neither a missing row nor absent alias is a keyed receipt.
  const parsed={brief:'original assignment',requestRoot:'original_saved_request'};
  let lookedUp=[];
  const guard=new Function('readRow','attemptId','explicitReadIntent',`
    ${withdrawalHelpers}
    ${source.slice(acquireAt,beforeSubmit)}
      return parsed;
    }
    return {acquire,isKeyedWithdrawal};
  `)(async rid=>{lookedUp.push(rid);return null;},(id,n)=>n===1?id:id+'_r'+n,()=>null);
  assert.equal(guard.isKeyedWithdrawal(null,undefined),false);
  assert.equal(guard.isKeyedWithdrawal({request_id:'fixture_job',status:'cancelled',cancelled_reason:'expired'},'fixture_job'),false);
  assert.equal(guard.isKeyedWithdrawal({request_id:'fixture_job',status:'cancelled',
    offer:{state:'terminal',status:'cancelled',withdrawal_disposition:'withdrawn_while_queued'}},'fixture_job'),true);
  assert.equal(await guard.acquire({},parsed,{pending:null}),parsed);
  assert.deepEqual(lookedUp,[],'ordinary Continue must not probe an absent legacy root');

  const sourceSlice=source.slice(replayAt>=0?replayAt:a,b+2);
  for (const stale of [false,true]) {
  const saved={pending:{rid:'live',work_id:'live',notes:[]},completed:[],builds:[]};
  const state={id:'test',pending:{rid:stale?'stale':'live'},generation:0};
  let marker=null,backendCancels=0,logs=[];
  const intents=new Map(),locator={
    read:rid=>intents.get(rid)??null,
    async begin(rid,make,guard){if(!guard())return null;const handle={rid,intent:make(intents.get(rid)?.intent),operation:'fixture-operation-'+rid};intents.set(rid,handle);return handle;},
    async remove(handle,guard){if(!guard())return false;return intents.delete(handle.rid);},
  };
  const run=new Function('seams',`
    const {readSession,lockSession,cancellationFile,cancellationLocator,writeJsonPrivate,readJsonPrivate,
      currentTurn,fs,log,publishPending,readRowOrThrow,resultTextWithAdvice,terminalEventId,trackBuild,call,sleep,parsePrompt}=seams;
    const CANCEL_BUDGET_MS=1000, CANCEL_GRACE_MS=2000, CONTINUE_PROMPT='Continue', WORKER='dot';
    const isContinuation = text => text.trim().replace(/\s+/g, ' ') === CONTINUE_PROMPT;
    ${withdrawalHelpers}
    ${sourceSlice}
    return {cancelYieldedSession, replay: typeof completedReplay==='function' ? completedReplay : null};
  `)({
    parsePrompt,readSession:()=>saved,lockSession:async()=>({release(){}}),cancellationFile:()=>'/fixture.cancel',
    // The durable cancellation record: one exact intent per job, replaced or removed only while its guard still holds.
    cancellationLocator:()=>locator,
    writeJsonPrivate:(_file,value)=>{marker=value;},readJsonPrivate:()=>marker,
    currentTurn:(s,ctl)=>s.ctl===ctl,fs:{rmSync(){marker=null;}},log:msg=>logs.push(msg),
    publishPending(s,ctl){saved.pending=s.pending=ctl.pending;saved.completed=s.completed;saved.cancelledRid=s.cancelledRid;},
    readRowOrThrow:async rid=>{assert.equal(rid,'live');return {status:'finished',report:{receipt_id:'finished-row'}};},
    resultTextWithAdvice:async ()=>'completed before the stop',terminalEventId:row=>row.report?.receipt_id??null,trackBuild(){},
    call:async()=>{backendCancels++;throw new Error('do not cancel a terminal job');},sleep:()=>new Promise(()=>{}),
  });
  await run.cancelYieldedSession(state,'live');
  assert.equal(saved.pending,null,'Stop addresses the durable current job, not the stale memory job');
  assert.equal(saved.cancelledRid,null,'a completed job is not marked cancelled');
  assert.equal(saved.completed.at(-1)?.terminal?.text,'completed before the stop');
  assert.equal(backendCancels,0);
  assert.equal(marker,null);
  assert.equal(run.replay(state,'Continue')?.rid,'live','a bare Continue can replay the preserved result without starting work');
  assert.equal(run.replay(state,'different request'),null);
  }
}

// Reopening a terminal keyed withdrawal can read only the original row; it must never acquire a replacement.
{
  const start=source.indexOf('\nasync function acquire(');
  const end=source.indexOf('\nasync function resultText(',start);
  assert.ok(start>=0&&end>start);
  const rid='fixture_terminal_withdrawn',brief='A terminal fixture';
  const row={request_id:rid,status:'cancelled',assignment:{brief},offer:{
    state:'terminal',status:'cancelled',withdrawal_disposition:'withdrawn_while_queued',
  }};
  const reads=[],mutations=[];
  const acquire=runInNewContext(withdrawalHelpers+source.slice(start,end)+'\nacquire',{
    MAX_ATTEMPTS:3,Refusal:class extends Error {constructor(message,type){super(message);this.failure_type=type;}},
    explicitReadIntent:()=>null,assertReadIntent:()=>{},withoutNote:value=>value,sha256:value=>value,
    attemptId:(root,n)=>n===1?root:`${root}_r${n}`,
    readRow:async id=>{reads.push(id);return id===rid?row:null;},
    call:async route=>{mutations.push(route);throw new Error('Unexpected bridge call');},
  });
  for(let restart=0;restart<2;restart++) {
    await assert.rejects(acquire({}, {root:rid,requestRoot:rid,brief}, {abort:new AbortController()}),
      error=>error.failure_type==='owner_cancelled'&&error.message.includes(rid)&&error.message.includes('No replacement work was submitted'));
  }
  assert.deepEqual(reads,[rid,rid]);
  assert.deepEqual(mutations,[]);
  assert.equal(row.status,'cancelled');
}

// Stopping a running turn must survive Continue and a temporary cancel failure.
for (const failFirst of [false, true]) {
  const start=source.indexOf('\nasync function withdrawSavedCancellation(');
  const end=source.indexOf('\n}', source.indexOf('\nasync function cancelPending(',start));
  assert(start>=0 && end>start);
  const saved={pending:{rid:'running'},cancelledRid:null};
  const ctl={pending:saved.pending};
  const session={id:'test',ctl,cancelledRid:null};
  let intent=null, requests=0, retries=0;
  const run=runInNewContext(withdrawalHelpers+source.slice(start,end+2)+'\n({cancelPending, withdrawSavedCancellation})',{
    currentTurn:(s,c)=>s.ctl===c, publishPending(s,c){saved.pending=c.pending;saved.cancelledRid=s.cancelledRid;},
    cancellationFile:()=>'/test.cancel', writeJsonPrivate(_file,value){intent=value;},
    // The durable cancellation record: one exact intent per job; the `intent` variable stands for its stored value.
    cancellationLocator:()=>({
      read:rid=>intent&&intent.rid===rid?{intent,operation:'fixture-operation'}:null,
      async begin(rid,make,guard){if(!guard())return null;intent=make(intent&&intent.rid===rid?intent:undefined);return {rid,intent,operation:'fixture-operation'};},
      async remove(_handle,guard){if(!guard())return false;intent=null;return true;},
    }),
    readJsonPrivate:()=>intent, fs:{rmSync(){intent=null;}},
    readRowOrThrow:async()=>({status:'claimed'}), sleep:()=>new Promise(()=>{}),
    CANCEL_BUDGET_MS:1000, CANCEL_GRACE_MS:2000, log(){}, retryWithdrawal(){retries++;},
    async call(_path,rid) {
      assert.equal(rid,'running');
      if(failFirst && ++requests===1) throw new Error('temporary service failure');
      if(!failFirst) requests++;
      return {status:'cancelled',compute_stopped:true};
    },
  });
  await run.cancelPending(session,ctl);
  if (failFirst) {
    assert.equal(retries,1,'a failed stop schedules another attempt');
    assert.equal(saved.pending?.cancel_requested,true,'Continue sees the durable stop instead of waiting again');
    assert.equal(intent?.rid,'running');
    await run.withdrawSavedCancellation(session,ctl);
  }
  assert.equal(saved.pending,null);
  assert.equal(saved.cancelledRid,'running','Continue reports the stop instead of submitting work');
  assert.equal(intent,null);
  assert.equal(requests,failFirst?2:1);
}
