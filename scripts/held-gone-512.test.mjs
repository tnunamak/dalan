import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {createT3Destination} from '../src/destinations/t3.mjs';
import {createResumeDestination} from '../src/destinations/resume.mjs';
import {inboxItem,formatInbox} from '../src/inbox.mjs';

// A held wake whose parent can never run again gives up the way a first send
// would, instead of waiting for ever; the result stays unread with the reason.

function seed(store,id,{delivery='t3:thread-100',ready=Date.now()}={}) {
  store.db.prepare('INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,delivery) VALUES(?,?,?,?,?,?,?,?)')
    .run(id,'{}','hash','thread-100','fixture-environment','finished',new Date(ready).toISOString(),delivery);
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state) VALUES(?,?,?,?,'pending')")
    .run('evt_'+id,'t3',id,new Date(ready).toISOString());
  store.holdDelivery('evt_'+id,'thread held: latest run interrupted');
}
const t3Row=id=>({request_id:id,status:'finished',thread_id:'thread-100',environment_id:'fixture-environment',
  target_worker:'dot',delivery_mode:'t3:thread-100',parent_generation:null,revision:0,
  report:{outcome:'completed',summary:'fixture result'}});
function t3Dest(store,inspect,quiet=()=>null) {
  const view=Object.assign(Object.create(store),{get:id=>t3Row(id)});
  return createT3Destination({store:view,inspectThread:async()=>inspect(),quiet,mainThreadIds:()=>[],env:{},log:()=>{}});
}
const note=(store,id)=>store.db.prepare('SELECT kind,state,held_kind,last_error FROM notifications WHERE id=?').get('evt_'+id);

for(const state of ['archived','settled','unavailable','uncertain_lifecycle','unknown']) {
  test(`held t3 wake gives up when the thread is ${state}, keeping the unread wait row`,async t=>{
    const store=new Store(':memory:'); t.after(()=>store.db.close());
    seed(store,'job');
    assert.deepEqual(await t3Dest(store,()=>({state})).releaseHeld(),[]);
    assert.equal(store.heldDeliveries().length,0,'no longer held');
    assert.deepEqual({...note(store,'job')},{kind:'wait',state:'pending',held_kind:null,last_error:`thread ${state}`});
    assert.equal(store.ownerInbox('job').wake_retired?.reason,`thread ${state}`,'the inbox source carries the reason');
    assert.equal(store.claimWaiterDelivery('job',0).id,'evt_job','a waiter can still take the result');
  });
}

test('interrupted and muted held wakes still wait; the interrupted one releases when the parent runs again',async t=>{
  const store=new Store(':memory:'); t.after(()=>store.db.close());
  seed(store,'job'); seed(store,'muted');
  let state='held';
  const dest=t3Dest(store,()=>({state,reason:'latest run interrupted',generation:{threadId:'thread-100',environmentId:'fixture-environment',runId:'run-2',ordinal:2}}));
  assert.deepEqual(await dest.releaseHeld(),[]);
  assert.equal(store.heldDeliveries().length,2,'interrupted: still held');
  state='active';
  assert.deepEqual((await dest.releaseHeld()).sort(),['evt_job','evt_muted'],'active again: released to the ordinary queue');
  // Muted or protected: even an archived thread is not given up on while quiet.
  seed(store,'quiet');
  const quietDest=t3Dest(store,()=>({state:'archived'}),()=>'assignment delivery muted');
  assert.deepEqual(await quietDest.releaseHeld(),[]);
  assert.deepEqual(store.heldDeliveries().map(r=>r.request_id),['quiet'],'muted: still held');
});

test('while another T3 answers, a held wake waits a day, across restarts, and a chat that came back starts a new day',async t=>{
  let now=Date.now(); const HOUR=3600000;
  const store=new Store(':memory:',{now:()=>now}); t.after(()=>store.db.close());
  seed(store,'job');
  // A fresh destination each look stands in for a restart: the start of the absence is durable.
  const look=async state=>{assert.deepEqual(await t3Dest(store,()=>({state,...(state==='held'?{reason:'latest run interrupted'}:{})})).releaseHeld(),[]);return store.heldDeliveries().length;};
  for(let i=0;i<20;i++) {assert.equal(await look('environment_unavailable'),1);now+=15000;}
  assert.match(note(store,'job').last_error,/^T3 of this chat does not answer since /);
  now+=23*HOUR;assert.equal(await look('environment_unavailable'),1,'not yet a day');
  assert.equal(await look('held'),1);assert.equal(note(store,'job').last_error,'thread held: latest run interrupted');
  now+=2*HOUR;assert.equal(await look('environment_unavailable'),1,'a new absence');
  now+=24*HOUR;assert.equal(await look('environment_unavailable'),0,'a whole day away');
  assert.equal(note(store,'job').last_error,'thread environment_unavailable');
  assert.equal(store.ownerInbox('job').wake_retired?.reason,'thread environment_unavailable');
});

