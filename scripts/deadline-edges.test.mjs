import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {checkAlerts} from '../src/alerts.mjs';
import {bindOwnerAttention,ownerAttention} from '../src/owner-attention.mjs';

const origin=Date.parse('2026-12-01T00:00:00Z'),MIN=60_000;
const stamp=ms=>new Date(ms).toISOString();
function fixture(t) {
  let now=origin;
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  return {store,advance:ms=>{now+=ms;},now:()=>now};
}
const queue=(store,id)=>store.submit({schema_version:1,request_id:id,brief:'synthetic queued work',inputs:[],
  expected_output:'report',execution_scope:'read-only'},{mode:'none'},null,'owner');
const pickup=(store,id,opened,paused=null)=>store.db.prepare(
  'INSERT INTO pickup_deadlines(request_id,worker,wake_id,capacity_state,opened_at,bound_ms,paused_since) VALUES(?,?,?,?,?,?,?)')
  .run(id,'dot','fixture-wake','known',opened,30*MIN,paused);

test('committed free capacity resumes a paused pickup clock without waiting for a sweep',t=>{
  const {store,advance,now}=fixture(t);
  queue(store,'waiting-fixture');
  pickup(store,'waiting-fixture',stamp(now()),stamp(now()));
  const row=()=>store.db.prepare("SELECT paused_since,paused_ms FROM pickup_deadlines WHERE request_id='waiting-fixture'").get();
  let capacity={state:'unknown'};
  store.deadlineCapacity=()=>capacity;
  advance(MIN);
  store.inTransaction(()=>store.laneFreed());
  assert.equal(row().paused_since,stamp(origin),'unknown capacity is not proof of a free lane');
  capacity={state:'known',free_lanes:1,lane_capacity:1,scope:'worker'};
  assert.throws(()=>store.inTransaction(()=>{store.laneFreed();throw new Error('fixture rollback');}),/fixture rollback/);
  assert.equal(row().paused_since,stamp(origin),'rollback never resumes the clock');
  advance(MIN);
  store.inTransaction(()=>{
    store.laneFreed();
    assert.equal(row().paused_since,stamp(origin),'observation waits for commit');
  });
  assert.equal(row().paused_since,null);
  assert.equal(row().paused_ms,2*MIN);
});

test('status limits live pickup obligations after the closure filter',t=>{
  const {store,now}=fixture(t);
  queue(store,'live-obligation-fixture');
  // Old open rows without a live job are not displayed. They must not fill the cap.
  for(let i=0;i<105;i++)pickup(store,'old-fixture-'+i,stamp(now()-MIN));
  pickup(store,'live-obligation-fixture',stamp(now()));
  store.deadlineEligibility=()=>()=>new Set(['live-obligation-fixture']);
  assert.deepEqual(store.dispatchObligations().map(row=>row.request_id),['live-obligation-fixture']);
});

test('pickup and claim-denial episodes deliver once through a fake owner thread after a missing route',async t=>{
  const {store,advance,now}=fixture(t);
  let lapse=1,denied=1;
  const actual=store.status.bind(store);
  store.status=options=>{
    const base=actual(options);
    return {...base,by_worker:{dot:{pickup:{lapsed:lapse}}},claim_denied:{count:denied,request_ids:denied?['fixture-denied']:[]},
      subscriptions_active:1,subscription:{...base.subscription,auth_failures:0,expires_at:null}};
  };
  store.deadlines.lapsedJobs=()=>lapse?[{request_id:'fixture-wait',deadline:'pickup',opened_at:stamp(origin-MIN)}]:[];
  const sent=[];
  const send=async envelope=>{sent.push(envelope);return {state:'accepted'};};
  const attention=threadId=>ownerAttention({db:store.db,threadId,send,log:()=>{},
    sanitize:(title,message)=>({title,message}),stamp:()=>store.stamp(),
    effects:store.w2Effects,transact:fn=>store.inTransaction(fn)});
  const tick=async threadId=>checkAlerts(store,()=>{},attention(threadId));
  const accepted=condition=>store.db.prepare('SELECT attention_sent_at FROM alert_episodes WHERE condition=?').get(condition)?.attention_sent_at;
  await tick(null);
  advance(31*MIN);
  await tick(null);
  assert.equal(sent.length,0);
  assert.equal(accepted('dispatch_deadline:'+'dot'),null);
  assert.equal(accepted('claim_denied'),null);
  // An isolated, explicitly configured synthetic destination, never a real T3 call.
  store.inTransaction(()=>bindOwnerAttention(store.db,store.w2Effects,'fixture-thread'));
  await tick('fixture-thread');
  await tick('fixture-thread');
  const pickups=sent.filter(row=>row.message.includes('missed pickup or start deadline'));
  const denials=sent.filter(row=>row.message.includes('claim_denied:'));
  assert.equal(pickups.length,1);
  assert.equal(denials.length,1);
  assert.equal(pickups[0].threadId,'fixture-thread');
  assert.ok(accepted('dispatch_deadline:'+'dot'));
  assert.ok(accepted('claim_denied'));
  lapse=0;denied=0;
  await tick('fixture-thread');
  await tick('fixture-thread');
  assert.equal(sent.filter(row=>row.message.includes('claim_denied resolved')).length,1);
  // Late jobs may use the day's places up to the 45th of 50. Once those are taken, the next late job waits for a place and a
  // real fault still goes out.
  const used=()=>store.w2Effects.status('owner',now()).attention.owner_24h.used;
  for(let i=0;used()<45&&i<50;i++)assert.equal(await attention('fixture-thread').alert('Fixture fault',`another fault ${i}`,`fixture-fill:${i}`),true);
  assert.equal(used(),45);
  lapse=1;denied=1;advance(MIN);await tick('fixture-thread');
  advance(31*MIN);await tick('fixture-thread');
  assert.equal(sent.filter(row=>row.message.includes('missed pickup or start deadline')).length,1);
  assert.equal(sent.filter(row=>row.message.includes('claim_denied:')).length,2);
});
