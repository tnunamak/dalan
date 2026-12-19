import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Store} from './store.mjs';
import {parseWorkers} from './workers.mjs';
import {issueTransportSession,endTransportSession,grantTransportSession} from './transport-sessions.mjs';
import {withConsumer} from './test-support/fixture-consumer.mjs';

const principal={worker:'dot',subject:'fixture-worker',builtin:true,connection_id:'fixture-install'};
const {worker,subject,connection_id:connection}=principal;
const at=Date.parse('2026-12-15T00:00:00Z');

function fixture(t,{known=true,runCap=true}={}) {
  let elapsed=30_000,live=true;
  const workers=parseWorkers({workers:{dot:{unmediated_effects:false}}},{builtin:true,builtinConnectionIds:()=>[connection]});
  const store=new Store(':memory:',{workers,now:()=>at,elapsedNow:()=>elapsed,suspendNow:known?()=>elapsed:null,bootId:'fixture-boot',destinationProfile:()=>workers,
    limits:{laneCapacity:2,leaseMs:600_000,...(runCap?{workerRunCapMs:{dot:300_000}}:{})}});
  t.after(()=>store.db.close());
  store.connectionIsLive=id=>live&&id===connection;
  const stamp=()=>new Date(store.nowMs());
  const session=issueTransportSession(store.db,principal,stamp());
  for(const request_id of ['fixture-finish','fixture-next','fixture-third']) {
    const payload={schema_version:1,request_id,brief:'Inert fixture',inputs:[],expected_output:'Result',execution_scope:'read-only'};
    store.submit(...withConsumer(Store,[payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,worker,'none'],'owner-digest'));
  }
  const call=(fn,s=session)=>grantTransportSession.run(s,fn);
  const prior=call(()=>store.claim('fixture-finish','fixture',subject,2,null,worker,'fresh-run-cap',600_000,null,connection));
  const held=()=>store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(prior.request_id);
  const close=({outcome='completed',advance=0,sessionId=session}={})=>{
    elapsed+=advance;
    const result=call(()=>store.finish(prior.request_id,prior.claim_id,outcome,'Finished','Inert result',subject,null,worker,null,null,connection));
    assert.equal(result.late,false);
    const row=store.w1Exchanges.open({requestId:prior.request_id,claimId:prior.claim_id,epoch:prior.epoch,worker,subject,connectionId:connection,sessionId,
      profile:store.w1Exchanges.domainOf(prior.request_id),jobLocalFailure:outcome==='failed'});
    return {key:row.finish_key};
  };
  const claim=(x,{s=session,id='fixture-next',conn=connection}={})=>call(()=>store.claim(id,'fixture',subject,2,null,worker,'fixture-exchange-'+id,600_000,null,conn,
    null,null,null,null,x),s);
  return {store,held,call,close,claim,session,advance:ms=>{elapsed+=ms;},depart:()=>endTransportSession(store.db,session,principal,stamp()),revoke:()=>{live=false;}};
}

test('a young exact installed acquisition consumes one released seat atomically',t=>{
  const f=fixture(t),x=f.close({advance:10_000});
  const first=f.claim(x);
  assert.ok(first.claim_id);
  assert.equal(f.store.w1Exchanges.get(x.key).disposition,'granted');
  assert.equal(f.store.w1Exchanges.get(x.key).taken_request_id,first.request_id);
  assert.throws(()=>f.claim(x,{id:'fixture-third'}),/exchange_closed/);
  assert.equal(f.store.get('fixture-third').status,'queued');
});

test('with many queued jobs and no recorded route width, one finish from a verified run grants exactly one seat',t=>{
  // The positive half of the finish-handoff M-086 case: the local bridge fixture cannot present a verified builtin run, so the
  // one-seat grant is proven here, where one is presented (r091-v3-w1-exchange-scope).
  const f=fixture(t),x=f.close({advance:10_000});
  for(let i=0;i<4;i++) {
    const payload={schema_version:1,request_id:'fixture-extra-'+i,brief:'Inert fixture',inputs:[],expected_output:'Result',execution_scope:'read-only'};
    f.store.submit(...withConsumer(Store,[payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,worker,'none'],'owner-digest'));
  }
  const queuedBefore=f.store.db.prepare("SELECT count(*) n FROM assignments WHERE status='queued'").get().n;
  const first=f.claim(x);
  assert.ok(first.claim_id,'the finish grants a seat');
  assert.equal(f.store.w1Exchanges.get(x.key).disposition,'granted');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM claims WHERE request_id<>'fixture-finish'").get().n,1,'exactly one seat was granted');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM assignments WHERE status='queued'").get().n,queuedBefore-1,'every other queued job is untouched');
  assert.throws(()=>f.claim(x,{id:'fixture-third'}),/exchange_closed/);
});

