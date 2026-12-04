#!/usr/bin/env node
// A worker usage break holds the child turn through the old OUTAGE_MS limit; requester cancel still interrupts it.
// This evaluates the real waitLoop from bin/dot-acp-agent.mjs with a scripted `call`, a real AbortSignal and real timers.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { Store } from '../src/store.mjs';

const source = await readFile(new URL('../bin/dot-acp-agent.mjs', import.meta.url), 'utf8');
const start = source.indexOf('\nasync function waitLoop('), end = source.indexOf('\nasync function readRowOrThrow(', start);
assert.ok(start >= 0 && end > start, 'waitLoop not found');
const keepAlive = setInterval(() => {}, 1000); // AbortSignal.timeout timers do not hold the process open
setTimeout(() => { console.error('FAIL worker-break-wait-test exceeded 10 s (a wait was not bounded)'); process.exit(1); }, 10000).unref();
const OUTAGE_MS = 150;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// `steps` entries: a status string, {status, after: ms to advance the clock}, or 'hang' (pending until abort).
// `breakActive` is the owner-confirmed refill.worker_break state, or absent on an older bridge.
function scenario(steps, breakActive = false, confirmMs = 20, {queueWaitMs=60_000,row=()=>({}),cancelOnRelay=false,stalled=null,fixtureSource=source.slice(start,end)} = {}) {
  let index = 0, now = 0;
  const ctl = { cancelled: false, pending: { rid: 'fixture' }, abort: new AbortController() };
  const seen = [];
  let confirmedHold = false;
  const run = runInNewContext(fixtureSource + '\nwaitLoop', {
    Date: {now: () => now}, AbortSignal, Math, encodeURIComponent, HEARTBEAT_MS: 10, OUTAGE_MS, QUEUE_WAIT_MS: queueWaitMs,
    sleep, transient: () => false, publishPending: () => {},
    // Signal-aware like the real one: an aborted signal means no reply. The bridge answers after confirmMs.
    heartbeat: async (_s, _c, say, _note, signal) => {
      await say('agent_thought_chunk', 'heartbeat');
      await sleep(confirmMs);
      if (signal.aborted) return null;
      confirmedHold = breakActive === true;
      if(breakActive && typeof breakActive==='object') return breakActive;
      return breakActive === null ? null : { refill: breakActive === 'absent' ? {} : { worker_break: breakActive } };
    },
    call: async (_path, _rid, { signal }) => {
      const step = steps[index++];
      assert.ok(step, 'unexpected extra wait');
      if (step === 'hang') {
        await new Promise((_, reject) => {
          const abort = () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          if (signal.aborted) { abort(); return; }
          signal.addEventListener('abort', abort, { once: true });
          if (stalled) {
            now += OUTAGE_MS + 60;
            stalled({ signal, confirmedHold, now });
          }
        });
      }
      const { status, after = 0 } = typeof step === 'string' ? { status: step } : step;
      now += after;
      return { status };
    },
    refuse: (message, details) => Object.assign(new Error(message), details),
    readRowOrThrow: async () => row(index), resultText: async () => 'synthetic result', trackBuild: () => {},
  });
  const say=async (channel,text)=>{
    seen.push([channel,text]);
    if(cancelOnRelay&&channel==='agent_message_chunk'&&/last update/.test(text)) {ctl.cancelled=true;ctl.abort.abort();}
  };
  return { completion: run({},ctl,say),seen,ctl };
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
async function assertHeldPastDeadline(fixtureSource) {
  let stalled;
  const entered = new Promise(resolve => { stalled = resolve; });
  const s = scenario(['worker_break','timeout','hang'], true, 0, { stalled, fixtureSource });
  const observation = await Promise.race([
    entered,
    s.completion.then(() => { throw new Error('wait completed before the stalled hold'); }),
  ]);
  assert.equal(observation.confirmedHold, true, 'owner-confirmed hold before the hanging wait');
  assert.ok(observation.now > OUTAGE_MS, 'fixture clock is past the old deadline');
  assert.equal(observation.signal, s.ctl.abort.signal);
  assert.equal(observation.signal.aborted, false);
  s.ctl.cancelled = true;
  s.ctl.abort.abort();
  assert.equal((await s.completion).cancelled, true);
}
{
  const original = source.slice(start,end);
  const held = '        breakActive = confirmedBreak;';
  assert.ok(original.includes(held));
  const premature = original.replace(held, `${held}\n        if (breakActive) return { resumable: true };`);
  await assert.rejects(assertHeldPastDeadline(premature), /wait completed before the stalled hold/);
  await assertHeldPastDeadline(original);
}
// The counterexample: notice, wait past the queue bound, then another notice while the job is open.
for (const status of ['queued', 'claimed']) {
  const s = scenario(['worker_break', {status:'worker_break',after:35}, 'finished'], true, 5,
    {queueWaitMs:20,row:()=>({status,target_worker:'dot'})});
  assert.equal((await s.completion).text, 'synthetic result', `${status} work stays held through the break`);
}
// A break notice is an event. Later polls may time out while the owner still reports a break.
for (const active of [true, 'absent', null]) {
  const s = scenario(['worker_break', 'timeout', {status:'timeout',after:35}, 'finished'], active, 5,
    {queueWaitMs:20,row:()=>({status:'queued',target_worker:'dot'})});
  assert.equal((await s.completion).text, 'synthetic result', 'a quiet poll does not clear a known break');
}
{
  const s = scenario(['timeout', {status:'timeout',after:35}, 'finished'], true, 5,
    {queueWaitMs:20,row:()=>({status:'queued',target_worker:'dot'})});
  assert.equal((await s.completion).text, 'synthetic result');
  assert.ok(s.seen.some(([,text])=>text.includes('worker usage break; expected end: unknown')));
}
{
  const s = scenario(['worker_break', 'timeout', {status:'timeout',after:35}], false, 5,
    {queueWaitMs:20,row:()=>({status:'queued',target_worker:'dot'})});
  assert.equal((await s.completion).resumable, true, 'after a confirmed reset the ordinary queue bound applies');
}
// Crossing the bound while the job is still queued returns an honest resumable result.
{
  const s=scenario(['timeout',{status:'timeout',after:35}],false,5,{queueWaitMs:20,row:()=>({status:'queued',progress:[]})});
  const result=await s.completion;
  assert.equal(result.resumable,true);
  assert.match(result.text,/Request fixture stays queued/);
}
// Cancel inside the awaited progress relay on the iteration that would otherwise yield.
{
  const s=scenario(['timeout',{status:'timeout',after:35}],false,5,{queueWaitMs:20,row:n=>({status:'queued',progress:n===2?[{note:'last update'}]:[]}),cancelOnRelay:true});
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
    assert.equal(store.db.prepare('PRAGMA user_version').get().user_version,75);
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
  const staleGlobal={states:[{request_id:'fixture',worker_break:false}],refill:{worker_break:true}};
  const s=scenario(['worker_break','timeout',{status:'timeout',after:35},'finished'],staleGlobal,5,
    {queueWaitMs:20,row:()=>({status:'queued',target_worker:'lark'})});
  const resumed=await s.completion;
  assert.equal(resumed.resumable,true,'an owned release wins over the sibling legacy refill field');
  assert.doesNotMatch(resumed.text,/synthetic result/);
}
{
  const isolated={states:[{request_id:'fixture',worker_break:true}],refill:{worker_break:false}};
  const s=scenario(['timeout',{status:'timeout',after:35},'finished'],isolated,5,
    {queueWaitMs:20,row:()=>({status:'queued',target_worker:'lark'})});
  const settled=await s.completion;
  assert.equal(settled.text,'synthetic result','a sibling legacy release does not end the owned wait');
  assert.ok(s.seen.some(([,text])=>text.includes('usage break')));
}
clearInterval(keepAlive);
console.log('worker-break-wait-test: PASS (held-break, worker isolation and cancel scenarios)');


// Run the production cancellation functions in isolation using saved session state.
{
  const a=source.indexOf('\nasync function cancelYieldedSession('),b=source.indexOf('\n}',source.indexOf('\nasync function cancelPending(',a));
  assert(a>=0&&b>a);
  const replayAt=source.indexOf('\nfunction completedReplay(');
  const sourceSlice=source.slice(replayAt>=0?replayAt:a,b+2);
  for (const stale of [false,true]) {
  const saved={pending:{rid:'live',work_id:'live',notes:[]},completed:[],builds:[]};
  const state={id:'test',pending:{rid:stale?'stale':'live'},generation:0};
  let marker=null,backendCancels=0,logs=[];
  const run=new Function('seams',`
    const {readSession,lockSession,cancellationFile,writeJsonPrivate,readJsonPrivate,
      currentTurn,fs,log,publishPending,readRowOrThrow,resultText,trackBuild,call,sleep}=seams;
    const CANCEL_BUDGET_MS=1000, CANCEL_GRACE_MS=2000, CONTINUE_PROMPT='Continue';
    ${sourceSlice}
    return {cancelYieldedSession, replay: typeof completedReplay==='function' ? completedReplay : null};
  `)({
    readSession:()=>saved,lockSession:async()=>({release(){}}),cancellationFile:()=>'/fixture.cancel',
    writeJsonPrivate:(_file,value)=>{marker=value;},readJsonPrivate:()=>marker,
    currentTurn:(s,ctl)=>s.ctl===ctl,fs:{rmSync(){marker=null;}},log:msg=>logs.push(msg),
    publishPending(s,ctl){saved.pending=s.pending=ctl.pending;saved.completed=s.completed;saved.cancelledRid=s.cancelledRid;},
    readRowOrThrow:async rid=>{assert.equal(rid,'live');return {status:'finished',report:{receipt_id:'finished-row'}};},
    resultText:async ()=>'completed before the stop',trackBuild(){},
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

// Stopping a running turn must survive Continue and a temporary cancel failure.
for (const failFirst of [false, true]) {
  const start=source.indexOf('\nasync function withdrawSavedCancellation(');
  const end=source.indexOf('\n}', source.indexOf('\nasync function cancelPending(',start));
  assert(start>=0 && end>start);
  const saved={pending:{rid:'running'},cancelledRid:null};
  const ctl={pending:saved.pending};
  const session={id:'test',ctl,cancelledRid:null};
  let intent=null, requests=0, retries=0;
  const run=runInNewContext(source.slice(start,end+2)+'\n({cancelPending, withdrawSavedCancellation})',{
    currentTurn:(s,c)=>s.ctl===c, publishPending(s,c){saved.pending=c.pending;saved.cancelledRid=s.cancelledRid;},
    cancellationFile:()=>'/test.cancel', writeJsonPrivate(_file,value){intent=value;},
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
