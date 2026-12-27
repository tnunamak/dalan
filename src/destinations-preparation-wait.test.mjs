import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createT3Destination } from './destinations/t3.mjs';
import { createResumeDestination } from './destinations/resume.mjs';
import { DatabaseSync } from 'node:sqlite';
import { waitIsOverSql } from './destinations/preparation-wait.mjs';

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
  let last_error=null;
  for(let attempts=0;attempts<10;attempts++){
    if(attempts===5) destination=make(); // restart in the middle of the wait
    const out=await destination.send({...item,last_error},{started:{attempts:attempts+40,attempt_id:'a-'+attempts}});
    assert.equal(out.state,'pending');
    assert.equal(out.reason,`preparation_failed:t3_metadata_timeout (try ${attempts+1})`); last_error=out.reason;
    pauses.push(out.retryInMs);
    assert.equal(told.size,attempts<7?0:1,'a hiccup is no alert');
  }
  assert.deepEqual(pauses,[...Array(5).fill(undefined),60000,120000,240000,300000,300000]);
  assert.equal(told.size,1);
  assert.match([...told.values()][0].text,/stays in the inbox/);
  const delivered=await destination.send(item,{started:{attempts:10,attempt_id:'a-10'}});
  assert.equal(delivered.state,'delivered');
  assert.equal(told.size,1);
});

test('t3 preparation refused for ever stays pending and is tried every five minutes; a bad body ends inbox-only',async()=>{
  const {told,alertOwner}=alertLedger();
  const destination=createT3Destination({
    store:{get:()=>({...row}),paused:()=>false},
    quiet:()=>null,mainThreadIds:()=>[],alertOwner,
    inspectThread:async()=>{ throw Object.assign(new Error('no answer'),{code:'t3_metadata_timeout'}); },
  });
  for(let attempts=12;attempts<17;attempts++){
    const out=await destination.send({...item,last_error:`preparation_failed:t3_metadata_timeout (try ${attempts})`},{started:{attempts,attempt_id:'a-'+attempts}});
    assert.deepEqual([out.state,out.retryInMs],['pending',300000]);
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
  let last_error=null;
  for(let attempts=0;attempts<10;attempts++){
    if(attempts===5) destination=make(); // restart
    const out=await destination.send({...item,kind:'t3',last_error},{started:{attempts:attempts+40,attempt_id:'a-'+attempts}});
    assert.equal(out.state,'pending');
    assert.equal(out.reason,`preparation_failed:ledger_unavailable (try ${attempts+1})`); last_error=out.reason;
    pauses.push(out.retryInMs);
    assert.equal(told.size,attempts<7?0:1,'a hiccup is no alert');
  }
  assert.deepEqual(pauses,[...Array(5).fill(undefined),60000,120000,240000,300000,300000]);
  assert.equal(told.size,1);
  // Preparation works again: the wake moves on to its binding hold, not the
  // preparation loop.
  const next=await destination.send({...item,kind:'t3'},{started:{attempts:10,attempt_id:'a-10'}});
  assert.doesNotMatch(next.reason,/^preparation_failed/);
});

test('an alert about a message or a follow-up is over when that no longer waits',()=>{
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE notifications(id TEXT PRIMARY KEY,state TEXT,kind TEXT); CREATE TABLE held_followups(request_id TEXT PRIMARY KEY,state TEXT); CREATE TABLE sent(event TEXT)');
  for(const [id,state] of [['evt_a1','delivered'],['evt_b2','pending'],['req:with:colons_x','failed']]) db.prepare("INSERT INTO notifications VALUES(?,?,'blocker')").run(id,state);
  db.exec("INSERT INTO notifications VALUES('evt_muted','pending','wait')");
  for(const [id,state] of [['job-1','released'],['job_2','held']]) db.prepare('INSERT INTO held_followups VALUES(?,?)').run(id,state);
  const over=event=>{ db.exec('DELETE FROM sent'); db.prepare('INSERT INTO sent VALUES(?)').run(event); return db.prepare(`SELECT ${waitIsOverSql('sent.event')} yes FROM sent`).get().yes; };
  assert.equal(over('alert:delivery_preparation_failed:evt_a1:t3_metadata_timeout'),1);
  assert.equal(over('alert:delivery_preparation_failed:evt_b2:t3_metadata_timeout'),0);
  assert.equal(over('alert:delivery_preparation_failed:req:with:colons_x:unavailable'),0);
  assert.equal(over('alert:delivery_preparation_failed:evt_muted:unavailable'),1,'it lies in the inbox of a muted chat');
  assert.equal(over('alert:followup_start_refused:job-1:service_unavailable'),1);
  assert.equal(over('alert:followup_start_refused:job_2:service_unavailable'),0);
  assert.equal(over('alert:something_else:evt_a1:x'),0,'every other alert stays');
});
