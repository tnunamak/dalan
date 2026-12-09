import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { LEGACY_PROFILE } from './workers.mjs';

const subject='local-principal',worker='dot',claimant='batch-fixture';
const start=Date.parse('2026-11-27T00:00:00Z');
const options={next:2,available:2,worker,subject,claimant,connectionId:null,acquisitionId:'fixture-batch',leaseMs:60_000};

function fixture(t,ids,config={}) {
  const root=mkdtempSync(path.join(os.tmpdir(),'dalan-batch-'));
  const file=path.join(root,'store.db');
  let now=start;
  const stores=[];
  const open=()=>{
    const store=new Store(file,{now:()=>now,...config});
    stores.push(store);
    return store;
  };
  t.after(()=>{
    for(const store of stores) store.db.close();
    rmSync(root,{recursive:true,force:true});
  });
  const store=open();
  for(const request_id of ids) store.submit({
    schema_version:1,request_id,brief:'Batch acquisition fixture.',inputs:[],
    expected_output:'Result',execution_scope:'read-only',
  },{mode:'none'},null,'owner');
  return {store,open,advance:ms=>{now+=ms;}};
}

const take=(store,opts=options)=>(id,acquisition_id,mode)=>
  store.claim(id,claimant,subject,8,null,worker,acquisition_id,opts.leaseMs,undefined,opts.connectionId,mode);
const impossible=()=>assert.fail('no callback may create more claims');
const noGrant=(slot,reason,request_id)=>({slot,...(request_id?{request_id}:{}),status:'not_granted',reason});

test('substantive progress renews the lease and an exact repeat does not',t=>{
  const a='only_progress_fixture',b='recent_work_fixture';
  const {store,advance}=fixture(t,[a,b]);
  const claim=take(store,{leaseMs:3_600_000});
  const held=claim(a,'idle-work','queued');
  const active=claim(b,'working','queued');
  const deadline=id=>store.get(id).claim.lease_expires_at;
  const original=deadline(a);
  advance(16*60_000);
  store.progress(a,held.claim_id,'First note without work',subject,false,worker);
  const first=deadline(a);
  assert.ok(first>original,'a substantive note must renew the lease');
  advance(43*60_000);
  store.progress(a,held.claim_id,'First note without work',subject,false,worker);
  assert.equal(deadline(a),first,'an exact repeat must not renew the lease');
  store.progress(a,held.claim_id,'Still here',subject,false,worker);
  assert.ok(deadline(a)>first);
  assert.equal(store.get(a).progress.at(-1).note,'Still here');
  assert.equal(store.recordSuccessfulClaimWork(b,held.claim_id,subject,worker),false);
  assert.equal(store.recordSuccessfulClaimWork(b,active.claim_id,subject,worker),true);
  const workDeadline=deadline(b);
  advance(10_000);
  store.progress(b,active.claim_id,'Processing checked input',subject,false,worker);
  assert.ok(deadline(b)>workDeadline);
  advance(51_000);
  store.sweepStaleLeases();
  assert.equal(store.get(a).status,'claimed');
  assert.equal(store.get(b).status,'claimed');
});

test('ordinary fresh claims fill available slots before any lane reports work',async t=>{
  const ids=['uncapped_first_fixture','uncapped_second_fixture','uncapped_third_fixture'];
  const {store}=fixture(t,ids);
  const reply=await store.claimBatch({...options,next:3,available:3,acquisitionId:'uncapped-fixture'},take(store));
  assert.deepEqual(reply.claims.map(x=>x.request_id),ids);
  assert.ok(reply.acquisition_receipt.slots.every(x=>x.status==='granted'));
});

