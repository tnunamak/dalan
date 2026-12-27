import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {migrateDispatchDeadlines} from './dispatch-deadlines.mjs';
import {pickupUsual,sendAdaptivePickupAlerts} from './adaptive-pickup-alert.mjs';
const MIN=60000, time=Date.UTC(2026,11,1);
function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec("CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT);CREATE TABLE assignments(request_id TEXT PRIMARY KEY,target_worker TEXT,status TEXT,cancelled_at TEXT)");
  migrateDispatchDeadlines(db);let now=time,free=2,paused=false;
  const sends=[];
  const transact=fn=>{db.exec('BEGIN');try{const x=fn();db.exec('COMMIT');return x;}catch(e){db.exec('ROLLBACK');throw e;}};
  const makeStore=()=>({db,nowMs:()=>now,stamp:()=>new Date(now).toISOString(),inTransaction:transact,paused:()=>paused,holdingBreak:()=>false,capacityHoldUntil:()=>null,deadlineCapacity:()=>({state:'known',free_lanes:free}),allDeadlineLanesStarted:()=>false,
    deadlineEligibility:()=>()=>new Set(db.prepare("SELECT request_id FROM assignments WHERE status='queued'").all().map(r=>r.request_id)),pickupDeadlineClosure:()=>null});
  const insert=db.prepare("INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,closed_at,closed_reason,paused_ms,ineligible_ms) VALUES(?,'dot','fixture','known',?,1200000,?,?,?,?)");
  const history=(ms,excluded=0)=>{for(let i=0;i<5;i++)insert.run('past'+i,new Date(time-ms-excluded).toISOString(),new Date(time).toISOString(),'claimed',excluded,0);};
  const add=(id,minutes,excluded=0)=>{db.prepare("INSERT INTO assignments VALUES(?,'dot','queued',NULL)").run(id);insert.run(id,new Date(now-minutes*MIN).toISOString(),null,null,excluded*MIN,0);};
  const taken=id=>{db.prepare("UPDATE assignments SET status='claimed' WHERE request_id=?").run(id);db.prepare("UPDATE pickup_deadlines SET closed_reason='claimed',closed_at=? WHERE request_id=? AND closed_at IS NULL").run(new Date(now).toISOString(),id);};
  const run=(limits={},send=async(_title,message,key)=>{sends.push({message,key});return {ok:true};})=>sendAdaptivePickupAlerts(makeStore(),limits,send);
  return {db,history,add,taken,run,sends,advance:m=>now+=m*MIN,setFree:n=>free=n,pause:v=>paused=v};
}
test('slow worker p90 31m selects 31m, not 25m; full wait is subtracted',async t=>{
  const f=fixture(t);f.history(31*MIN,45*MIN);f.add('slow',25);await f.run();assert.equal(f.sends.length,0);f.advance(7);await f.run();
  assert.equal(f.sends.length,1);assert.match(f.sends[0].message,/slow \(32 min\).*31 min/);
});
test('quick p90 floor, default, explicit owner override and cap',async t=>{
  const f=fixture(t);f.history(16*MIN);f.add('fast',19);await f.run();assert.equal(f.sends.length,0);f.advance(2);await f.run();assert.equal(f.sends.length,1);
  assert.equal(pickupUsual([],undefined).ms,20*MIN);
  const long={opened_at:new Date(time-999*MIN).toISOString(),closed_at:new Date(time).toISOString(),paused_ms:0,ineligible_ms:0};
  assert.equal(pickupUsual(Array(5).fill(long),undefined).ms,120*MIN);
  f.taken('fast');f.add('override',25);await f.run({workerPickupAlertMs:{dot:31*MIN}});assert.equal(f.sends.length,1);f.advance(7);await f.run({workerPickupAlertMs:{dot:31*MIN}});assert.equal(f.sends.length,2);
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
test('a damaged record is silent about the jobs that wait now, not for ever',async t=>{
  const f=fixture(t);f.add('waiting',31);f.db.prepare("INSERT INTO bridge_state(key,value) VALUES('pickup_alert_v1:dot','{broken')").run();
  await f.run();assert.equal(f.sends.length,0);f.taken('waiting');f.add('fresh',31);await f.run();
  assert.equal(f.sends.length,1);assert.match(f.sends[0].message,/fresh/);
});
