import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createW4SettlementReference} from '../src/w4-settlement-index.mjs';
import {
  createW4ClockReference,createW4IncidentReference,createW4ServiceReference,w4FixtureAdmission,
} from '../src/w4-service-health.mjs';

const elapsed=(tick,changes={})=>({source:'independent-elapsed',generation:'elapsed-incarnation',tick,
  verified:true,state:'idle',...changes});
const authority=(seq,lower,upper=lower,changes={})=>({source:'authority',generation:'clock-incarnation',seq,lower,upper,...changes});
const indexView=(tick,changes={})=>({source:'independent-index',tenant:'alpha',tick,oldestDueSince:null,...changes});
const scope={verified:true,tenant:'alpha',relationship:'alpha-rel',principal:'fixture'};
const row=(id,due)=>({id,due,fixtureKind:'current'});

function service(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const settled=createW4SettlementReference(db,{enabled:true});
  assert.deepEqual(settled.configure({maxEnrollment:1,capacity:8,frameUnits:8,
    overhead:{heartbeat:1,dirty:1,abort:1},schedule:['alpha'],profiles:[{
      tenant:'alpha',cap:8,budget:2,maxGap:1,skewLimit:2,relationships:[{name:'alpha-rel',cap:8}],
    }]}),{status:'qualified'});
  const gate=createW4ServiceReference({enabled:true,tenant:'alpha',budget:2,maxHeartbeatAge:3,maxDrainAge:5,
    maxOldestDueAge:4,elapsedGeneration:'elapsed-incarnation'});
  const actual=()=>db.prepare('SELECT id,state,due,charge,fence FROM w4r_envelope WHERE tenant=? ORDER BY due,seq')
    .all('alpha');
  const firstObserved=new Map();
  const read=(tick,cutoff)=> {
    const pending=actual().filter(r=>r.state==='open'&&r.due<=cutoff);
    // The authority cutoff identifies due rows. Their observed ages use the independent
    // elapsed monitor's timestamps, never the rows' authority-clock deadline numbers.
    for(const r of pending) if(!firstObserved.has(r.id)) firstObserved.set(r.id,tick);
    return indexView(tick,{oldestDueSince:pending[0]?firstObserved.get(pending[0].id):null});
  };
  const commit=(step,cutoff,tick)=>{
    const before=new Set(actual().filter(r=>r.state==='open'&&r.due<=cutoff).map(r=>r.id));
    const receipt=settled.drain({step,cutoff,tenant:'alpha'});
    const removed=actual().filter(r=>r.state!=='open'&&before.has(r.id)).map(r=>r.id);
    const view=read(tick,cutoff);
    const witness={...view,step,cutoff,removed};
    return {receipt,witness,decision:gate.observeRound(elapsed(tick),receipt,witness)};
  };
  return {db,settled,gate,actual,commit,read};
}

test('DrainLoopSilentDeath',t=>{
  const {settled,gate,actual,commit,read}=service(t);
  assert.equal(settled.admit(scope,{tenant:'alpha',rows:[row('oldest',2),row('second',3),row('third',4)]}).status,'reserved');
  assert.equal(gate.heartbeat(elapsed(1),1).status,'observed');
  assert.equal(gate.admission(elapsed(1),read(1,1)).reason,'drain-unverified');
  assert.equal(gate.admission(elapsed(2,{state:'hung'}),read(2,2)).reason,'observer-unverified');
  assert.equal(gate.admission(elapsed(3,{verified:false}),read(3,3)).reason,'observer-unverified');
  assert.equal(gate.admission(elapsed(4,{state:'unverified-stop'}),read(4,4)).reason,'observer-unverified');
  assert.deepEqual(actual().map(({id,due,charge,fence})=>[id,due,charge,fence]),
    [['oldest',2,1,'held'],['second',3,1,'held'],['third',4,1,'held']]);
  assert.equal(gate.heartbeat(elapsed(5),2).status,'observed');
  const next=commit(0,5,5);
  assert.deepEqual(next.receipt.removed,['oldest','second']);
  assert.equal(next.decision.status,'verified');
  assert.equal(gate.admission(elapsed(5),read(5,5)).status,'fixture-qualified');
  assert.deepEqual(commit(1,6,6).receipt.removed,['third']);
  assert.equal(gate.admission(elapsed(6),read(6,6)).status,'fixture-qualified');
  assert.equal(actual().every(r=>r.charge===1&&r.fence==='held'),true);
});

