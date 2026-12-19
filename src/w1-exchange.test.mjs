import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { pendingStartBound, W1_EXCHANGE_MS, W1_RETRY_DELAY_MIN_MS, W1_LEGACY_START_POLICY, W1_PENDING_START_POLICY } from './w1-exchange-ledger.mjs';
import { createW1ExchangeFixture } from './w1-exchange.mjs';

const subject='local-principal',worker='dot',start=Date.parse('2026-12-14T00:00:00Z');
const finish={requestId:'job-a',claimId:'claim-a',epoch:1,worker,subject,connectionId:'conn-1'};

function fixture(t) {
  const root=mkdtempSync(path.join(os.homedir(),'.tmp','dalan-w1-exchange-'));
  let now=start;
  const store=new Store(path.join(root,'store.db'),{now:()=>now});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  return {store,x:store.w1Exchanges,advance:ms=>{now+=ms;}};
}

// A queued job of this store and the W1 domain key Store.w1DomainOf gives it (an exchange's recorded profile).
function queue(store,id,{protocol=false}={}) {
  const p={schema_version:1,request_id:id,brief:'W1 exchange domain fixture',inputs:[],scope_paths:[],
    execution_scope:'read-only',expected_output:'evidence',
    ...(protocol?{protocol:{profile:'job-v0',source:'source',scope:'scope',policy:'policy',destination:'owner',
      retain_until_ms:start+86_400_000}}:{})};
  store.submit(p,{mode:'none'},null,'owner',false,null,'normal',null,p,null,worker,'worker');
  return store.w1DomainOf(store.db.prepare('SELECT * FROM assignments WHERE request_id=?').get(id)).key;
}

test('one finish opens one exchange and a replayed finish reads the same row',t=>{
  const {store,x,advance}=fixture(t);
  const profile=queue(store,'job-b');
  const first=x.open({...finish,profile});
  assert.equal(Date.parse(first.ends_at)-Date.parse(first.opened_at),W1_EXCHANGE_MS);
  assert.equal(first.ready_at,first.opened_at);
  assert.ok(x.mayGrant(first));
  assert.ok(x.dispose(first.finish_key,'granted','job-b'));
  advance(10_000);
  const replay=x.open(finish);
  assert.equal(replay.opened_at,first.opened_at);
  assert.equal(replay.disposition,'granted');
  assert.equal(replay.taken_request_id,'job-b');
  assert.equal(x.mayGrant(replay),false);
  assert.equal(x.dispose(first.finish_key,'expired'),false,'a disposition is written once');
  assert.equal(x.db.prepare('SELECT COUNT(*) n FROM w1_exchanges').get().n,1);
  assert.equal(x.viewFor('job-a').disposition,'granted');
});

test('a job-local failure retry is refused before 30 s and allowed in [30 s, 120 s)',t=>{
  const {x,advance}=fixture(t);
  const row=x.open({...finish,jobLocalFailure:true});
  assert.equal(Date.parse(row.ready_at)-Date.parse(row.opened_at),W1_RETRY_DELAY_MIN_MS);
  assert.equal(x.mayGrant(row),false);
  advance(W1_RETRY_DELAY_MIN_MS-1);
  assert.equal(x.mayGrant(row),false);
  // W1-16: the lower edge is read on the Store clock that stamped ready_at (the fixture clock is a day behind the host clock).
  assert.equal(x.beforeReady(row),true);
  advance(1);
  assert.equal(x.mayGrant(row),true);
  assert.equal(x.beforeReady(row),false);
  advance(W1_EXCHANGE_MS-W1_RETRY_DELAY_MIN_MS-1);
  assert.equal(x.mayGrant(row),true);
  advance(1);
  assert.equal(x.mayGrant(row),false);
});

test('after 120 s the sweep writes expired; a departed worker is departed and nothing grants',t=>{
  const {x,advance}=fixture(t);
  const gone=x.open({...finish,requestId:'job-g',connectionId:'conn-gone'});
  const late=x.open({...finish,requestId:'job-l',connectionId:'conn-1'});
  x.sweep(id=>id!=='conn-gone');
  assert.equal(x.get(gone.finish_key).disposition,'departed');
  assert.equal(x.get(late.finish_key).disposition,null);
  assert.equal(x.mayGrant(x.get(gone.finish_key)),false);
  advance(W1_EXCHANGE_MS);
  x.sweep(()=>true);
  assert.equal(x.get(late.finish_key).disposition,'expired');
  assert.equal(x.openFor(worker,subject,'conn-1'),undefined);
});

