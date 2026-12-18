import assert from 'node:assert/strict';
import test from 'node:test';
import {createW1PickupObservationFixture} from '../src/w1-pickup-observation.mjs';

const exact={tenant:'fixture-tenant',id:'fixture-attempt',epoch:1};
const profile={...exact,audience:'fixture-requester',route:'poll-only',cutoff:100,issuer:'fixture-admission'};
const expect=(r,s)=>assert.equal(r.status,s);
const eligibility=(f,at,ready,issuer='fixture-admission')=>f.record(exact,{kind:'eligibility',at,ready,issuer});
const capacity=(f,at,available,until,held=false)=>f.record(exact,{kind:'capacity',at,available,until,held,issuer:'fixture-allocator'});
const transport=(f,at,state)=>f.record(exact,{kind:'transport',at,state,issuer:'fixture-transport'});
const run=(f,at,source='fixture-store-read',monitor=false)=>f.due(exact,{at,source,monitor});

test('PollOnlySeparatesWaitCapacityAndStarted',()=>{
  assert.equal(createW1PickupObservationFixture().status,'disabled');
  const f=createW1PickupObservationFixture({enabled:true,threshold:20});
  expect(f.begin(profile),'tracked');
  expect(eligibility(f,0,false),'recorded');
  expect(capacity(f,1,2,5),'recorded');
  expect(run(f,4),'not-due');
  expect(eligibility(f,5,true),'recorded');
  expect(capacity(f,5,0,8),'recorded');
  expect(f.record(exact,{kind:'poll',at:7,issuer:'fixture-poller'}),'recorded');
  expect(capacity(f,8,0,11,true),'recorded');
  expect(transport(f,11,'ack'),'recorded');
  const noCapacity=f.read(exact,12);
  assert.deepEqual([noCapacity.eligibleWait,noCapacity.confirmedCapacityWait,noCapacity.grantedAt,noCapacity.firstWorkAt],[7,0,null,null]);
  assert.equal(noCapacity.transport,'ack');
  assert.equal(noCapacity.lastPoll,7);
  assert.deepEqual(f.read({...exact,tenant:'fixture-other'},12),{status:'unavailable'});
  expect(capacity(f,12,1,16),'recorded');
  expect(run(f,18),'not-due');
  let clocks=f.read(exact,18);
  assert.deepEqual([clocks.eligibleWait,clocks.confirmedCapacityWait],[13,4]);
  expect(f.record(exact,{kind:'grant',at:19,issuer:'fixture-allocator'}),'recorded');
  expect(transport(f,20,'ack'),'recorded');
  assert.equal(f.read(exact,20).firstWorkAt,null);
  expect(f.record(exact,{kind:'substantive',at:22,issuer:'fixture-work-observer'}),'recorded');
  clocks=f.read(exact,30);
  assert.deepEqual([clocks.eligibleWait,clocks.confirmedCapacityWait,clocks.grantedAt,clocks.firstWorkAt],[17,4,19,22]);
  expect(run(f,30),'not-due');
});

test('NoticeFallbackAndRestallPreserveOneIntentPerEpisode',()=>{
  const f=createW1PickupObservationFixture({enabled:true,threshold:10});
  expect(f.begin(profile),'tracked');
  expect(eligibility(f,1,true),'recorded');
  const first=run(f,11);
  expect(first,'intent');
  assert.equal(first.notice.audience,profile.audience);
  assert.equal(first.notice.transportUse,'unverified');
  assert.deepEqual(run(f,11,'fixture-store-drain'),first);
  expect(eligibility(f,12,false,'other'),'unavailable');
  expect(transport(f,12,'lost'),'recorded');
  expect(transport(f,13,'ack'),'recorded');
  assert.deepEqual(run(f,13),first);
  assert.equal(f.read(exact,13).intents.length,1);
  expect(f.record(exact,{kind:'recovered',at:14,cause:'pickup',episode:first.notice.episode,issuer:'fixture-qualified-monitor'}),'recorded');
  expect(run(f,20),'not-due');
  expect(eligibility(f,21,true),'recorded');
  expect(run(f,30),'not-due');
  const second=run(f,31,'fixture-monitor',true);
  expect(second,'intent');
  assert.notEqual(second.notice.id,first.notice.id);
  assert.equal(second.notice.audience,first.notice.audience);
  assert.equal(f.read(exact,31).intents.length,2);
  expect(f.record(exact,{kind:'terminal',at:32,issuer:'fixture-w4'}),'recorded');
  expect(eligibility(f,33,true),'unavailable');
  expect(run(f,40),'not-due');
  assert.equal(f.read(exact,40).intents.length,2);
});


const recover=(f,at,episode,scope=exact)=>f.record(scope,{kind:'recovered',at,episode,cause:'pickup',issuer:'fixture-qualified-monitor'});

test('StaleRecoveryCannotCloseNewPickupEpisode',()=>{
  const f=createW1PickupObservationFixture({enabled:true,threshold:10});
  expect(f.begin(profile),'tracked');
  expect(eligibility(f,1,true),'recorded');
  const first=run(f,11);
  expect(first,'intent');
  expect(recover(f,12,first.notice.episode),'recorded');
  expect(eligibility(f,20,true),'recorded');
  const second=run(f,30);
  expect(second,'intent');
  assert.notEqual(second.notice.episode,first.notice.episode);

  expect(recover(f,31,first.notice.episode),'unavailable');
  expect(recover(f,31,second.notice.episode,{...exact,epoch:2}),'unavailable');
  assert.deepEqual(run(f,31),second);
  assert.equal(f.read(exact,31).intents.length,2);
  expect(recover(f,32,second.notice.episode),'recorded');
  expect(run(f,32),'not-due');
});