test('batch unstarted cap is transactional and a duplicate cannot consume another slot',async t=>{
  const ids=['capped_first_fixture','capped_second_fixture','capped_third_fixture'];
  // A partial limits object replaces the defaults, so give the lease the default hour explicitly.
  const {store}=fixture(t,ids,{limits:{leaseMs:3600000,laneCapacity:6,maxUnstartedClaims:2}});
  const batch={...options,next:3,available:3,acquisitionId:'cap-fixture'};
  const first=await store.claimBatch(batch,take(store));
  assert.equal(first.claims.length,2);
  assert.equal(first.acquisition_receipt.slots[2].reason,'unstarted_claim_limit');
  const retry=await store.claimBatch(batch,take(store));
  assert.deepEqual(retry.acquisition_receipt,first.acquisition_receipt);
  const pending=first.acquisition_receipt.slots[2].request_id;
  assert.equal(store.get(pending).status,'queued');
  const started=first.claims[0];
  assert.equal(store.recordSuccessfulClaimWork(started.request_id,started.claim_id,subject,worker),true);
  assert.ok(take(store)(pending,'after-start','queued').claim_id);
});

test('an empty batch replays its original zero-grant receipt with capacity now available',async t=>{
  const {store,open}=fixture(t,['batch_zero_fixture']);
  const empty=await store.claimBatch({...options,available:0},impossible);
  assert.deepEqual(empty,{claims:[],retry:false,acquisition_receipt:{
    acquisition_id:options.acquisitionId,slots:[noGrant(0,'capacity_unavailable'),noGrant(1,'capacity_unavailable')],
  }});
  const reopened=open();
  assert.deepEqual(await reopened.claimBatch(options,impossible),{...empty,retry:true});
  assert.equal(reopened.get('batch_zero_fixture').status,'queued');
  await assert.rejects(reopened.claimBatch({...options,next:1},impossible),/parameters changed/);
  const fresh=await reopened.claimBatch({...options,acquisitionId:'new-batch'},take(reopened));
  assert.equal(fresh.claims.length,1);
  assert.deepEqual(fresh.acquisition_receipt.slots[1],noGrant(1,'no_eligible_work'));
});

test('a lost partial reply and concurrent retry recover the original IDs and deadlines',async t=>{
  const firstId='batch_first_fixture',secondId='batch_second_fixture';
  const {store,open,advance}=fixture(t,[firstId,secondId]);
  const grant=take(store);
  const pending=Promise.withResolvers(),hold=Promise.withResolvers();
  const calls=[];
  const first=store.claimBatch(options,async(id,perJob,mode)=>{
    calls.push([id,mode]);
    if(mode==='retry') return grant(id,perJob,mode);
    if(id===firstId) {
      grant(id,perJob,mode);
      pending.resolve();
      await hold.promise;
      throw new Error('the first grant reply was lost');
    }
    assert.fail('a refused initial response stops the issued prefix');
  });
  await pending.promise;
  const initial=store.get(firstId).claim;
  const overlap=store.claimBatch(options,grant);
  advance(500);
  hold.resolve();
  const settled=await first;
  const replayed=await overlap;
  assert.deepEqual(calls,[[firstId,'queued'],[firstId,'retry']]);
  assert.deepEqual(settled.acquisition_receipt.slots,[
    {slot:0,request_id:firstId,status:'granted',claim_id:initial.claim_id,epoch:initial.epoch,lease_expires_at:initial.lease_expires_at},
    noGrant(1,'interrupted',secondId),
  ]);
  assert.equal(settled.claims[0].claim_id,initial.claim_id);
  assert.equal(replayed.claims[0].claim_id,initial.claim_id);
  assert.deepEqual(replayed.acquisition_receipt,settled.acquisition_receipt);
  assert.equal(store.get(firstId).claim.lease_expires_at,initial.lease_expires_at,'replay renewed a lease');
  advance(61_000);
  const reopened=open();
  assert.deepEqual(await reopened.claimBatch(options,impossible),{
    claims:[],retry:true,acquisition_receipt:settled.acquisition_receipt,
  });
  assert.equal(reopened.get(secondId).status,'queued');
});

