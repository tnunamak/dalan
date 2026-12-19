import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';

test('transport acceptance does not acknowledge; only exact owner receipt survives a lost reply and restart',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'dalan-legacy-ack-'));
  const db=join(dir,'bridge.db'),id='fixture_legacy_ack';
  const thread='11111111-2222-4333-8444-555555555555',environment='fixture-environment',owner='fixture-owner';
  let store=new Store(db);
  try {
    const assignment={schema_version:1,request_id:id,brief:'Inert fixture.',inputs:[],expected_output:'Fixture result',execution_scope:'read-only'};
    store.submit(assignment,{mode:'t3',threadId:thread},environment,owner);
    const claim=store.claim(id,'fixture');
    const report=store.finish(id,claim.claim_id,'completed','Fixture summary','Fixture report');
    const event=store.get(id).result_delivery.event_id;
    const attempted=store.startAttempt(event,null);
    assert.ok(attempted);
    store.finishAttempt(event,attempted.attempt_id,'delivered');
    assert.equal(store.get(id).result_delivery.acknowledgment,'not_observed');
    store.settlement.drain();store.db.close();store=new Store(db);
    const full={eventId:event,receiptId:report.receipt_id,threadId:thread,environmentId:environment};
    for(const wrong of [{eventId:'different-event'},{receiptId:'different-receipt'},{threadId:'other-thread'},{environmentId:'other-environment'}])
      assert.throws(()=>store.ackLegacyResult(id,owner,{...full,...wrong}),/result delivery not available/);
    assert.throws(()=>store.ackLegacyResult(id,'different-owner',full),/invalid owner capability/);
    assert.equal(store.get(id).result_delivery.acknowledgment,'not_observed');
    const first=store.ackLegacyResult(id,owner,full);
    store.settlement.drain();store.db.close();store=new Store(db);
    assert.deepEqual(store.ackLegacyResult(id,owner,full),first);
    const status=store.get(id).result_delivery;
    assert.equal(status.event_id,event);
    assert.equal(status.delivery_state,'delivered');
    assert.equal(status.acknowledgment,'acknowledged');
    assert.equal(status.acknowledged_at,first.acknowledged_at);
    assert.equal(store.get(id).delivery.filter(d=>d.id===event).length,1);
  } finally {store.db.close();await rm(dir,{recursive:true,force:true});}
});
