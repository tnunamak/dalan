import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {createW4SettlementReference, qualifyW4Schedule} from '../src/w4-settlement-index.mjs';

const scope=(tenant,relationship='shared',principal='one')=>({verified:true,tenant,relationship,principal});
const profile=(tenant,changes={})=>({tenant,cap:8,budget:2,maxGap:2,skewLimit:2,
  relationships:[{name:'shared',cap:8},{name:'peer',cap:8}],...changes});
const config=(changes={})=>({maxEnrollment:2,capacity:16,frameUnits:12,
  overhead:{heartbeat:1,dirty:1,abort:1},schedule:['a','b'],profiles:[profile('a'),profile('b')],...changes});
const row=(id,due,fixtureKind='current')=>({id,due,fixtureKind});
function fixture(t,options=config()) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const index=createW4SettlementReference(db,{enabled:true});
  assert.deepEqual(index.configure(options),{status:'qualified'});
  return {db,index};
}
const add=(i,tenant,rows,actor=scope(tenant))=>i.admit(actor,{tenant,rows});
const turn=(i,step,tenant,cutoff,breakAt)=>i.drain({step,tenant,cutoff},breakAt);
const byId=(db,id)=>db.prepare('SELECT tenant,id,state,charge,fence FROM w4r_envelope WHERE id=?').all(id);
const result=(db,kind)=>db.prepare('SELECT tenant,id,kind FROM w4r_notice WHERE kind=? ORDER BY id').all(kind)
  .map(({tenant,id})=>[tenant,id]);
const status=(obj,expected)=>assert.equal(obj.status,expected);

test('PoisonDeadlineRowBlocksDrain',t=>{
  const {db,index:i}=fixture(t);
  status(add(i,'a',[row('one',2,'unreadable-business'),row('two',3,'notice-collision'),
    row('three',4),row('four',5),row('five',6)]),'reserved');
  status(add(i,'b',[row('other',2)]),'reserved');
  status(turn(i,0,'a',8,'before-savepoint'),'unverified');
  status(turn(i,0,'a',8,'after-savepoint'),'unverified');
  status(turn(i,0,'a',8,'after-fault-intent'),'unverified');
  status(turn(i,0,'a',8,'before-commit'),'unverified');
  assert.equal(byId(db,'one')[0].state,'open');
  assert.equal(db.prepare('SELECT count(*) AS n FROM w4r_fault').get().n,0);
  status(turn(i,0,'a',8,'after-commit'),'reply-lost');
  assert.deepEqual(turn(i,0,'a',8).removed,['one','two']);
  assert.deepEqual(turn(i,0,'a',8).removed,['one','two']);
  assert.deepEqual(result(db,'fault'),[['a','one'],['a','two']]);
  assert.deepEqual(result(db,'ordinary'),[]);
  assert.equal(db.prepare('SELECT count(*) AS n FROM w4r_fault').get().n,2);
  for(const id of ['one','two']) {
    const [item]=byId(db,id);
    assert.deepEqual([item?.state,item?.charge,item?.fence],['isolated',1,'held']);
    const proof=db.prepare('SELECT disposition FROM w4r_fault WHERE tenant=? AND id=?').get('a',id);
    assert.equal(proof.disposition,'unknown');
  }
  assert.deepEqual(turn(i,1,'b',8).removed,['other']);
  assert.deepEqual(turn(i,2,'a',8).removed,['three','four']);
  assert.deepEqual(turn(i,3,'b',8).removed,[]);
  assert.deepEqual(turn(i,4,'a',8).removed,['five']);
  assert.equal(i.inspect(scope('b'),'a','one').status,'refused');
  status(add(i,'a',[row('cannot-prove',10)]),'reserved');
  status(turn(i,5,'b',10),'committed');
  status(turn(i,6,'a',10,'unreadable-envelope'),'unverified');
  assert.equal(byId(db,'cannot-prove')[0].state,'open');
  assert.equal(db.prepare('SELECT count(*) AS n FROM w4r_fault').get().n,2);
  status(turn(i,6,'a',10,'storage-fault'),'unverified');
});

