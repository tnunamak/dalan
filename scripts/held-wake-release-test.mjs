import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {createResumeDestination} from '../src/destinations/resume.mjs';
import {createT3Destination} from '../src/destinations/t3.mjs';
import {createHeldWakeRelease} from '../src/held-wake-release.mjs';

test('timer checks each destination and is single flight across slow checks',async()=>{
  let finish,drains=0,allowed=true;
  const called=[],logs=[];
  const tick=createHeldWakeRelease({
    store:{heldDeliveries:()=>[1]},canCheck:()=>allowed,trackRestartEffect:fn=>fn(),runDrain:()=>drains++,log:x=>logs.push(x),
    destinations:{for:async route=>({releaseHeld:async()=>{
      called.push(route);
      if(route==='t3') {await new Promise(r=>{finish=r;});throw Error('fixture failure');}
      return ['result'];
    }})}
  });
  const first=tick();await Promise.resolve();await Promise.resolve();
  assert.deepEqual(called,['t3']);
  await tick();assert.deepEqual(called,['t3']);
  finish();await first;
  assert.deepEqual(called,['t3','resume']);assert.equal(drains,1);assert.equal(logs.length,1);
  allowed=false;await tick();assert.deepEqual(called,['t3','resume']);
});

test('timer releases real held resume row only when its terminal session becomes ready',async()=>{
  const store=new Store(':memory:');
  const now=Date.now(), home='/fixture/home', session='session-100', route='resume:fixture:'+session;
  const rows=new Map(), events=[], logs=[];let state='running', on=false, drained=0, checks=0;
  function seed(id,delivery,status='finished',extra={}) {
    store.db.prepare('INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,delivery) VALUES(?,?,?,?,?,?,?,?)')
      .run(id,'{}','hash',delivery===route?'':'thread-100','fixture-environment',status,new Date(now).toISOString(),delivery);
    store.db.prepare("INSERT INTO notifications(id,kind,request_id,created_at,state) VALUES(?,?,?,?,'pending')").run('evt_'+id,'t3',id,new Date(extra.ready??now).toISOString());
    store.holdDelivery('evt_'+id,'fixture held');
    rows.set(id,{request_id:id,status,delivery_mode:delivery,thread_id:delivery===route?null:'thread-100',
      environment_id:delivery===route?null:'fixture-environment',parent_generation:JSON.stringify({harness:'fixture',session_id:session,bridge_home:home,offered_at:now}),
      report:{outcome:'completed',summary:'fixture'},...extra});
  }
  seed('resume',route);seed('t3','t3:thread-100');
  // Real Store notification state; the destination fixture supplies redacted row
  // projections exactly as the adapter tests do, with no installed harness.
  const view=Object.assign(Object.create(store),{get:id=>rows.get(id)});
  const deps={store:view,ackLedger:{key:(...a)=>JSON.stringify(a),has:()=>false,record:()=>{}},
    resumeBridgeHome:home,resumeCommands:{fixture:['/fixture/never-start','{session_id}','{prompt}','{effect_id}']},
    wakeGate:{check:()=>({ok:on,reason:'off'})},
    inspectResumeSession:async()=>{checks++;return {state,harness:'fixture',sessionId:session,bridgeHome:home,sessionClass:'terminal',createdAt:now-1}},
    runResume:async args=>{events.push(args);return {state:'delivered'};},log:x=>logs.push(x)};
  const resume=createResumeDestination(deps);
  const t3=createT3Destination({store:view,inspectThread:async()=>({state:'held',reason:'latest run interrupted'}),quiet:()=>null,mainThreadIds:()=>[],log:x=>logs.push(x)});
  const tick=createHeldWakeRelease({store:view,destinations:{for:async r=>r==='resume'?resume:t3},canCheck:()=>true,trackRestartEffect:fn=>fn(),runDrain:()=>drained++,log:x=>logs.push(x)});
  const held=()=>store.heldDeliveries().map(r=>r.request_id).sort();
  try {
    await tick();assert.deepEqual(held(),['resume','t3']);assert.equal(checks,0);
    on=true;await tick();assert.deepEqual(held(),['resume','t3']);assert.equal(checks,1);
    state='active';await tick();assert.deepEqual(held(),['t3']);assert.equal(drained,1);
    await tick();assert.equal(drained,1);
    assert.deepEqual(events,[],'the timer releases rows, only the existing drain may send');
    seed('read',route,'finished',{consumption:[{consumer:'fixture'}]});
    await tick();assert.deepEqual(held(),['t3']);assert.equal(drained,1);
    seed('gone',route);state='deleted';await tick();assert.deepEqual(held(),['t3']);
    assert.equal(logs.filter(x=>x.kind==='held_wake_retired'&&x.event_id==='evt_gone').length,1);
    await tick();assert.equal(logs.filter(x=>x.kind==='held_wake_retired'&&x.event_id==='evt_gone').length,1);
    state='active';seed('old',route,'finished',{ready:now-16*60*1000});await tick();assert.deepEqual(held(),['t3']);assert.equal(drained,1);
  } finally {store.db.close();}
});