test('typed zeros for no work, a held allocator and a stop are stored as given',t=>{
  const {x}=fixture(t);
  for(const [id,zero] of [['z1','no_matching_work'],['z2','held'],['z3','stopped']]) {
    const row=x.open({...finish,requestId:id});
    x.dispose(row.finish_key,zero);
    assert.deepEqual(x.view(x.get(row.finish_key)).disposition,zero);
  }
  assert.throws(()=>x.dispose('z1','granted_elsewhere'));
});

test('pending-start is clamped to the earlier job, grant and run bound and records its policy',()=>{
  const base={worker,legacyBoundMs:1_200_000,atMs:start};
  assert.deepEqual(pendingStartBound(base),{bound_ms:1_200_000,policy:W1_LEGACY_START_POLICY});
  const clamped=pendingStartBound({...base,jobDeadlineMs:start+500_000,leaseDeadlineMs:start+90_000,runCapMs:start+300_000});
  assert.equal(clamped.bound_ms,90_000);
  assert.equal(pendingStartBound({...base,runCapMs:start+20_000}).bound_ms,20_000);
  assert.equal(pendingStartBound({...base,jobDeadlineMs:start-1}).bound_ms,0);
  // R3: a route record's pending_start_ms qualifies the route; it is never above the 90 s ceiling.
  const fast=pendingStartBound({...base,routePendingStartMs:200_000});
  assert.equal(fast.bound_ms,W1_PENDING_START_POLICY.ceiling_ms);
  assert.equal(fast.policy,'qualified:'+worker);
  assert.equal(pendingStartBound({...base,routePendingStartMs:45_000}).bound_ms,45_000);
  assert.equal(pendingStartBound({...base,routePendingStartMs:45_000,leaseDeadlineMs:start+10_000}).bound_ms,10_000);
});

test('R-042: a protocol job taken in its own protocol profile is granted',t=>{
  const {store,x}=fixture(t);
  const profile=queue(store,'job-p',{protocol:true});
  assert.notEqual(profile,queue(store,'job-o'),'the protocol mark splits the profile');
  const row=x.open({...finish,profile});
  assert.equal(x.domainOf('job-p'),profile);
  assert.equal(x.dispose(row.finish_key,'granted','job-p'),true);
  assert.equal(x.get(row.finish_key).disposition,'granted');
  assert.equal(x.get(row.finish_key).taken_request_id,'job-p');
});

test('R-043: a grant in another domain leaves the exchange open for its own domain',t=>{
  const {store,x}=fixture(t);
  const profile=queue(store,'job-p',{protocol:true});
  queue(store,'job-o');
  const row=x.open({...finish,profile});
  assert.equal(x.dispose(row.finish_key,'granted','job-o'),false);
  assert.equal(x.dispose(row.finish_key,'granted','job-missing'),false);
  assert.equal(x.get(row.finish_key).disposition,null,'not closed as no_matching_work');
  assert.equal(x.get(row.finish_key).taken_request_id,null);
  assert.equal(x.mayGrant(x.get(row.finish_key)),true);
  assert.equal(x.dispose(row.finish_key,'granted','job-p'),true);
  assert.equal(x.get(row.finish_key).taken_request_id,'job-p');
});

// Local ledger fixtures use a deliberately inert persisted order/child relationship.
function markOrderChild(store,id) {
  store.db.prepare(`INSERT INTO policy_work_orders
    (work_order_id,request_id,intent_digest,owner_hash,payload,options,routing,approvals,created_at,priority,state,child_request_id)
    VALUES(?,?,?,?,'{}','{}','{}','{}',?,'normal','acquired',?)`)
    .run('fixture-order-'+id,id,'fixture-intent','fixture-owner',new Date(start).toISOString(),id);
}

test('the ledger refuses a take across ordinary and work-order domains',t=>{
  const {store,x}=fixture(t);
  const ordinary=queue(store,'job-ordinary');
  queue(store,'job-order-child');
  markOrderChild(store,'job-order-child');
  const execution=store.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get('job-order-child').execution;
  const pull=store.w1PullDomain(worker,execution);
  assert.notEqual(ordinary,pull);
  const regularExchange=x.open({...finish,profile:ordinary});
  assert.equal(x.dispose(regularExchange.finish_key,'granted','job-order-child'),false);
  assert.equal(x.get(regularExchange.finish_key).disposition,null);
  assert.equal(x.get(regularExchange.finish_key).taken_request_id,null);
  const pullExchange=x.open({...finish,requestId:'from-order',profile:pull});
  assert.equal(x.dispose(pullExchange.finish_key,'granted','job-ordinary'),false);
  assert.equal(x.get(pullExchange.finish_key).disposition,null);
  assert.equal(x.domainOf('job-order-child'),pull);
  assert.equal(x.dispose(pullExchange.finish_key,'granted','job-order-child'),true);
  assert.equal(x.get(pullExchange.finish_key).taken_request_id,'job-order-child');
});