test('environment back before the bound releases the held wake',async t=>{
  const store=new Store(':memory:'); t.after(()=>store.db.close());
  seed(store,'job');
  await t3Dest(store,()=>({state:'environment_unavailable'})).releaseHeld();
  const active={state:'active',generation:{threadId:'thread-100',environmentId:'fixture-environment',runId:'run-2',ordinal:2}};
  assert.deepEqual(await t3Dest(store,()=>active).releaseHeld(),['evt_job']);
  assert.equal(note(store,'job').last_error,'');
});

// Resume: the end of the waiting time counts also when the session check fails.
function resumeDest(store,inspectResumeSession) {
  const home='/fixture/home', session='session-100', now=Date.now();
  const row={request_id:'job',status:'finished',delivery_mode:'resume:fixture:'+session,thread_id:null,environment_id:null,
    target_worker:'fixture-worker',created_at:new Date(now-20*60*1000).toISOString(),
    parent_generation:JSON.stringify({harness:'fixture',session_id:session,bridge_home:home,offered_at:now-20*60*1000}),
    report:{outcome:'completed',summary:'fixture result'}};
  const view=Object.assign(Object.create(store),{get:()=>row});
  return createResumeDestination({store:view,ackLedger:{key:(...a)=>JSON.stringify(a),has:()=>false,record:()=>{}},
    resumeBridgeHome:home,resumeCommands:{fixture:['/fixture/never-start','{session_id}','{prompt}','{effect_id}']},
    inspectResumeSession,runResume:async()=>({state:'delivered'}),log:()=>{}});
}

test('a session that cannot be checked is retired at the end of its time, not before, across a restart',async t=>{
  const store=new Store(':memory:'); t.after(()=>store.db.close());
  const boom=async()=>{ throw new Error('program missing'); };
  seed(store,'job',{delivery:'resume:fixture:session-100'});
  assert.deepEqual(await resumeDest(store,boom).releaseHeld(),[]);
  assert.equal(store.heldDeliveries().length,1,'inside the waiting time: still held, the program can come back');
  // Age the wake past its window; a fresh destination is the restart.
  store.db.prepare('UPDATE notifications SET created_at=? WHERE id=?')
    .run(new Date(Date.now()-16*60*1000).toISOString(),'evt_job');
  assert.deepEqual(await resumeDest(store,boom).releaseHeld(),[]);
  assert.equal(store.heldDeliveries().length,0,'past the end: retired');
  assert.deepEqual({...note(store,'job')},{kind:'wait',state:'pending',held_kind:null,
    last_error:'resume session verification unavailable'},'retired with the reason the last check gave, wait row kept');
});

test('an unknown session past its time is retired with that reason',async t=>{
  const store=new Store(':memory:'); t.after(()=>store.db.close());
  seed(store,'job',{delivery:'resume:fixture:session-100',ready:Date.now()-16*60*1000});
  const unknown=async()=>({state:'unknown',harness:'fixture',sessionId:'session-100',bridgeHome:'/fixture/home'});
  assert.deepEqual(await resumeDest(store,unknown).releaseHeld(),[]);
  assert.equal(store.heldDeliveries().length,0);
  assert.equal(note(store,'job').last_error,'resume session unknown');
});

test('the inbox promises a later send only while it is possible; after giving up it shows the reason',()=>{
  const base={target_worker:'dot',brief:'fixture',consumed:false,delivered_t3:false,outcome:'completed',
    finished_at:'2026-12-27T00:00:00.000Z'};
  const held=inboxItem({request_id:'job',status:'finished',inbox:{...base,
    held_wake:{kind:'t3',reason:'parent_stopped',detail:'thread held: latest run interrupted',since:base.finished_at}}});
  assert.match(formatInbox({total:1,counts:{finished_unread:1},items:[held]}),/it sends when the parent runs again/);
  const gone=inboxItem({request_id:'job',status:'finished',inbox:{...base,held_wake:null,
    wake_retired:{kind:'t3',reason:'thread archived',since:base.finished_at}}});
  const line=formatInbox({total:1,counts:{finished_unread:1},items:[gone]});
  assert.doesNotMatch(line,/it sends when the parent runs again/);
  assert.match(line,/thread archived/);
  assert.equal(gone.group,'finished_unread','the result stays unread');
});