test('SettlementCapacityMonopolized',t=>{
  const {db,index:i}=fixture(t,config({capacity:8,profiles:[profile('a',{cap:4}),profile('b',{cap:4})]}));
  status(add(i,'a',[row('a3',4),row('a1',2,'unreadable-business'),row('a2',3),row('a4',5)]),'reserved');
  status(add(i,'a',[row('a1',12)]),'refused');
  status(add(i,'a',[row('a1',2,'unreadable-business')]),'existing');
  assert.equal(add(i,'a',[row('overflow',12)]).reason,'tenant-full');
  status(add(i,'b',[row('b1',3),row('b2',4)]),'reserved');
  assert.deepEqual(turn(i,0,'a',5).removed,['a1','a2']);
  assert.equal(add(i,'a',[row('backwards',4)]).reason,'before-cutoff');
  assert.deepEqual(turn(i,1,'b',5).removed,['b1','b2']);
  assert.deepEqual(turn(i,2,'a',5).removed,['a3','a4']);
  assert.equal(byId(db,'a1')[0].charge,1);
  // Settled a2-a4 release their charge; repair-held a1 keeps its own (cap 4 = a1 + three new rows).
  status(add(i,'a',[row('a5',12),row('a6',13),row('a7',14)]),'reserved');
  assert.equal(add(i,'a',[row('still-charged',15)]).reason,'tenant-full');
  status(add(i,'b',[row('b3',6)]),'reserved');
});

test('DuplicateOpportunityConsumesTurn',t=>{
  const {db,index:i}=fixture(t);
  const second=createW4SettlementReference(db,{enabled:true});
  const lazy=createW4SettlementReference(db,{enabled:true});
  status(add(i,'a',[row('a0',2),row('a1',3),row('a2',4)]),'reserved');
  status(turn(i,0,'b',6),'stale');
  const winner=turn(i,0,'a',6);
  assert.deepEqual(winner.removed,['a0','a1']);
  assert.equal(winner.empty,false);
  assert.deepEqual(turn(second,0,'a',6),winner);
  assert.deepEqual(turn(lazy,0,'a',6),winner);
  status(turn(second,0,'a',7),'stale');
  status(turn(i,2,'a',7),'stale');
  const empty=turn(i,1,'b',6);
  assert.deepEqual(empty.removed,[]);
  assert.equal(empty.empty,true);
  assert.deepEqual(turn(i,2,'a',7).removed,['a2']);
  assert.equal(turn(i,2,'a',7).empty,true);
});

test('AggregateQualificationAtMaximumEnrollment',t=>{
  const limit=config({maxEnrollment:3,capacity:24,frameUnits:15,schedule:['a','b','c'],
    profiles:['a','b','c'].map(id=>profile(id,{maxGap:3}))});
  const {db,index:i}=fixture(t,limit);
  status(add(i,'c',[row('c1',5)]),'reserved');
  status(qualifyW4Schedule({...limit,frameUnits:8}),'unqualified');
  status(qualifyW4Schedule({...limit,overhead:{heartbeat:4,dirty:4,abort:4}}),'unqualified');
  status(i.configure({...limit,schedule:['a','b','b','c']}),'unqualified');
  status(i.configure({...limit,profiles:[...limit.profiles,profile('d')]}),'unqualified');
  assert.equal(byId(db,'c1')[0].state,'open');
  status(turn(i,0,'a',5),'committed');
  status(turn(i,1,'b',5),'committed');
  assert.deepEqual(turn(i,2,'c',5).removed,['c1']);
});

test('RejectedBatchLeavesNoReservations',t=>{
  const opts=config({capacity:12,profiles:[profile('a',{cap:4,relationships:[{name:'shared',cap:2}]}),profile('b')]});
  const {db,index:i}=fixture(t,opts);
  status(add(i,'a',[row('one',2)]),'reserved');
  assert.equal(add(i,'a',[row('partial-one',3),row('partial-two',4)]).reason,'relationship-full');
  assert.equal(byId(db,'partial-one').length+byId(db,'partial-two').length,0);
  status(add(i,'a',[row('actual-next',3)]),'reserved');
  assert.deepEqual(turn(i,0,'a',5).removed,['one','actual-next']);
});

test('RelationshipPeersHaveNoImplicitSubshare',t=>{
  const {index:i}=fixture(t,config({profiles:[profile('a',{relationships:[{name:'shared',cap:2},{name:'peer',cap:2}]}),profile('b')]}));
  status(add(i,'a',[row('a1',4),row('a2',5)],scope('a','shared','first')),'reserved');
  assert.equal(add(i,'a',[row('other',6)],scope('a','shared','second')).reason,'relationship-full');
  status(add(i,'a',[row('independent',6)],scope('a','peer','third')),'reserved');
  status(add(i,'b',[row('b1',6)],scope('b','shared','first')),'reserved');
  status(i.inspect(scope('a','shared','second'),'a','a1'),'refused');
});

