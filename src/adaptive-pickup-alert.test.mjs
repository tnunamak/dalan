import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateDispatchDeadlines} from './dispatch-deadlines.mjs';
import {pickupAlertNamed,pickupAlertTime,sendAdaptivePickupAlerts} from './adaptive-pickup-alert.mjs';
import {migrateDotLiveness} from './dot-liveness.mjs';
const MIN=60000, time=Date.UTC(2026,11,1);
function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec("CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE assignments(request_id TEXT PRIMARY KEY,target_worker TEXT,status TEXT,cancelled_at TEXT)");
  migrateDispatchDeadlines(db);migrateDotLiveness(db);let now=time,free=2,paused=false,lost=()=>null;
  const sends=[];
  const transact=fn=>{db.exec('BEGIN');try{const x=fn();db.exec('COMMIT');return x;}catch(e){db.exec('ROLLBACK');throw e;}};
  const makeStore=()=>({db,nowMs:()=>now,stamp:()=>new Date(now).toISOString(),inTransaction:transact,paused:()=>paused,holdingBreak:()=>false,capacityHoldUntil:()=>null,deadlineCapacity:()=>({state:'known',free_lanes:free}),allDeadlineLanesStarted:()=>false,
    deadlineEligibility:()=>()=>new Set(db.prepare("SELECT request_id FROM assignments WHERE status='queued'").all().map(r=>r.request_id)),pickupDeadlineClosure:()=>null,lostWakeChannel:worker=>lost(worker)});
  const insert=db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,closed_at,closed_reason,paused_ms,ineligible_ms) VALUES(?,'dot','fixture','known',?,1200000,?,?,?,?)");
  const history=(ms,excluded=0)=>{for(let i=0;i<20;i++)insert.run('past'+i,new Date(time-ms-excluded).toISOString(),new Date(time).toISOString(),'claimed',excluded,0);};
  const add=(id,minutes,excluded=0)=>{db.prepare("INSERT INTO assignments(request_id,target_worker,status,cancelled_at) VALUES(?,'dot','queued',NULL)").run(id);insert.run(id,new Date(now-minutes*MIN).toISOString(),null,null,excluded*MIN,0);};
  const taken=id=>{db.prepare("UPDATE assignments SET status='claimed' WHERE request_id=?").run(id);db.prepare("UPDATE pickup_deadlines SET closed_reason='claimed',closed_at=? WHERE request_id=? AND closed_at IS NULL").run(new Date(now).toISOString(),id);};
  const run=(limits={},send=async(_title,message,key)=>{sends.push({message,key});return {ok:true};})=>sendAdaptivePickupAlerts(makeStore(),limits,send);
  return {db,store:makeStore,history,add,taken,run,sends,advance:m=>now+=m*MIN,setFree:n=>free=n,pause:v=>paused=v,setLost:fn=>lost=fn};
}
test('slow worker 31m selects 31m, not 25m; full wait is subtracted',async t=>{
  const f=fixture(t);f.history(31*MIN,45*MIN);f.add('slow',25);await f.run();assert.equal(f.sends.length,0);f.advance(7);await f.run();
  assert.equal(f.sends.length,1);assert.match(f.sends[0].message,/slow \(32 min\).*31 min/);
});
test('quick worker floor, default, explicit owner override and cap',async t=>{
  const f=fixture(t);f.history(16*MIN);f.add('fast',19);await f.run();assert.equal(f.sends.length,0);f.advance(2);await f.run();assert.equal(f.sends.length,1);
  f.taken('fast');f.add('override',25);await f.run({workerPickupAlertMs:{dot:31*MIN}});assert.equal(f.sends.length,1);f.advance(7);await f.run({workerPickupAlertMs:{dot:31*MIN}});assert.equal(f.sends.length,2);
});
test('the alert time: 95 of 100 pickups of 14 days, at least 20 of them, between the pickup deadline and two hours',t=>{
  const f=fixture(t),limits={dispatchBoundMs:20*MIN},at=(l=limits,now=time)=>pickupAlertTime(f.db,'dot',l,now);
  const row=f.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,closed_at,closed_reason) VALUES('p','dot','w','known',?,1200000,?,'claimed')");
  const past=(minutes,n,day=0)=>{for(let i=0;i<n;i++)row.run(new Date(time-day*1440*MIN-minutes*MIN).toISOString(),new Date(time-day*1440*MIN).toISOString());};
  assert.deepEqual(at(),{after_ms:20*MIN,basis:'dispatch_bound_ms',pickups:0});
  past(40,19);assert.equal(at().basis,'dispatch_bound_ms');past(40,1);assert.deepEqual(at(),{after_ms:40*MIN,basis:'pickups',pickups:20});
  past(300,1);assert.equal(at().after_ms,40*MIN,'one very long wait of 21 does not set the time');
  past(300,40);assert.equal(at().after_ms,120*MIN);assert.equal(at({dispatchBoundMs:180*MIN}).after_ms,180*MIN);
  assert.equal(at(limits,time+15*1440*MIN).pickups,0,'older than 14 days');
  assert.equal(at({...limits,workerPickupAlertMs:{dot:5*MIN}}).after_ms,5*MIN,'the owner decides');
});
test('full or paused worker quiet, ten late jobs grouped, elapsed full time excluded',async t=>{
  const f=fixture(t);for(let i=0;i<10;i++)f.add('late-'+i,60,30);
  f.setFree(0);await f.run();assert.equal(f.sends.length,0);f.setFree(2);f.pause(true);await f.run();assert.equal(f.sends.length,0);f.pause(false);
  await f.run();assert.equal(f.sends.length,1);for(let i=0;i<10;i++)assert.match(f.sends[0].message,new RegExp('late-'+i+' \\(30 min\\)'));await f.run();assert.equal(f.sends.length,1);
});
// Like the send ledger: a key that was accepted, or may have been, answers for itself and goes out once.
function ledger() {
  const rows=new Map(), sent=[];let next='ok';
  return {sent,answer:value=>next=value,send:async(_title,message,key)=>{
    if(rows.has(key))return rows.get(key);
    if(next==='no_channel')return {ok:false,disposition:'no_channel'};
    sent.push({message,key});
    if(next==='crash'){rows.set(key,{ok:true,disposition:'host_accepted'});throw new Error('stopped after the send');}
    const result=next==='ok'?{ok:true,disposition:'host_accepted'}:{ok:false,disposition:next};
    rows.set(key,result);return result;
  }};
}
test('a held-back alert keeps its key and names only jobs that still wait',async t=>{
  const f=fixture(t),keys=[];f.add('taken-meanwhile',31);f.add('waiting',31);
  await f.run({},async(_t,_message,key)=>{keys.push(key);return {ok:false,disposition:'suppressed:attention_cap_owner'};});
  f.taken('taken-meanwhile');await f.run();
  assert.equal(f.sends.length,1);assert.equal(f.sends[0].key,keys[0]);
  assert.match(f.sends[0].message,/waiting \(31 min\)/);assert.doesNotMatch(f.sends[0].message,/taken-meanwhile/);
});
test('no channel: nothing is lost, and the alert goes out once when there is one',async t=>{
  const f=fixture(t),l=ledger();f.add('waiting',31);l.answer('no_channel');await f.run({},l.send);await f.run({},l.send);
  l.answer('ok');await f.run({},l.send);await f.run({},l.send);assert.equal(l.sent.length,1);
});
test('a stop before the send loses no alert; a stop after it repeats none',async t=>{
  const f=fixture(t),l=ledger();f.add('waiting',31);
  await f.run({},async()=>{throw new Error('stopped before the send');});
  await f.run({},l.send);assert.equal(l.sent.length,1);
  f.taken('waiting');f.add('second',31);l.answer('crash');await f.run({},l.send);await f.run({},l.send);await f.run({},l.send);
  assert.equal(l.sent.length,2);assert.notEqual(l.sent[0].key,l.sent[1].key);
});
test('an alert that may have arrived is not repeated; the next stall gets its own',async t=>{
  const f=fixture(t),l=ledger();f.add('waiting',31);l.answer('uncertain');await f.run({},l.send);await f.run({},l.send);
  assert.equal(l.sent.length,1);f.add('late-too',31);await f.run({},l.send);assert.equal(l.sent.length,1);
  f.taken('waiting');f.taken('late-too');f.add('fresh',31);l.answer('ok');await f.run({},l.send);
  assert.equal(l.sent.length,2);assert.match(l.sent[1].message,/fresh/);
});
test('a named job that was taken and came back starts a new wait',async t=>{
  const f=fixture(t);f.add('returns',31);await f.run();f.advance(1);f.taken('returns');
  f.db.prepare("UPDATE assignments SET status='queued' WHERE request_id='returns'").run();
  f.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES('returns','dot','again','known',?,1200000)").run(new Date(time+MIN).toISOString());
  await f.run();assert.equal(f.sends.length,1);f.advance(21);await f.run();assert.equal(f.sends.length,2);
});
test('an alert that certainly did not go out goes out later under a new key, not every minute',async t=>{
  for(const disposition of ['reserved','not_sending','held:inbox_only:quiet_hours','held','refused:retry_attempts_exhausted','refused:retry_route_limit']){
    const f=fixture(t),keys=[];let answer={ok:false,disposition};f.add('waiting',31);
    const send=async(_t,_message,key)=>{keys.push(key);return answer;};
    await f.run({},send);f.advance(9);await f.run({},send);assert.equal(keys.length,1,disposition);
    answer={ok:true,disposition:'host_accepted'};f.advance(1);await f.run({},send);f.advance(30);await f.run({},send);
    assert.equal(keys.length,2,disposition);assert.notEqual(keys[0],keys[1],disposition);
  }
});
test('a busy worker does not push the pickups of a quiet one out of the history',t=>{
  const f=fixture(t);f.history(40*MIN);
  const row=f.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,closed_at,closed_reason) VALUES('b','busy','w','known',?,1200000,?,'claimed')");
  f.db.exec('BEGIN');for(let i=0;i<10_001;i++)row.run(new Date(time-MIN).toISOString(),new Date(time).toISOString());f.db.exec('COMMIT');
  assert.deepEqual(pickupAlertTime(f.db,'dot',{dispatchBoundMs:20*MIN},time),{after_ms:40*MIN,basis:'pickups',pickups:20});
  assert.equal(pickupAlertTime(f.db,'busy',{dispatchBoundMs:20*MIN},time).pickups,1000,'the read of a busy worker is bounded');
});
test('a damaged record is silent about the jobs that are late now, not for ever',async t=>{
  const f=fixture(t);f.add('waiting',31);f.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(['pickup_alert_v1','dot'].join(':'),'{broken');
  await f.run();assert.equal(f.sends.length,0);f.taken('waiting');f.add('fresh',31);await f.run();
  assert.equal(f.sends.length,1);assert.match(f.sends[0].message,/fresh/);
});
test('a damaged record does not silence a job that becomes late afterwards',async t=>{
  const sound={episode:'e',settled:true,at:new Date(time).toISOString(),jobs:['early']};
  for(const odd of ['{broken','null','[]',{...sound,jobs:[1]},{...sound,jobs:'early'},{...sound,at:'odd'},{...sound,at:undefined},{...sound,not_before:'odd'}]){
    const name=JSON.stringify(odd),f=fixture(t);f.add('early',1);
    f.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(['pickup_alert_v1','dot'].join(':'),typeof odd==='string'?odd:name);
    await f.run();assert.equal(f.sends.length,0,name);f.advance(20);await f.run();
    assert.equal(f.sends.length,1,name);assert.match(f.sends[0].message,/early/);
  }
});
test('a job that a damaged record stands for starts a new wait when it was taken and came back',async t=>{
  const f=fixture(t);f.add('returns',31);f.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(['pickup_alert_v1','dot'].join(':'),'{broken');
  await f.run();assert.equal(f.sends.length,0);f.advance(1);f.taken('returns');
  f.db.prepare("UPDATE assignments SET status='queued' WHERE request_id='returns'").run();
  f.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms) VALUES('returns','dot','again','known',?,1200000)").run(new Date(time+MIN).toISOString());
  f.advance(21);await f.run();assert.equal(f.sends.length,1);
});
test('a send that began and whose row another step settled is not repeated',async t=>{
  const f=fixture(t),keys=[];f.add('waiting',31);
  const send=async(_t,_message,key)=>{keys.push(key);return {ok:false,disposition:'conflict'};};
  await f.run({},send);f.advance(30);await f.run({},send);assert.equal(keys.length,1);
});
test('a lost wake-up channel adds one sentence, changes no time, and its own fault costs no alert',async t=>{
  const text=async lost=>{const f=fixture(t);f.setLost(lost);f.add('late',19);await f.run();assert.equal(f.sends.length,0,'not earlier');f.advance(2);await f.run();
    assert.equal(f.sends.length,1);return f.sends[0].message;};
  const plain=await text(()=>null);
  assert.doesNotMatch(plain,/wake-up channel/);
  assert.match(await text(()=>({principal:'inert'})),/20 min\. Dalan could wake this worker before and cannot now: .*refresh its connection to Dalan there\.$/);
  assert.equal(await text(()=>{throw new Error('inert');}),plain);
});
test('a stored record with a time far ahead, no name or a time in another form does not silence a later job',async t=>{
  const good={episode:'e',settled:false,at:new Date(time).toISOString(),jobs:['named']};
  for(const wrong of [{at:'2999-01-01T00:00:00.000Z',settled:true},{episode:''},{not_before:'2999-01-01T00:00:00.000Z'},{not_before:'Dec 31 2026'}]) {
    const f=fixture(t);f.add('named',5);
    f.db.prepare("INSERT INTO bridge_state VALUES('pickup_alert_v1:'||?,?)").run('dot',JSON.stringify({...good,...wrong}));
    await f.run();f.add('later',31);await f.run();
    assert.equal(f.sends.length,1,JSON.stringify(wrong));assert.match(f.sends[0].message,/later/);
  }
});
test('one wait gets one alert, whichever of the two alerts comes first',async t=>{
  const f=fixture(t);f.add('waiting',31);
  assert.equal(pickupAlertNamed(f.store(),'dot','waiting'),false);
  await f.run();assert.equal(f.sends.length,1);
  assert.equal(pickupAlertNamed(f.store(),'dot','waiting'),true);assert.equal(pickupAlertNamed(f.store(),'dot','another'),false);
  f.db.prepare("UPDATE pickup_deadlines SET closed_at=?,closed_reason='claimed' WHERE request_id='waiting'").run(new Date(time+MIN).toISOString());
  assert.equal(pickupAlertNamed(f.store(),'dot','waiting'),false,'it was taken and came back: a new wait');
  const g=fixture(t);g.add('told',31);g.add('not-told',31);
  const row=g.db.prepare('INSERT INTO worker_liveness(request_id,opened_ms,sampled_ms,alert_state,closed_ms) VALUES(?,?,?,?,?)');
  g.add('taken-between',31);
  g.db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,closed_at,closed_reason) VALUES('taken-between','dot','earlier','known',?,1,?,'claimed')").run(new Date(time-90*MIN).toISOString(),new Date(time-32*MIN).toISOString());
  row.run('taken-between',time-80*MIN,time,'accepted',time);
  row.run('told',time-40*MIN,time,'accepted',time);row.run('not-told',time-30*MIN,time,'unconfirmed',null);
  await g.run();assert.equal(g.sends.length,1);assert.match(g.sends[0].message,/not-told/);assert.match(g.sends[0].message,/taken-between/);assert.doesNotMatch(g.sends[0].message,/: told|, told/);
});
