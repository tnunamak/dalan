// W2b-42 (summed worst-case cost ceilings) and W2b-56 (the 15 minute readiness window is proven, never renewed).
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {W2_COST_CEILINGS,W2_LIMITS,continuationCaps,createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {migrateW2OwnerPolicy,sealOwnerPolicy} from '../src/w2-owner-policy.mjs';

const T0=Date.UTC(2034,0,1,12,0,0), MIN=60000;
const digest=text=>createHash('sha256').update(text).digest('hex');
function ledger(t,{ready=()=>T0,root=id=>id,maxUnitCost=10,costCeilings}={}) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Effects(db);
  const state={now:T0};
  const effects=createW2Effects({db,clock:()=>state.now,rootOf:root,readyOf:ready,gates:{check:()=>null},...(costCeilings?{costCeilings}:{})});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s1',enabled:true,maxUnitCost});
  let n=0;
  const reserve=(over={})=>tx(()=>effects.reserve({owner:'o',requestId:`job-${over.job??++n}`,revision:0,eventId:`ev-${over.job??n}`,kind:'continue',
    route:'resume:claude:s1',caller:'receiver',bodyDigest:digest('b'),cost:1,...over}));
  return {db,effects,state,tx,reserve};
}

test('W2b-42: two effects under the unit cap whose summed cost passes the chain ceiling: the second is held, an uncertain first still counts', t => {
  const {effects,reserve}=ledger(t,{root:()=>'root'});
  const first=reserve({cost:W2_COST_CEILINGS.continue.chain});
  assert.equal(first.state,'reserved');
  effects.markSending(first.effectKey); effects.transition(first.effectKey,'sending','uncertain','resume_unconfirmed');
  const second=reserve({cost:1});
  assert.deepEqual([second.state,second.reason],['suppressed','inbox_only:budget_exhausted:cost_chain']);
});

test('W2b-42: the binding and owner cost ceilings refuse on their own, and a refused effect adds nothing', t => {
  const {binding24h,owner24h}=W2_COST_CEILINGS.continue;
  const {effects,state,reserve}=ledger(t,{costCeilings:{continue:{chain:1000,binding24h,owner24h}}});
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s2',enabled:true,maxUnitCost:100});
  assert.equal(reserve({cost:binding24h}).state,'reserved');
  const over=reserve({cost:1}); assert.deepEqual([over.state,over.reason],['suppressed','inbox_only:budget_exhausted:cost_binding']);
  assert.equal(reserve({route:'resume:claude:s2',cost:owner24h-binding24h}).state,'reserved');
  effects.bind({owner:'o',kind:'continue',route:'resume:claude:s3',enabled:true,maxUnitCost:100});
  const owner=reserve({route:'resume:claude:s3',cost:binding24h}); assert.deepEqual([owner.state,owner.reason],['suppressed','inbox_only:budget_exhausted:cost_owner']);
  state.now+=24*60*MIN+1; // 24 h windows roll; the held rows above never counted
  assert.equal(effects.get(over.effectKey).state,'suppressed');
});

test('W2b-42: a held effect (unknown or unbounded cost) is inbox only and adds no reserved cost', t => {
  const {reserve}=ledger(t,{maxUnitCost:5});
  const big=reserve({cost:6}); assert.deepEqual([big.state,big.reason],['held','inbox_only:cost_unbounded']);
  assert.equal(reserve({cost:W2_COST_CEILINGS.continue.chain}).state,'reserved');
});

test('W2b-56: ready at T, an attempt at T+15m+1ms is refused window_expired; a retry or reconnect never extends it; the row stays readable', t => {
  const {effects,state,reserve,tx}=ledger(t);
  const early=reserve({job:'a'}); assert.equal(early.state,'reserved');
  assert.equal(early.expiresMs,T0+W2_LIMITS.continue.windowMs,'the permit time is durable readiness plus 15 minutes');
  state.now=T0+10*MIN;
  const reconnect=reserve({job:'c'});
  assert.equal(reconnect.expiresMs,T0+W2_LIMITS.continue.windowMs,'a reserve made later still expires 15 minutes after readiness, not after now');
  assert.equal(effects.markSending(early.effectKey),true);
  effects.transition(early.effectKey,'sending','rejected_before_accept','host_refused');
  state.now=T0+W2_LIMITS.continue.windowMs-1;
  const retried=tx(()=>effects.retry(early.effectKey,{installationId:null,incarnation:null}));
  assert.equal(retried.ok,true,'a retry inside the window is a fresh attempt of the same permit');
  assert.equal(effects.get(early.effectKey).expires_ms,T0+W2_LIMITS.continue.windowMs,'the retry did not move the permit time');
  state.now=T0+W2_LIMITS.continue.windowMs+1;
  assert.equal(effects.markSending(early.effectKey),false,'a retried attempt past the window never starts');
  assert.equal(effects.get(early.effectKey).state,'retired');
  assert.equal(effects.get(early.effectKey).expires_ms,T0+W2_LIMITS.continue.windowMs,'retry did not move the permit time');
  state.now=T0+W2_LIMITS.continue.windowMs+1;
  const late=reserve({job:'b'}); // ready is still T0
  assert.deepEqual([late.state,late.reason],['held','inbox_only:window_expired']);
  assert.equal(reserve({job:'b'}).replayed,true,'a reconnect replays, never reopens');
  assert.equal(effects.get(late.effectKey).reason,'inbox_only:window_expired','the typed disposition stays readable');
});

test('W2b-56: a reserved effect past the window cannot start; markSending retires it', t => {
  const {effects,state,reserve}=ledger(t);
  const a=reserve({job:'a'});
  state.now=T0+W2_LIMITS.continue.windowMs+1;
  assert.equal(effects.markSending(a.effectKey),false);
  assert.deepEqual([effects.get(a.effectKey).state,effects.get(a.effectKey).reason],['retired','inbox_only:window_expired']);
});

test('R-074 ruled not a defect: the owner sealing larger count caps sets the budget pools, so the default cost ceilings follow them (v3:476)', t => {
  const {db,reserve,tx}=ledger(t,{root:()=>'root'});
  migrateW2OwnerPolicy(db);
  assert.equal(tx(()=>sealOwnerPolicy(db,{owner:'o',timeZone:'UTC',caps:{chain:3},now:T0})).ok,true);
  assert.equal(continuationCaps(db,'o').chain,3);
  // Three unit-cost effects fit the owner's pool; the fourth is refused by the count cap, not by a stale cost ceiling of 2.
  assert.deepEqual([reserve({cost:1}).state,reserve({cost:1}).state,reserve({cost:1}).state],['reserved','reserved','reserved']);
  const fourth=reserve({cost:1});
  assert.deepEqual([fourth.state,fourth.reason],['suppressed','inbox_only:budget_exhausted:chain']);
  // A cost above the unit cost still bites against the same pool: the summed worst case, not the count, is what a cost-2 effect hits.
  const {reserve:fresh,db:db2,tx:tx2}=ledger(t,{root:()=>'root2'});
  migrateW2OwnerPolicy(db2);
  assert.equal(tx2(()=>sealOwnerPolicy(db2,{owner:'o',timeZone:'UTC',caps:{chain:3},now:T0})).ok,true);
  assert.equal(fresh({cost:2}).state,'reserved'); assert.equal(fresh({cost:2}).reason,'inbox_only:budget_exhausted:cost_chain');
});