test('HeartbeatWithoutDrain',t=>{
  const {settled,gate,commit,read}=service(t);
  gate.heartbeat(elapsed(0),1);
  const empty=commit(0,0,0);
  assert.equal(empty.receipt.empty,true);
  assert.equal(gate.admission(elapsed(0),read(0,0)).status,'fixture-qualified');
  assert.equal(settled.admit(scope,{tenant:'alpha',rows:[row('owed',1)]}).status,'reserved');
  assert.equal(read(1,1).oldestDueSince,1);
  for(const tick of [2,4,6]) assert.equal(gate.heartbeat(elapsed(tick),tick+1).status,'observed');
  assert.equal(gate.observeRound(elapsed(6),empty.receipt,{...empty.witness,tick:6}).status,'unverified');
  assert.equal(gate.admission(elapsed(6),read(6,6)).status,'held');
  assert.equal(gate.admission(elapsed(6),read(6,6)).reason,'due-overdue');
  const removed=commit(1,6,6);
  assert.equal(removed.decision.status,'verified');
  assert.deepEqual(removed.receipt.removed,['owed']);
  assert.equal(gate.admission(elapsed(6),read(6,6)).status,'fixture-qualified');
  const fake={...removed.receipt,step:2,removed:[],empty:true};
  assert.equal(gate.observeRound(elapsed(7),fake,{...removed.witness,step:2,tick:7}).status,'unverified');
});

test('ClockCreepExpiresEarly',()=>{
  const clocks={enabled:true,maxDrift:2,maxUncertainty:4,authorityGeneration:'clock-incarnation',
    elapsedGeneration:'elapsed-incarnation',deadline:106};
  const clock=createW4ClockReference(clocks);
  assert.equal(clock.read(authority(1,100),elapsed(0)).status,'before');
  const almost=clock.read(authority(2,104),elapsed(2));
  assert.equal(almost.status,'ambiguous');
  assert.deepEqual([almost.L,almost.U,almost.deadline],[102,106,106]);
  assert.deepEqual(w4FixtureAdmission({status:'fixture-qualified'},almost),{status:'held',reason:'authority-ambiguous'});
  assert.equal(clock.read(authority(3,107),elapsed(3)).status,'unverified');
  assert.equal(clock.read(authority(4,106),elapsed(6)).status,'unverified');
  const exact=createW4ClockReference({...clocks,maxDrift:0});
  assert.equal(exact.read(authority(1,100),elapsed(0)).status,'before');
  assert.equal(exact.read(authority(2,105,106),elapsed(5)).status,'ambiguous');
  const expired=exact.read(authority(3,106,107),elapsed(6));
  assert.equal(expired.status,'expired');
  assert.deepEqual(w4FixtureAdmission({status:'fixture-qualified'},expired),{status:'held',reason:'authority-expired'});
  assert.deepEqual(w4FixtureAdmission({status:'held'},{status:'before'}),{status:'held',reason:'service-unverified'});
  assert.equal(exact.read(undefined,elapsed(99)).status,'unverified');
  const backwards=createW4ClockReference(clocks);
  assert.equal(backwards.read(authority(1,100),elapsed(1)).status,'before');
  assert.equal(backwards.read(authority(2,99),elapsed(2)).status,'unverified');
  assert.equal(backwards.read(authority(3,106),elapsed(6,{generation:'ambiguous-reboot'})).status,'unverified');
  const jump=createW4ClockReference(clocks);
  jump.read(authority(1,100),elapsed(0));
  assert.equal(jump.read(authority(2,190),elapsed(1)).status,'unverified');
});

test('UnacknowledgedRepairEscalatesWithoutRelease',()=>{
  const incident=createW4IncidentReference({enabled:true,faultId:'original',tenant:'alpha',deadline:47,
    ackWithin:5,elapsedGeneration:'elapsed-incarnation',opened:elapsed(2)});
  assert.equal(incident.inspect().intent,null);
  assert.equal(incident.advance(elapsed(6)).intent,null);
  assert.equal(incident.advance(elapsed(7,{verified:false})).status,'unverified');
  assert.equal(incident.inspect().intent,null);
  assert.equal(incident.acknowledge('other',elapsed(7)).status,'unverified');
  const escalated=incident.advance(elapsed(7));
  assert.deepEqual(escalated.intent,{kind:'local-repair-escalation',tenant:'alpha',faultId:'original'});
  assert.deepEqual(incident.advance(elapsed(9)).intent,escalated.intent);
  const ack=incident.acknowledge('original',elapsed(10));
  assert.equal(ack.status,'acknowledged');
  assert.equal(ack.repair,'pending');
  const solved=incident.recordRepair('original',elapsed(11),{source:'independent-repair-record'});
  assert.deepEqual([solved.repair,solved.originalDeadline,solved.charge,solved.fence],
    ['recorded',47,'retained','held']);
  assert.deepEqual(solved.intent,escalated.intent);
  for(const k of ['delivered','effectStopped','effectReplayed','released','renewed']) assert.equal(Object.hasOwn(solved,k),false);
  assert.equal(createW4IncidentReference().advance(elapsed(30)).status,'disabled');
});
