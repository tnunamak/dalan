import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createT3Destination } from './destinations/t3.mjs';
import { createResumeDestination } from './destinations/resume.mjs';

// The owner's alert ledger in miniature: a durable key is told once, even
// when a restarted process asks again with the same key.
function alertLedger() {
  const told=new Map();
  return { told, alertOwner: async (title,text,key) => {
    if(told.has(key)) return false;
    told.set(key,{title,text}); return true;
  }};
}
const row={request_id:'job-1',status:'claimed',thread_id:'thread-1',environment_id:'env-1',
  target_worker:'dot',delivery_mode:'t3:thread-1',parent_generation:null,revision:1,t3_muted:false,
  report:{outcome:'completed',summary:'done'}};
const item={id:'evt-1',kind:'blocker',request_id:'job-1',body:JSON.stringify({note:'question?'})};

test('t3 preparation refused ten times: short pauses first, then growing ones and one alert, then delivers',async()=>{
  const {told,alertOwner}=alertLedger();
  let refusals=10;
  const make=()=>createT3Destination({
    store:{get:()=>({...row}),paused:()=>false,deliveryAttemptIsCurrent:()=>true},
    quiet:()=>null,mainThreadIds:()=>[],alertOwner,
    inspectThread:async()=>{
      if(refusals>0){ refusals--; throw Object.assign(new Error('no answer'),{code:'t3_metadata_timeout'}); }
      return {state:'active',generation:null};
    },
    w2Wake:{claimThread:()=>({state:'sending',effectKey:'fx-1'}),settleThread:()=>({ok:true})},
    callT3:async()=>{},
  });
  let destination=make();
  const pauses=[];
  for(let attempts=0;attempts<10;attempts++){
    if(attempts===5) destination=make(); // restart in the middle of the wait
    const out=await destination.send(item,{started:{attempts,attempt_id:'a-'+attempts}});
    assert.equal(out.state,'pending');
    assert.equal(out.reason,'preparation_failed:t3_metadata_timeout');
    pauses.push(out.retryInMs);
    assert.equal(told.size,attempts<6?0:1,'a hiccup is no alert');
  }
  assert.deepEqual(pauses,[...Array(6).fill(undefined),60000,120000,240000,480000]);
  assert.equal(told.size,1);
  assert.match([...told.values()][0].text,/stays in the inbox/);
  const delivered=await destination.send(item,{started:{attempts:10,attempt_id:'a-10'}});
  assert.equal(delivered.state,'delivered');
  assert.equal(told.size,1);
});

test('t3 preparation refused for ever stays pending with an hour pause; a bad body ends inbox-only',async()=>{
  const {told,alertOwner}=alertLedger();
  const destination=createT3Destination({
    store:{get:()=>({...row}),paused:()=>false},
    quiet:()=>null,mainThreadIds:()=>[],alertOwner,
    inspectThread:async()=>{ throw Object.assign(new Error('no answer'),{code:'t3_metadata_timeout'}); },
  });
  for(let attempts=12;attempts<17;attempts++){
    const out=await destination.send(item,{started:{attempts,attempt_id:'a-'+attempts}});
    assert.deepEqual([out.state,out.retryInMs],['pending',3600000]);
  }
  assert.equal(told.size,1);
  const bad=await destination.send({...item,body:'not json'},{started:{attempts:0,attempt_id:'a-bad'}});
  assert.deepEqual([bad.state,bad.reason],['suppressed','invalid stored delivery body']);
});

test('resume preparation failure grows the pause and tells the owner once across a restart',async()=>{
  const {told,alertOwner}=alertLedger();
  let refusals=10;
  const ledger={key:()=>{ if(refusals>0){ refusals--; throw Object.assign(new Error('no answer'),{code:'ledger_unavailable'}); } return 'k'; },
    has:()=>false,record:()=>{}};
  const make=()=>createResumeDestination({
    store:{get:()=>({...row,delivery_mode:'resume:claude:123e4567-e89b-12d3-a456-426614174000',status:'finished',
      parent_generation:JSON.stringify({harness:'claude',session_id:'123e4567-e89b-12d3-a456-426614174000',bridge_home:'/tmp',offered_at:1})}),
      paused:()=>false,deliveryAttemptIsCurrent:()=>true,holdDelivery:()=>{},quietDelivery:()=>{}},
    ackLedger:ledger,alertOwner,
    resumeBridgeHome:'/tmp',resumeCommands:{},
  });
  let destination=make();
  const pauses=[];
  for(let attempts=0;attempts<10;attempts++){
    if(attempts===5) destination=make(); // restart
    const out=await destination.send({...item,kind:'t3'},{started:{attempts,attempt_id:'a-'+attempts}});
    assert.equal(out.state,'pending');
    assert.equal(out.reason,'preparation_failed:ledger_unavailable');
    pauses.push(out.retryInMs);
    assert.equal(told.size,attempts<6?0:1,'a hiccup is no alert');
  }
  assert.deepEqual(pauses,[...Array(6).fill(undefined),60000,120000,240000,480000]);
  assert.equal(told.size,1);
  // Preparation works again: the wake moves on to its binding hold, not the
  // preparation loop.
  const next=await destination.send({...item,kind:'t3'},{started:{attempts:10,attempt_id:'a-10'}});
  assert.notEqual(next.reason,'preparation_failed:ledger_unavailable');
});
