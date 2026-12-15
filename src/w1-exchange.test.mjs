import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';
import { pendingStartBound, W1_EXCHANGE_MS, W1_RETRY_DELAY_MIN_MS, W1_LEGACY_START_POLICY, W1_PENDING_START_POLICY } from './w1-exchange-ledger.mjs';

const subject='local-principal',worker='dot',start=Date.parse('2026-12-14T00:00:00Z');
const finish={requestId:'job-a',claimId:'claim-a',epoch:1,worker,subject,connectionId:'conn-1'};

function fixture(t) {
  const root=mkdtempSync(path.join(os.homedir(),'.tmp','dalan-w1-exchange-'));
  let now=start;
  const store=new Store(path.join(root,'store.db'),{now:()=>now});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  return {store,x:store.w1Exchanges,advance:ms=>{now+=ms;}};
}

test('one finish opens one exchange and a replayed finish reads the same row',t=>{
  const {x,advance}=fixture(t);
  const first=x.open(finish);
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