test('RecoveryTickCannotRearmPickupEpisode',()=>{
  const f=createW1PickupObservationFixture({enabled:true,threshold:10});
  expect(f.begin(profile),'tracked');
  expect(eligibility(f,5,true),'recorded');
  expect(recover(f,6,1),'recorded');
  expect(eligibility(f,6,true),'unavailable');
  expect(run(f,16),'not-due');

  expect(eligibility(f,17,true),'recorded');
  const current=f.read(exact,17);
  assert.deepEqual([current.episode,current.episodeStartedAt,current.recoveredAt],[2,17,6]);
  expect(recover(f,17,current.episode),'unavailable');
  expect(run(f,26),'not-due');
  const notice=run(f,27);
  expect(notice,'intent');
  assert.equal(notice.notice.episode,2);
  assert.equal(f.read(exact,27).intents.length,1);
});

test('TwoThresholdsAudienceStageKeyPersistedRowsAndWaitSurvivesRecovery',()=>{
  const rows=[];
  const f=createW1PickupObservationFixture({enabled:true,threshold:10,rows});
  expect(f.begin(profile),'tracked');
  expect(eligibility(f,1,true),'recorded');
  const first=run(f,11);
  expect(first,'intent');
  assert.equal(first.notice.stage,1);
  assert.ok(first.notice.id.includes(profile.audience));
  assert.ok(first.notice.id.endsWith(',1]'));
  const second=run(f,21);
  expect(second,'intent');
  assert.equal(second.notice.stage,2);
  assert.notEqual(second.notice.id,first.notice.id);
  assert.equal(f.read(exact,21).intents.length,2);
  const revived=createW1PickupObservationFixture({enabled:true,threshold:10,rows});
  assert.equal(revived.read(exact,21).intents.length,2);
  assert.deepEqual(run(revived,21),second);
  expect(recover(revived,22,second.notice.episode),'recorded');
  assert.equal(revived.read(exact,25).eligibleWait,24);
  const d=createW1PickupObservationFixture({enabled:true});
  expect(d.begin({...profile,cutoff:400000}),'tracked');
  expect(eligibility(d,0,true),'recorded');
  expect(run(d,179999),'not-due');
  assert.equal(run(d,180000).notice.stage,1);
  assert.equal(run(d,360000).notice.stage,2);
});

test('R-058: a first check past both thresholds creates both stage intents in order',()=>{
  const f=createW1PickupObservationFixture({enabled:true,threshold:10});
  expect(f.begin(profile),'tracked');
  expect(eligibility(f,1,true),'recorded');
  const late=run(f,25);
  expect(late,'intent');
  assert.equal(late.notice.stage,2);
  assert.deepEqual(late.notices.map(n=>n.stage),[1,2]);
  assert.deepEqual(f.read(exact,25).intents.map(n=>n.stage),[1,2]);
  assert.deepEqual(run(f,26),late);
  assert.equal(f.read(exact,26).intents.length,2);
});

test('R-059: an existing intent is not due once the job is no longer eligible',()=>{
  const f=createW1PickupObservationFixture({enabled:true,threshold:10});
  expect(f.begin(profile),'tracked');
  expect(eligibility(f,1,true),'recorded');
  expect(run(f,11),'intent');
  expect(eligibility(f,12,false),'recorded');
  expect(run(f,13),'not-due');
  expect(run(f,40),'not-due');
  assert.equal(f.read(exact,40).intents.length,1);
});

test('R-062: a malformed persisted row answers unavailable instead of throwing',()=>{
  const broken={...exact,audience:'fixture-requester',route:'poll-only',cutoff:100,lastAt:0,ready:true,armed:true,
    firstWorkAt:null,episode:1,episodeWait:50};
  const f=createW1PickupObservationFixture({enabled:true,threshold:10,rows:[broken]});
  expect(run(f,20),'unavailable');
  expect(eligibility(f,20,true),'unavailable');
  expect(f.read(exact,20),'unavailable');
  expect(f.begin(profile),'unavailable');
  const g=createW1PickupObservationFixture({enabled:true,threshold:10,rows:[null,{...broken,lastAt:'0',intents:[]}]});
  expect(g.read(exact,5),'unavailable');
  expect(g.begin({...profile,id:'fixture-other'}),'tracked');
});

test('R-062: a persisted intent of the wrong shape, an extra field or a mismatched id makes the row unavailable',()=>{
  const good={tenant:exact.tenant,id:exact.id,epoch:exact.epoch,audience:'fixture-requester',route:'poll-only',cutoff:100,lastAt:0,ready:true,armed:true,
    firstWorkAt:null,episode:1,episodeWait:50,eligibleWait:50,confirmedCapacityWait:0,lastPoll:null,grantedAt:null,episodeStartedAt:0,recoveredAt:null,
    transport:null,capacity:null,intents:[]};
  const intent={episode:1,stage:1,audience:'fixture-requester',kind:'fixture-eligible-wait',transportUse:'unverified',
    id:JSON.stringify([exact.tenant,exact.id,exact.epoch,'fixture-requester','pickup',1,1])};
  const answer=intents=>createW1PickupObservationFixture({enabled:true,threshold:10,rows:[{...good,intents}]}).read(exact,20);
  assert.notDeepEqual(answer([intent]),{status:'unavailable'},'the control row is sound');
  for(const bad of [{episode:1,stage:1},{...intent,extra:1},{...intent,id:'forged'},{...intent,kind:'other'},[intent],null,{...intent,stage:3},{...intent,episode:2}])
    assert.deepEqual(answer([bad]),{status:'unavailable'},JSON.stringify(bad));
  assert.deepEqual(answer([intent,intent]),{status:'unavailable'},'a repeated episode and stage');
});
