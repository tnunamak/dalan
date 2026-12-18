import assert from 'node:assert/strict';
import test from 'node:test';
import {createW1TimeHoldFixture} from '../src/w1-time-hold.mjs';

const now=(elapsed,other={})=>({issuer:'fixture-clock',boot:'fixture-boot',elapsed,lower:elapsed,upper:elapsed,...other});
const expect=(r,s)=>assert.equal(r.status,s);

test('ProviderHoldOutlivesExchange',()=>{
  const gate=createW1TimeHoldFixture({enabled:true});
  gate.sample(now(0));
  expect(gate.hold({id:'fixture-hold',realm:'fixture-throttled',until:300_000}),'recorded');
  expect(gate.freeze({id:'fixture-exchange',deadline:120_000}),'recorded');
  gate.sample(now(130_000));
  expect(gate.deadline('fixture-exchange'),'elapsed');
  expect(gate.newWork('fixture-throttled'),'hold');
  expect(gate.newWork('fixture-unrelated'),'select-again');
  expect(gate.clear({id:'fixture-hold',realm:'fixture-throttled',issuer:'other'}),'unverified');
  expect(gate.newWork('fixture-throttled'),'hold');
  gate.sample(now(300_000));
  expect(gate.newWork('fixture-throttled'),'select-again');
  expect(gate.hold({id:'fixture-other',realm:'fixture-throttled',until:310_000}),'recorded');
  expect(gate.clear({id:'fixture-other',realm:'fixture-throttled',issuer:'fixture-provider-observer',authorized:true}),'cleared');
  expect(gate.newWork('fixture-throttled'),'select-again');
});

test('TrustedTimeReconcileDoesNotRenewOrRelease',()=>{
  const gate=createW1TimeHoldFixture({enabled:true});
  for(const [id,deadline] of [['fixture-start',30],['fixture-lease',100],['fixture-offer',120],['fixture-debt',180]]) {
    expect(gate.freeze({id,deadline}),'recorded');
  }
  gate.sample(now(0));
  gate.sample(now(29,{lower:28,upper:31}));
  expect(gate.deadline('fixture-start'),'uncertain');
  expect(gate.newWork('fixture-realm'),'select-again');
  expect(gate.sample(now(31,{lower:320,upper:321})),'clock-unverified');
  expect(gate.deadline('fixture-lease'),'uncertain');
  expect(gate.freeze({id:'fixture-lease',deadline:500}),'immutable');
  expect(gate.sample(now(2,{boot:'fixture-new-boot',lower:40,upper:42})),'clock-unverified');
  const proved={issuer:'fixture-reconcile',previousBoot:'fixture-boot',previousLower:28,previousUpper:31};
  expect(gate.sample(now(2,{boot:'fixture-new-boot',lower:40,upper:42}),proved),'trusted');
  expect(gate.deadline('fixture-start'),'elapsed');
  expect(gate.deadline('fixture-lease'),'before');
  expect(gate.sample(now(62,{boot:'fixture-new-boot',lower:99,upper:101})),'trusted');
  expect(gate.deadline('fixture-lease'),'uncertain');
  expect(gate.deadline('fixture-offer'),'before');
  expect(gate.sample(now(64,{boot:'fixture-new-boot',lower:101,upper:102})),'trusted');
  expect(gate.deadline('fixture-lease'),'elapsed');
  expect(gate.deadline('fixture-debt'),'before');
  expect(gate.sample(now(65,{boot:'fixture-new-boot',lower:90,upper:91})),'clock-unverified');
  expect(gate.deadline('fixture-debt'),'uncertain');
  assert.deepEqual(gate.observe().deadlines.map(d=>d.deadline),[30,100,120,180]);
});

test('ClearRequiresIssuerAuthorityAndVerifiedClock',()=>{
  const gate=createW1TimeHoldFixture({enabled:true});
  gate.sample(now(0));
  expect(gate.hold({id:'fixture-hold',realm:'fixture-throttled',until:300_000}),'recorded');
  const clear={id:'fixture-hold',realm:'fixture-throttled',issuer:'fixture-provider-observer',authorized:true};
  expect(gate.clear({...clear,issuer:'other'}),'unverified');
  expect(gate.clear({...clear,authorized:false}),'unverified');
  expect(gate.clear({id:clear.id,realm:clear.realm,issuer:clear.issuer}),'unverified');
  // A bad clock sample makes time unverified; clearing must not succeed then,
  // and the hold must still block once a trusted clock is restored.
  expect(gate.sample(now(10,{lower:999_999,upper:999_999})),'clock-unverified');
  expect(gate.clear(clear),'unverified');
  const proved={issuer:'fixture-reconcile',previousBoot:'fixture-boot',previousLower:0,previousUpper:0};
  expect(gate.sample(now(20,{boot:'fixture-new-boot',lower:20,upper:20}),proved),'trusted');
  expect(gate.newWork('fixture-throttled'),'hold');
  expect(gate.clear(clear),'cleared');
  expect(gate.newWork('fixture-throttled'),'select-again');
});