test('a refusal before the first grant does not stop the remaining planned slots',async t=>{
  const refusedId='batch_refused_fixture',readyId='batch_still_ready_fixture',spareId='batch_never_planned_fixture';
  const {store,open}=fixture(t,[refusedId,readyId,spareId]);
  const grant=take(store);
  const reply=await store.claimBatch(options,async(id,perJob,mode)=>{
    if(id===refusedId) throw new Error('pinned revision moved just before claim');
    return grant(id,perJob,mode);
  });
  assert.deepEqual(reply.claims.map(row=>row.request_id),[readyId]);
  assert.deepEqual(reply.acquisition_receipt.slots[0],noGrant(0,'claim_refused',refusedId));
  assert.equal(reply.acquisition_receipt.slots[1].request_id,readyId);
  assert.equal(reply.acquisition_receipt.slots[1].status,'granted');
  assert.equal(store.get(spareId).status,'queued');
  const reopened=open();
  const replay=await reopened.claimBatch(options,take(reopened));
  assert.deepEqual(replay.acquisition_receipt,reply.acquisition_receipt);
  assert.equal(replay.claims[0].claim_id,reply.claims[0].claim_id);
  assert.equal(reopened.get(refusedId).status,'queued');
  assert.equal(reopened.get(spareId).status,'queued');
});

test('recovery on another bridge handle seals a pending slot before a late grant can commit',async t=>{
  const id='batch_interrupted_fixture';
  const {store,open}=fixture(t,[id]);
  const paused=Promise.withResolvers(),finish=Promise.withResolvers();
  let perJob;
  const first=store.claimBatch(options,async(requestId,acquisitionId,mode)=>{
    perJob=acquisitionId;
    paused.resolve();
    await finish.promise;
    return take(store)(requestId,acquisitionId,mode);
  });
  await paused.promise;
  const reopened=open();
  assert.throws(()=>take(reopened)(id,perJob,undefined),/batch slot is no longer open/);
  const recovered=await reopened.claimBatch(options,impossible);
  assert.deepEqual(recovered.acquisition_receipt.slots,[
    noGrant(0,'interrupted',id),noGrant(1,'no_eligible_work'),
  ]);
  finish.resolve();
  assert.deepEqual(await first,{...recovered,retry:false});
  assert.equal(reopened.get(id).status,'queued');
  assert.equal(reopened.get(id).claim,undefined);
});

test('the original connection is required even when the sealed receipt has no live grant',async t=>{
  const id='batch_connection_fixture';
  let live=true;
  const {store}=fixture(t,[id],{connectionIsLive:()=>live,destinationProfile:()=>LEGACY_PROFILE});
  const connected={...options,connectionId:'fixture-original'};
  const first=await store.claimBatch(connected,take(store,connected));
  const grant=first.claims[0];
  store.finish(id,grant.claim_id,'completed','Done.','Result',subject,null,worker,null,null,connected.connectionId);
  await assert.rejects(store.claimBatch({...connected,connectionId:'fixture-replaced'},impossible),/parameters changed/);
  assert.deepEqual(await store.claimBatch(connected,impossible),{
    claims:[],retry:true,acquisition_receipt:first.acquisition_receipt,
  });
  live=false;
  await assert.rejects(store.claimBatch(connected,impossible),/claimant connection is not live/);
});

test('a lapsed unstarted handoff is listed but never batch-recommended or batch-claimed',async t=>{
  const lapsed='batch_lapsed_handoff',fresh='batch_fresh_handoff';
  const {store}=fixture(t,[lapsed,fresh]);
  store.handoffLapsed=id=>id===lapsed;
  assert.ok(store.listPending(worker).some(row=>row.request_id===lapsed),'explicit individual claim stays possible from the listing');
  assert.deepEqual(store.nextQueued(2,null,worker).next_queued.map(row=>row.request_id),[fresh]);
  assert.deepEqual(store.batchClaimRoom(subject,worker,6,6).ready.map(row=>row.request_id),[fresh]);
  const reply=await store.claimBatch({...options,acquisitionId:'lapsed-handoff-fixture'},take(store));
  assert.deepEqual(reply.claims.map(x=>x.request_id),[fresh]);
  assert.equal(store.get(lapsed).status,'queued');
});