test('an unknown taken job records no exchange grant',t=>{
  const {store,x}=fixture(t);
  const profile=queue(store,'job-known');
  const row=x.open({...finish,profile});
  assert.equal(x.domainOf('job-unknown'),null);
  assert.equal(x.dispose(row.finish_key,'granted','job-unknown'),false);
  assert.equal(x.get(row.finish_key).disposition,null);
  assert.equal(x.get(row.finish_key).taken_request_id,null);
});

test('R-044: a grant without a recorded profile or a taken job is not recorded as granted',t=>{
  const {store,x}=fixture(t);
  const profile=queue(store,'job-b');
  const bare=x.open({...finish,requestId:'job-bare'});
  assert.equal(bare.profile,'');
  assert.equal(x.dispose(bare.finish_key,'granted','job-b'),true);
  assert.equal(x.get(bare.finish_key).disposition,'no_matching_work');
  assert.equal(x.get(bare.finish_key).taken_request_id,null);
  const unnamed=x.open({...finish,requestId:'job-unnamed',profile});
  assert.equal(x.dispose(unnamed.finish_key,'granted'),true);
  assert.equal(x.get(unnamed.finish_key).disposition,'no_matching_work');
  assert.equal(x.get(unnamed.finish_key).taken_request_id,null);
});

// The disabled in-process W1 exchange fixture (src/w1-exchange.mjs) over a stub allocation interface and clock.
const w1Seat={id:'fixture-x1',epoch:1,seat:'fixture-seat',tenant:'fixture-t',profile:'fixture-p',actor:'fixture-a'};
function exchangeFixture() {
  const clock={now:0};
  const allocate={
    observe:()=>({configGeneration:1,releases:[{...w1Seat,exchanged:false}]}),
    acquire:()=>({status:'granted',grant:'fixture-grant'}),
    resume:()=>({status:'resumed'}),
  };
  const time={
    window:(from,to)=>({status:clock.now<from?'early':clock.now<to?'within':'ended'}),
    newWork:()=>({status:'select-again'}),
  };
  const f=createW1ExchangeFixture({enabled:true,allocate,time});
  const accepted={...w1Seat,issuer:'fixture-w5',receiptId:'fixture-r1',realm:'fixture-realm',acceptedAt:0};
  const fact={tenant:w1Seat.tenant,profile:w1Seat.profile,seat:w1Seat.seat,actor:w1Seat.actor,
    authorized:true,qualified:true,configGeneration:1};
  const ask=(over={})=>({receiptId:'fixture-r1',fact:{...fact,...over},fixtureExecutor:true,fixtureWaiter:true,freshIntent:true});
  return {f,clock,accepted,ask};
}

test('R-050: a stored take is a live grant only inside the window and while continuity holds',()=>{
  const {f,clock,accepted,ask}=exchangeFixture();
  assert.equal(f.offer(accepted).status,'offered');
  clock.now=10;
  const first=f.attempt(ask());
  assert.equal(first.status,'exchanged');
  assert.equal(f.attempt(ask()).status,'exchanged');
  const lost=f.attempt(ask({authorized:false}));
  assert.equal(lost.status,'replayed');
  assert.equal(lost.zero,'replayed');
  assert.equal(lost.live,false);
  assert.equal(lost.reason,'continuity-changed');
  assert.deepEqual(lost.take,first.take);
  clock.now=W1_EXCHANGE_MS;
  const late=f.attempt(ask());
  assert.equal(late.status,'replayed');
  assert.equal(late.reason,'window-ended');
  assert.deepEqual(late.take,first.take);
  assert.equal(f.attempt(ask({actor:'fixture-other'})).zero,'continuity_unverified');
});

test('R-051: offer() refusals carry a typed zero like attempt() refusals',()=>{
  const {f,accepted}=exchangeFixture();
  const bad=f.offer({...accepted,issuer:'fixture-other'});
  assert.equal(bad.status,'unverified');
  assert.equal(bad.zero,'unverified');
  const unreleased=f.offer({...accepted,id:'fixture-x2'});
  assert.equal(unreleased.status,'unreleased');
  assert.equal(unreleased.zero,'unreleased');
  assert.equal(f.offer(accepted).status,'offered');
  assert.equal(f.offer(accepted).zero,undefined);
  assert.equal(f.offer({...accepted,acceptedAt:5}).zero,'unverified');
  assert.equal(f.offer({...accepted,receiptId:'fixture-r2'}).zero,'unverified');
});
