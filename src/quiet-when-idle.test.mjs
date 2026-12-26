// Nothing is saved while nothing changes. The clock is made up; each test names the rows that may still be written, and how often.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkAlerts } from './alerts.mjs';
import { Store } from './store.mjs';

const SEC=1000, MIN=60*SEC, U=2000;
function open(t,{c={mono:1_000_000,wall:Date.parse('2026-12-05T17:00:00.000Z'),boot:'boot-a'},file}={}) {
  if(!file) { const home=mkdtempSync(join(tmpdir(),'quiet-idle-')); t.after(()=>rmSync(home,{recursive:true,force:true})); file=join(home,'bridge.db'); }
  const store=new Store(file,{elapsedNow:()=>c.mono,wallNow:()=>c.wall,bootId:c.boot,capacity:8});
  return {store,c,file};
}
const pass=(c,ms)=>{ c.mono+=ms; c.wall+=ms; };
const changes=store=>store.db.prepare('SELECT total_changes() n').get().n;
const clockRow=store=>store.db.prepare('SELECT * FROM settlement_clock WHERE id=1').get();
const submit=(store,id)=>store.submit({schema_version:1,request_id:id,brief:`quiet test ${id}`,inputs:[],expected_output:'findings',execution_scope:'read-only'},{mode:'none'},'','owner');
// What the service does on its timers (maintain and drain in server.mjs), for made-up time.
async function run(store,c,ms) {
  for(let at=0;at<ms;at+=5*SEC) {
    pass(c,5*SEC);
    store.settlement.drain(); store.settlePause(); store.sweepW2Effects(); store.sweepPublications(); store.sweepQuestionReminders(60*MIN);
    store.sweepPrClaimMismatches(); store.sweepExpired(); store.sweepSkipped(); store.sweepStaleLeases(20); store.sweepDebtReviews();
    store.expireAllocatorHolds(); store.w1Exchanges.sweep(()=>true); store.retireUnknownSubscriptions(); store.reannounceQueued(store.limits); store.due();
    if(at%MIN===0) { store.releaseAgedUncertain(store.uncertainBatch().map(row=>row.id)); await checkAlerts(store,()=>{},{alert:async()=>false},{recoveryPoint:{state:'verified'}}); }
  }
}

test('an hour in which nothing happens saves a clock, a receipt and a sign of life now and then, and nothing else',async t=>{
  const {store,c}=open(t); t.after(()=>store.db.close());
  await run(store,c,5*MIN);
  const before=changes(store);
  await run(store,c,60*MIN);
  // At most: 6 clock rows and 6 receipts (every 10 minutes), 20 signs of life (every 3 minutes), one look at the workers' results every 3 hours.
  const saved=changes(store)-before;
  assert.ok(saved<=34,`${saved} rows saved in an idle hour`);
  assert.equal(store.settlement.status().service,'qualified','the drain still proves that it runs');
  assert.equal(store.settlement.gate().status,'qualified');
});

test('while a job is open the trusted time is saved with every round, as before',t=>{
  const {store,c}=open(t); t.after(()=>store.db.close());
  store.settlement.drain(); submit(store,'open-job');
  for(let i=0;i<30;i++) {
    const before=clockRow(store).high_water_ms;
    pass(c,5*SEC); assert.equal(store.settlement.drain().status,'verified');
    assert.ok(clockRow(store).high_water_ms>=before+4*SEC,'the saved time moves with the clock');
  }
});

test('a job sent after a quiet time first saves the trusted time, so a reboot with a clock set back is still caught',t=>{
  const first=open(t), {store,c,file}=first;
  store.settlement.drain();
  for(let at=0;at<9*MIN;at+=5*SEC) { pass(c,5*SEC); store.settlement.drain(); }
  const known=store.settlement.readClock().L, stale=clockRow(store).high_water_ms;
  assert.ok(known-stale>MIN,'a quiet time leaves the saved time behind');
  submit(store,'after-quiet');
  assert.ok(clockRow(store).high_water_ms>=known-5*SEC-1,'the job is recorded with the time that is known');
  store.db.close();
  const again=open(t,{file,c:{mono:50_000,wall:c.wall-5*MIN,boot:'boot-b'}});
  t.after(()=>again.store.db.close());
  for(let at=0;at<3*MIN;at+=5*SEC) { pass(again.c,5*SEC); again.store.settlement.drain(); }
  assert.equal(again.store.settlement.readClock().status,'unverified','the clock runs behind what was saved');
});

test('a clock that stops being trusted in a quiet time is saved with the last known time',t=>{
  const {store,c}=open(t); t.after(()=>store.db.close());
  store.settlement.drain();
  for(let at=0;at<9*MIN;at+=5*SEC) { pass(c,5*SEC); store.settlement.drain(); }
  const known=store.settlement.readClock().L;
  c.mono+=5*SEC; c.wall-=60*MIN; store.settlement.drain();
  assert.equal(clockRow(store).state,'unverified');
  assert.ok(clockRow(store).high_water_ms>=known-U,'the stop keeps the time that was known');
});

test('a delivery that is given up is looked at again and again without a save, each one in its turn, and a late proof still counts',t=>{
  const {store,c}=open(t); t.after(()=>store.db.close());
  const at=new Date(c.wall-60*MIN).toISOString(), add=store.db.prepare(`INSERT INTO notifications(id,kind,state,created_at,attempt_started_at,attempt_id,next_at,body)
    VALUES(?,'event','uncertain_terminal',?,?,?,0,'{}')`);
  for(let i=0;i<60;i++) add.run(`evt-${String(i).padStart(2,'0')}`,at,at,`attempt-${i}`);
  const fence=item=>({attemptId:item.attempt_id,attemptStartedAt:item.attempt_started_at,body:item.body,argv:item.argv,threadId:null,environmentId:null,
    targetWorker:null,assignmentStatus:null,deliveryMode:null,reportSnapshot:'null'});
  const look=()=>{ pass(c,MIN); const batch=store.uncertainBatch(); for(const item of batch) assert.equal(store.reconciled(item.id,'uncertain','no proof',fence(item)),true); return batch.map(item=>item.id); };
  for(let i=0;i<3;i++) look();
  const before=changes(store), seen=new Map();
  for(let i=0;i<24;i++) for(const id of look()) seen.set(id,(seen.get(id)??0)+1);
  assert.equal(changes(store),before,'the same answer is not saved again');
  assert.equal(seen.size,60); assert.ok(Math.min(...seen.values())>=7,`every delivery gets its turn: ${Math.min(...seen.values())}`);
  pass(c,MIN); const [item]=store.uncertainBatch();
  assert.equal(store.reconciled(item.id,'delivered','proof found',fence(item)),true);
  assert.equal(store.db.prepare('SELECT state FROM notifications WHERE id=?').get(item.id).state,'delivered');
});
