import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {LEGACY_PROFILE} from '../src/workers.mjs';
import {currentTransportSession,endTransportSession,grantTransportSession,issueTransportSession} from '../src/transport-sessions.mjs';

const worker='dot', subject='local-principal', claimant='route-fixture';
const conn='fixture-installed-connection', replacement='fixture-replacement-connection';
function setup(t,{fixture,paired=true,live=true,simulateExact=false}={}) {
  t.mock.method(Date,'now',()=>Date.parse('2026-12-15T00:00:00Z'));
  const oldW1=process.env.DALAN_W1_LIVE;
  if(live)process.env.DALAN_W1_LIVE='1';
  else delete process.env.DALAN_W1_LIVE;
  t.after(()=>{if(oldW1===undefined)delete process.env.DALAN_W1_LIVE;else process.env.DALAN_W1_LIVE=oldW1;});
  const connections=new Set([conn,replacement]);
  const store=new Store(':memory:',{capacity:8,...(paired?{connectionIsLive:cid=>connections.has(cid),destinationProfile:()=>LEGACY_PROFILE}:{}),
    ...(fixture?{w1QualifiedReservationWidth:fixture}:{}),settlement:{intervalMs:0}});
  t.after(()=>store.db.close());
  const principal={worker,subject,builtin:true,connection_id:conn};
  const session=issueTransportSession(store.db,principal);
  let simulatedInstallation=simulateExact;
  if(simulateExact) {
    // Synthetic positive for the existing settlement/replay machinery only.
    // No fixture authorizer exists in server startup or the production Store.
    const original=store.routeReservation.bind(store);
    t.mock.method(store,'routeReservation',(w,s,c)=>{
      const reservation=original(w,s,c);
      if(!simulatedInstallation||w!==worker||s!==subject||c!==conn||
         reservation.source!=='unqualified_installation'||!reservation.transport_observed||
         currentTransportSession()!==session)return reservation;
      return {...reservation,width:store.routeWidths().find(row=>row.worker===worker).width,source:'fixture_exact_installation'};
    });
  }
  const owner=(width,generation)=>store.setRouteWidth(worker,width,{expectedGeneration:generation,actor:'operator',evidence:'inert observed capacity fixture'});
  owner(3,0);
  for(let i=1;i<=7;i++)store.submit({schema_version:1,request_id:'route_fixture_'+i,brief:'Fixture',inputs:[],
    expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const batch=(id,callback,cid=conn,next=3)=>store.claimBatch({next,available:next,worker,subject,claimant,connectionId:cid,acquisitionId:id,leaseMs:60_000},callback);
  const grant=(id,aid,mode,cid=conn,handoff=null)=>store.claim(id,claimant,subject,8,null,worker,aid,60_000,null,cid,mode,null,null,null,null,handoff);
  const run=fn=>grantTransportSession.run(session,fn);
  return {store,session,principal,owner,batch,grant,run,connections,loseQualification:()=>{simulatedInstallation=false;}};
}

test('the owner record does not give an unbound worker width and default only limits one poll',async t=>{
  const f=setup(t,{paired:false});
  const next=()=>f.store.reservationWidth(worker,subject,null);
  assert.equal(next(),1);
  const result=await f.batch('unbound',(id,aid,mode)=>f.grant(id,aid,mode,null),null);
  assert.equal(result.claims.length,1);
  assert.deepEqual(result.acquisition_receipt.slots.map(s=>s.reason??'grant'),['grant','reservation_width','reservation_width']);
  assert.equal(result.acquisition_receipt.route_width.width,1);
  const nextPoll=await f.batch('next-unbound',(id,aid,mode)=>f.grant(id,aid,mode,null),null);
  assert.equal(nextPoll.claims.length,1);
});

test('synthetically qualified exact installation grants width; replay survives loss of qualification',async t=>{
  const f=setup(t,{simulateExact:true});
  assert.equal(f.run(()=>f.store.reservationWidth(worker,subject,conn)),3);
  const result=await f.run(()=>f.batch('qualified',(id,aid,mode)=>f.grant(id,aid,mode)));
  assert.deepEqual(result.claims.map(c=>c.request_id),['route_fixture_1','route_fixture_2','route_fixture_3']);
  assert.deepEqual(result.acquisition_receipt.route_width,{width:3,source:'fixture_exact_installation',generation:1,binding:'live_connection',transport_session:'observed'});
  assert.ok(!JSON.stringify(result.acquisition_receipt).includes(f.session));
  f.loseQualification();
  const replay=await f.run(()=>f.batch('qualified',(id,aid,mode)=>{assert.equal(mode,'retry');return f.grant(id,aid,mode);}));
  assert.deepEqual(replay.acquisition_receipt,result.acquisition_receipt);
  assert.deepEqual(replay.claims.map(c=>c.claim_id),result.claims.map(c=>c.claim_id));
  const after=await f.run(()=>f.batch('after-removal',(id,aid,mode)=>f.grant(id,aid,mode)));
  assert.equal(after.claims.length,1);
  const recorded=f.store.routeWidths().find(row=>row.worker===worker);
  assert.equal(recorded.recorded_width,3);
  assert.equal(recorded.effective_width,1);
  assert.equal(recorded.installation_qualification,'unqualified');
});

test('removing width after preflight starts cannot commit the pending extra seat',async t=>{
  const f=setup(t,{simulateExact:true});
  let discovered=0;
  const result=await f.run(()=>f.batch('revoked-width',async(id,aid,mode)=>{
    if(++discovered===2){await Promise.resolve();f.owner(null,1);}
    return f.grant(id,aid,mode);
  }));
  assert.equal(discovered,2);
  assert.deepEqual(result.claims.map(c=>c.request_id),['route_fixture_1']);
  assert.deepEqual(result.acquisition_receipt.slots.map(s=>s.reason??'grant'),['grant','route_width_changed','route_width_changed']);
  assert.equal(f.store.get('route_fixture_2').status,'queued');
});

test('ending a known executor session stops new extra grants without treating the committed claim as stopped',async t=>{
  const f=setup(t,{simulateExact:true});
  let first;
  const result=await f.run(()=>f.batch('ended-session',async(id,aid,mode)=>{
    if(!first){first=f.grant(id,aid,mode);return first;}
    await Promise.resolve();
    endTransportSession(f.store.db,f.session,f.principal);
    return f.grant(id,aid,mode);
  }));
  assert.equal(first.request_id,'route_fixture_1');
  assert.equal(f.store.get(first.request_id).status,'claimed');
  assert.equal(result.acquisition_receipt.slots[1].reason,'route_width_changed');
  assert.equal(f.store.get('route_fixture_2').status,'queued');
});

test('finish handoff rechecks the exact reservation in the claim transaction',t=>{
  const f=setup(t,{simulateExact:true});
  const ticket=f.run(()=>f.store.routeReservation?.(worker,subject,conn)??{width:3});
  const grant=(id,slot,cid=conn)=>f.grant(id,'route-handoff-'+slot,null,cid,{ticket,slot});
  f.run(()=>{
    assert.ok(grant('route_fixture_1',0).claim_id);
    assert.throws(()=>grant('route_fixture_2',1,replacement),{code:'route_width_changed'});
    assert.ok(grant('route_fixture_2',1).claim_id);
    f.owner(null,1);
    assert.throws(()=>grant('route_fixture_3',2),{code:'route_width_changed'});
  });
  assert.equal(f.store.get('route_fixture_3').status,'queued');
});

test('the W1-off batch remains unrestricted by the new reservation ticket',async t=>{
  const f=setup(t,{paired:false,live:false});
  const result=await f.batch('not-live',(id,aid,mode)=>f.grant(id,aid,mode,null),null);
  assert.equal(result.claims.length,3);
  assert.equal(result.acquisition_receipt.route_width,undefined);
});


test('a live stateless connection with no installation qualification stays narrow',async t=>{
  const f=setup(t);
  const result=await f.batch('stateless-live',(id,aid,mode)=>f.grant(id,aid,mode));
  assert.equal(result.claims.length,1);
  assert.equal(result.acquisition_receipt.route_width.source,'unqualified_installation');
  assert.equal(result.acquisition_receipt.route_width.transport_session,'unknown');
  assert.ok(f.store.db.prepare('SELECT * FROM claims').all().every(row=>row.transport_session_id===null));
});


test('revoking the live connection suppresses disclosure and seals already committed grants without another fresh grant',async t=>{
  const f=setup(t,{simulateExact:true});
  let called=0;
  await assert.rejects(f.run(()=>f.batch('revoke-connection',async(id,aid,mode)=>{
    if(++called===2){await Promise.resolve();f.connections.delete(conn);}
    return f.grant(id,aid,mode);
  })),error=>error.destination?.error==='connection_not_live');
  assert.equal(f.store.get('route_fixture_1').status,'claimed');
  assert.equal(f.store.get('route_fixture_2').status,'queued');
  const [row]=f.store.db.prepare("SELECT value FROM bridge_state WHERE key LIKE 'claim_batch_v1_%'").all();
  const plan=JSON.parse(row.value);
  assert.equal(plan.settlement.sealed,true);
  assert.equal(plan.settlement.slots[0].status,'granted');
  assert.equal(plan.settlement.slots[1].status,'not_granted');
  assert.equal(plan.settlement.slots[1].reason,'connection_not_live');
});

test('authentication is not route and installation qualification: same-worker connections stay narrow',async t=>{
  const f=setup(t);
  const secondSession=issueTransportSession(f.store.db,{...f.principal,connection_id:replacement});
  const reservation=connection=>f.store.routeReservationView(f.store.routeReservation(worker,subject,connection));
  const bare=reservation(conn);
  assert.equal(bare.width,1);
  assert.equal(bare.source,'unqualified_installation');
  const first=f.run(()=>reservation(conn));
  assert.equal(first.width,1);assert.equal(first.transport_session,'observed');
  const other=grantTransportSession.run(secondSession,()=>reservation(replacement));
  assert.equal(other.width,1);assert.equal(other.source,'unqualified_installation');
  endTransportSession(f.store.db,secondSession,{...f.principal,connection_id:replacement});
  assert.equal(grantTransportSession.run(secondSession,()=>reservation(replacement)).source,'unqualified_session');
  const batch=await f.run(()=>f.batch('live-unqualified',(id,aid,mode)=>f.grant(id,aid,mode)));
  assert.equal(batch.claims.length,1);
  assert.deepEqual(batch.acquisition_receipt.slots.map(s=>s.reason??'grant'),['grant','reservation_width','reservation_width']);
  assert.equal(batch.acquisition_receipt.route_width.source,'unqualified_installation');
});