test('MassVersionSkewPausesOnlyAffectedProfile',t=>{
  const {db,index:i}=fixture(t);
  status(add(i,'a',[row('old-one',3,'unsupported'),row('old-two',4,'unsupported')]),'reserved');
  status(add(i,'b',[row('healthy',4)]),'reserved');
  status(turn(i,0,'a',5,'storage-fault'),'unverified');
  assert.deepEqual(result(db,'fault'),[]);
  status(add(i,'a',[row('before-proof',7)]),'reserved');
  assert.deepEqual(turn(i,0,'a',5).removed,['old-one','old-two']);
  assert.equal(add(i,'a',[row('paused',8)]).reason,'profile-paused');
  assert.deepEqual(turn(i,1,'b',5).removed,['healthy']);
  status(add(i,'b',[row('healthy-next',8)]),'reserved');
  assert.equal(byId(db,'old-one')[0].fence,'held');
});

test('UnenrolledTenantRefusalIsScoped',t=>{
  const {db,index:i}=fixture(t);
  const request={tenant:'outside',rows:[row('absent',2)]};
  assert.deepEqual(i.admit({...scope('outside'),verified:false},request),{status:'refused'});
  assert.deepEqual(i.admit(scope('a'),request),{status:'refused'});
  assert.deepEqual(i.admit(scope('outside'),request),{status:'refused',reason:'unenrolled'});
  assert.equal(byId(db,'absent').length,0);
  const disabled=new DatabaseSync(':memory:');
  try {
    status(createW4SettlementReference(disabled).configure(config()),'disabled');
    assert.equal(disabled.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name LIKE 'w4r_%'").get().n,0);
  } finally {disabled.close();}
});

test('SettledRowsReleaseCapacity',t=>{
  const {index:i}=fixture(t,config({profiles:[profile('a',{cap:2,relationships:[{name:'shared',cap:2}]}),profile('b')]}));
  status(add(i,'a',[row('first',2),row('second',3)]),'reserved');
  assert.equal(add(i,'a',[row('third',9)]).reason,'tenant-full');
  assert.deepEqual(turn(i,0,'a',2).removed,['first']);
  status(add(i,'a',[row('third',9)]),'reserved');
  assert.equal(add(i,'a',[row('fourth',9)]).reason,'tenant-full');
});

test('PausedProfileDrainWaitsAndOtherProfilesContinue',t=>{
  const {db,index:i}=fixture(t);
  status(add(i,'a',[row('old-one',2,'unsupported'),row('old-two',3,'unsupported'),row('waiting',4)]),'reserved');
  status(add(i,'b',[row('healthy',2)]),'reserved');
  assert.deepEqual(turn(i,0,'a',5).removed,['old-one','old-two']);
  assert.deepEqual(turn(i,1,'b',5).removed,['healthy']);
  const paused=turn(i,2,'a',5);
  assert.equal(paused.status,'paused');
  assert.deepEqual(paused.removed,[]);
  assert.deepEqual(turn(i,2,'a',5),paused);
  assert.equal(byId(db,'waiting')[0].state,'open');
  assert.deepEqual(result(db,'ordinary'),[['b','healthy']]);
  assert.deepEqual(turn(i,3,'b',5).removed,[]);
});

test('PauseMidRoundStopsRemainingRows',t=>{
  const {db,index:i}=fixture(t,config({profiles:[profile('a',{skewLimit:1}),profile('b')]}));
  status(add(i,'a',[row('bad',2,'unsupported'),row('waiting',3)]),'reserved');
  const round=turn(i,0,'a',5);
  assert.deepEqual(round.removed,['bad']);
  assert.equal(round.paused,true);
  assert.equal(byId(db,'waiting')[0].state,'open');
});

test('FaultNoticeHasIndependentNamespaceFromOrdinary',t=>{
  const {db,index:i}=fixture(t);
  status(add(i,'a',[row('one',2,'unreadable-business')]),'reserved');
  db.prepare("INSERT INTO w4r_notice VALUES('a','one','ordinary')").run();
  assert.deepEqual(turn(i,0,'a',5).removed,['one']);
  assert.deepEqual(result(db,'fault'),[['a','one']]);
  assert.deepEqual(result(db,'ordinary'),[['a','one']]);
});
