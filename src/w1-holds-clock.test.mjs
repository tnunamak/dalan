import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';

const subject='local-principal',worker='dot',claimant='w1-holds';
const start=Date.parse('2026-12-14T00:00:00Z');
const MIN=60_000;

function fixture(t,ids) {
  const root=mkdtempSync(path.join(os.homedir(),'.tmp','dalan-w1-holds-'));
  let now=start;
  const store=new Store(path.join(root,'store.db'),{now:()=>now});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  for(const request_id of ids) store.submit({schema_version:1,request_id,brief:'Hold fixture.',inputs:[],expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const claim=id=>store.claim(id,claimant,subject,8,null,worker,`acq-${id}`,60_000);
  const capability=id=>store.db.prepare('SELECT execution FROM assignments WHERE request_id=?').get(id).execution??'none';
  return {store,claim,capability,set:v=>{now=v;},advance:ms=>{now+=ms;},at:()=>now};
}
const hold=(store,over={})=>store.recordAllocatorHold({pool:worker,realm:worker,capability:'none',issuer:'provider-observer',authority:'auth-1',
  until:new Date(store.nowMs()+300_000).toISOString(),provenance:'verified',...over});
const refusal=fn=>{try{fn();}catch(e){return JSON.parse(e.message);}return null;};

test('a verified 300 s hold still refuses an ordinary claim at +130 s after a 120 s exchange expires',t=>{
  const {store,claim,capability,advance}=fixture(t,['a1','a2']);
  const cap=capability('a1');
  const h=store.recordAllocatorHold({pool:worker,realm:worker,capability:cap,issuer:'provider-observer',authority:'auth-1',until:new Date(store.nowMs()+300_000).toISOString()});
  const exchangeExpires=store.nowMs()+120_000;
  advance(130_000);
  assert.ok(store.nowMs()>exchangeExpires);
  assert.equal(refusal(()=>claim('a1')).error,'allocator_hold');
  assert.equal(refusal(()=>store.assertNoAllocatorHold(worker,worker,cap,'handoff')).error,'allocator_hold');
  advance(171_000);
  assert.equal(claim('a1').request_id,'a1','the hold ends at its own cutoff');
  assert.equal(store.allocatorHold(h.id).cleared_at,null);
});

test('a hold on realm A never refuses realm B',t=>{
  const {store,claim,capability}=fixture(t,['b1']);
  hold(store,{realm:'realm-a',capability:capability('b1')});
  assert.equal(claim('b1').request_id,'b1');
  assert.equal(store.allocatorHoldFor(worker,'realm-b',capability('b1')),null);
  assert.ok(store.allocatorHoldFor(worker,'realm-a',capability('b1')));
});

test('only the issuer under the same authority clears a hold; maintenance never expires it early',t=>{
  const {store,claim,capability,advance}=fixture(t,['c1']);
  const h=hold(store,{capability:capability('c1')});
  for(const who of [{issuer:'other',authority:'auth-1'},{issuer:'provider-observer',authority:'auth-2'},{}])
    assert.equal(refusal(()=>store.clearAllocatorHold(h.id,who)).error,'allocator_hold_clear_refused');
  advance(299_000);
  assert.deepEqual(store.expireAllocatorHolds(),[]);
  assert.equal(refusal(()=>claim('c1')).error,'allocator_hold');
  advance(2_000);
  assert.deepEqual(store.expireAllocatorHolds(),[h.id]);
  assert.ok(store.allocatorHold(h.id).expired_at);
  const d=hold(store,{capability:capability('c1')});
  assert.equal(store.clearAllocatorHold(d.id,{issuer:'provider-observer',authority:'auth-1'}).cleared_by,'provider-observer/auth-1');
  assert.equal(claim('c1').request_id,'c1');
});

test('an unknown-provenance hold suppresses exchange only, and status lists holds',t=>{
  const {store,claim,capability}=fixture(t,['d1']);
  const cap=capability('d1');
  hold(store,{capability:cap,provenance:'unknown'});
  assert.equal(refusal(()=>store.assertNoAllocatorHold(worker,worker,cap,'exchange')).error,'allocator_hold');
  assert.equal(claim('d1').request_id,'d1');
  const status=store.status();
  assert.equal(status.allocator_holds.length,1);
  assert.equal(status.clock.state,'trusted');
});

test('a wall clock stepped below the high-water refuses new grants and releases nothing early',t=>{
  const {store,claim,set,advance,at}=fixture(t,['e1','e2']);
  const first=claim('e1');
  const h=hold(store,{realm:'other'});
  advance(10*MIN);
  assert.equal(store.assessClock({write:true}).verified,true);
  const high=at();
  set(high-60*MIN);
  assert.equal(refusal(()=>claim('e2')).error,'clock_unverified');
  assert.equal(store.status().clock.state,'clock_unverified');
  assert.deepEqual(store.sweepStaleLeases(),[]);
  assert.equal(store.db.prepare("SELECT state FROM claims WHERE request_id='e1'").get().state,'active');
  assert.equal(refusal(()=>store.clearAllocatorHold(h.id,{issuer:'provider-observer',authority:'auth-1'})).error,'clock_unverified');
  assert.equal(store.liveAllocatorHolds().length,1,'a hold is not released while the clock is untrusted');
  set(high+MIN);
  assert.equal(claim('e2').request_id,'e2','trusted time back at the high-water clears the state');
  assert.equal(first.request_id,'e1');
});

test('same-boot wall time that falls behind the monotonic clock is unverified',t=>{
  const root=mkdtempSync(path.join(os.homedir(),'.tmp','dalan-w1-holds-'));
  let wall=start,mono=1000;
  const store=new Store(path.join(root,'store.db'),{now:()=>start,wallNow:()=>wall,elapsedNow:()=>mono,bootId:'boot-1'});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  assert.equal(store.assessClock({write:true}).verified,true);
  wall+=1000;mono+=1000;
  assert.equal(store.assessClock({write:true}).verified,true);
  mono+=3_600_000;wall+=60_000;
  assert.equal(store.assessClock().reason,'anchors_disagree');
  wall+=3_600_000;
  assert.equal(store.assessClock().verified,true);
});

// v3 W1.3 "One clock": on a running bridge the W4 authority clock decides trusted time for W1 holds and grants. A restart
// on a new boot whose wall clock jumped past a hold's cutoff is ambiguity, not progress: the bridge's maintenance round
// (server maintain: settlement drain, then expireAllocatorHolds) must not release the hold early or grant new work until
// the W4 clock requalifies.
test('after a restart on a new boot past a hold cutoff, maintenance keeps the hold and refuses grants until W4 requalifies',t=>{
  const root=mkdtempSync(path.join(os.homedir(),'.tmp','dalan-w1-holds-'));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'store.db'), settlement={intervalMs:0,maxDrainAgeMs:1_000_000,maxOldestDueAgeMs:1_000_000};
  const c={wall:start,mono:1_000_000};
  const open=boot=>new Store(file,{now:()=>c.wall,wallNow:()=>c.wall,elapsedNow:()=>c.mono,bootId:boot,settlement});
  const maintain=s=>{s.settlement.drain();return s.expireAllocatorHolds();};
  let store=open('boot-a');
  assert.equal(store.settlement.drain().status,'verified');
  for(const request_id of ['r1','r2']) store.submit({schema_version:1,request_id,brief:'Hold fixture.',inputs:[],expected_output:'Result',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const cap=store.db.prepare("SELECT execution FROM assignments WHERE request_id='r1'").get().execution??'none';
  const h=hold(store,{capability:cap});
  store.db.close();
  // The host was off for ten minutes; the new boot's wall clock reads well past the 300 s cutoff.
  c.wall+=10*MIN; c.mono=5_000;
  store=open('boot-b');
  t.after(()=>{try{store.db.close();}catch{}});
  assert.deepEqual(maintain(store),[],'no hold is expired while the authority clock is unverified');
  assert.equal(store.allocatorHold(h.id).expired_at,null);
  assert.equal(store.status().clock.state,'clock_unverified');
  assert.equal(refusal(()=>store.assertTrustedClock()).error,'clock_unverified');
  // Wall and elapsed time agree for the requalify window; the overdue cohort drains, then the hold ends at its own cutoff.
  for(let i=0;i<8;i++){c.wall+=20_000;c.mono+=20_000;maintain(store);}
  assert.equal(store.status().clock.state,'trusted');
  assert.ok(store.allocatorHold(h.id).expired_at,'the hold ends once trusted time proves its cutoff passed');
});
