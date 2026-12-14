import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { createProtocolOwnerWaiters, materializeProtocolWaiters } from '../src/protocol-owner-waiters.mjs';

// v3 Amendment 3 item 4: no route receives a pending verification promise. A protocol owner's
// terminal waiter is woken by the finish only once the job's owner check has settled.
test('a protocol terminal waiter wakes only after the checked job settles its check',()=>{
  const store=new Store(':memory:',{now:()=>1800000000000});
  try {
    const id='protocol-checked-finish';
    const p={schema_version:1,request_id:id,brief:'held finish',inputs:[],execution_scope:'read-only',expected_output:'none',
      protocol:{profile:'job-v0',source:'s',scope:'scope',policy:'p',destination:'owner-inbox',retain_until_ms:1800000010000}};
    store.submit(p,{mode:'none'},null,'owner',false,null,'normal',null,p,null,'dot','worker');
    const waiters=createProtocolOwnerWaiters(store);
    waiters.register(id,'owner',{key:'wait',revision:1,waiter:'w',predicate:'terminal',afterSeq:0,expiresAt:1800000009000});
    const report='report_00000000-0000-4000-8000-000000000001';
    // Only the check obligation matters to this seam; its report rows are not built here.
    store.db.exec('PRAGMA foreign_keys=OFF');
    store.transaction(()=>{
      store.db.prepare('INSERT INTO delegated_results(report_id,request_id,fields) VALUES(?,?,?)').run(report,id,'{}');
      store.db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,receipt,created_at,updated_at)
        VALUES(?,?,'verification','open',?,NULL,?,?)`).run(report,id,report+':verification',store.stamp(),store.stamp());
      store.protocolEventInTransaction(id,'finished',{receipt_id:report,outcome:'completed'});
    });
    assert.deepEqual(waiters.inbox(id,'owner','w').deliveries,[],'finish wakes nobody while the check is open');
    store.transaction(()=>store.db.prepare("UPDATE delegated_result_obligations SET state='done' WHERE operation_id=?").run(report+':verification'));
    store.transaction(()=>materializeProtocolWaiters(store,id));
    const [delivery]=waiters.inbox(id,'owner','w').deliveries;
    assert.ok(delivery,'the held finish is delivered after the check settles');
    assert.equal(delivery.event,`${id}:${store.protocolFacts(id).find(e=>e.type==='finished').seq}`);
  } finally { store.db.close(); }
});