test('a live installation with another session cannot take the exact exchange',t=>{
  const f=fixture(t),x=f.close();
  const s=issueTransportSession(f.store.db,principal,new Date(f.store.nowMs()));
  assert.throws(()=>f.claim(x,{s}),/exchange_scope_mismatch/);
  assert.equal(f.store.w1Exchanges.get(x.key).disposition,null);
  assert.equal(f.store.get('fixture-next').status,'queued');
  assert.ok(f.claim(x).claim_id);
});

test('an executor departing after selection but before commit receives no new seat',async t=>{
  const f=fixture(t),x=f.close();
  await Promise.resolve(); // fixture seam between choosing a candidate and a commit after preflight
  f.depart();
  assert.throws(()=>f.claim(x),/worker_departed/);
  assert.equal(f.store.w1Exchanges.get(x.key).disposition,'departed');
  assert.equal(f.store.get('fixture-next').status,'queued');
  assert.equal(f.store.db.prepare("SELECT count(*) AS n FROM claims WHERE request_id='fixture-next'").get().n,0);
});

test('an old run is not made young by a newly opened 120 s exchange',t=>{
  const f=fixture(t),x=f.close({advance:120_000});
  assert.equal(f.store.w1Exchanges.mayGrant(f.store.w1Exchanges.get(x.key)),true,'ledger window opened just now');
  assert.throws(()=>f.claim(x),/run_window_ended/);
  assert.equal(f.store.w1Exchanges.get(x.key).disposition,'expired');
  assert.equal(f.store.get('fixture-next').status,'queued');
});

test('unknown age cannot grant, but an explicit ordinary claim is unchanged',t=>{
  const f=fixture(t,{known:false}),x=f.close();
  assert.throws(()=>f.claim(x),/run_age_unverified/);
  assert.equal(f.store.w1Exchanges.get(x.key).hold_reason,'run_age_unverified');
  assert.equal(f.store.get('fixture-next').status,'queued');
  assert.ok(f.claim(null).claim_id);
});

test('a failed job cannot use the delayed window early, or beyond its exact run age',t=>{
  const f=fixture(t),x=f.close({outcome:'failed',advance:95_000});
  assert.throws(()=>f.claim(x),/retry_window_not_open/);
  assert.equal(f.store.w1Exchanges.get(x.key).disposition,null);
  f.advance(30_000);
  assert.throws(()=>f.claim(x),/run_window_ended/);
  assert.equal(f.store.get('fixture-next').status,'queued');
});

test('a free different lane does not replace the exact held seat',t=>{
  const f=fixture(t),x=f.close();
  f.store.db.prepare(`INSERT INTO check_jobs(id,request_id,claim_id,check_id,diff_sha256,status,started_at,stop_verified)
    VALUES('fake-check','fixture-finish',?,'test',?,'interrupted',?,0)`)
    .run(f.held().claim_id,'2'.repeat(64),new Date(f.store.nowMs()).toISOString());
  assert.throws(()=>f.claim(x),/released_seat_unverified/);
  assert.equal(f.store.w1Exchanges.get(x.key).disposition,'held');
  assert.equal(f.store.get('fixture-next').status,'queued');
});

test('a recognized MCP session does not create an acquisition start witness on its own',t=>{
  const f=fixture(t,{runCap:false}),x=f.close();
  assert.throws(()=>f.claim(x),/run_age_unverified/);
  assert.equal(f.store.get('fixture-next').status,'queued');
});

test('an ended waiter rolls back a provisional charge before the writer commits',t=>{
  const f=fixture(t),x=f.close(),waiter=new AbortController(), claim=f.store.claimInTransaction.bind(f.store);
  f.store.claimInTransaction=(...args)=>{
    const result=claim(...args);
    waiter.abort();
    return result;
  };
  assert.throws(()=>f.claim({...x,signal:waiter.signal}),/worker_departed/);
  assert.equal(f.store.w1Exchanges.get(x.key).disposition,'departed');
  assert.equal(f.store.get('fixture-next').status,'queued');
  assert.equal(f.store.db.prepare("SELECT count(*) n FROM claims WHERE request_id='fixture-next'").get().n,0);
});

test('losing the connection or restarting does not resurrect exchange authority',t=>{
  const revoked=fixture(t),x=revoked.close();
  revoked.revoke();
  assert.throws(()=>revoked.claim(x),/worker_departed/);
  assert.equal(revoked.store.w1Exchanges.get(x.key).disposition,'departed');
  const restart=fixture(t),y=restart.close();
  restart.store.exchangeIncarnation='fixture-new-incarnation';
  assert.throws(()=>restart.claim(y),/run_age_unverified/);
  assert.equal(restart.store.get('fixture-next').status,'queued');
});
