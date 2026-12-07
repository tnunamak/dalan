import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';

test('result delivery identity survives reopen and never invents an attempt or explicit acknowledgment',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'dalan-result-delivery-fixture-'));
  const db=join(dir,'data.db'),id='fixture_result_delivery';
  let store=new Store(db,{resumeIdleMs:0});
  try {
    store.submit({schema_version:1,request_id:id,brief:'Read an inert fixture.',inputs:[],expected_output:'Fixture result',execution_scope:'read-only'},
      {mode:'none'},null,'fixture-owner');
    const {claim_id}=store.claim(id,'fixture-worker');
    const report=store.finish(id,claim_id,'completed','Fixture summary','Fixture result');
    const first=store.get(id);
    assert.equal(first.result_delivery.report_receipt_id,report.receipt_id);
    assert.equal(first.result_delivery.event_id,first.delivery.find(({kind})=>kind==='wait').id);
    assert.equal(first.result_delivery.attempt_state,'not_attempted');
    assert.equal(first.result_delivery.acknowledgment,'not_observed');
    store.db.close();store=new Store(db,{resumeIdleMs:0});
    assert.deepEqual(store.get(id).result_delivery,first.result_delivery);
    // Model an unrecoverable or expired notification that never started.
    store.db.prepare("UPDATE notifications SET state='suppressed',last_error='assignment expired' WHERE id=?").run(first.result_delivery.event_id);
    const suppressed=store.get(id).result_delivery;
    assert.equal(suppressed.event_id,first.result_delivery.event_id);
    assert.equal(suppressed.attempt_state,'not_attempted');
    assert.equal(suppressed.delivery_state,'suppressed');
    assert.equal(suppressed.acknowledgment,'not_observed');
  } finally {
    store.db.close();await rm(dir,{recursive:true,force:true});
  }
});
