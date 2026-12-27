import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Store} from './store.mjs';
import {assertExpiredGrantRefused} from './test-support/grant-lease-oracle.mjs';

for(const swept of [false,true])test(`old grant refused after deadline, sweep first=${swept}`,t=>{
  let now=Date.parse('2026-12-26T12:00:00Z');
  const store=new Store(':memory:',{now:()=>now});
  t.after(()=>store.db.close());
  const id='fixture_expiry';
  store.submit({schema_version:1,request_id:id,brief:'Lease timing fixture',inputs:[],expected_output:'refused',execution_scope:'read-only'},{mode:'none'},null,'owner');
  const grant=store.claim(id,'holder','local-principal',8,null,'dot','fixture-holder',120);
  const deadline=store.get(id).claim.lease_expires_at;now=Date.parse(deadline)+1;
  if(swept)assert.deepEqual(store.sweepStaleLeases(),[id]);
  const row=()=>store.db.prepare('SELECT * FROM claims WHERE request_id=?').get(id);
  let error;
  try {store.progress(id,grant.claim_id,'must be refused','local-principal',false,'dot');}catch(e){error=e.message;}
  const check={id,claimId:grant.claim_id,epoch:grant.epoch,deadline,row:row()};
  assertExpiredGrantRefused({error},check);
  if(swept){assert.equal(error,'invalid claim');assert.throws(()=>assert.match(error,/lease_expired/),'old assertion falsely red after sweep');}
  else assert.equal(JSON.parse(error).error,'lease_expired');
  assert.equal(store.db.prepare('SELECT count(*) n FROM progress WHERE request_id=? AND note=?').get(id,'must be refused').n,0);
  assert.throws(()=>assertExpiredGrantRefused({ok:true},check),'accepted grant must fail the oracle');
  assert.throws(()=>assertExpiredGrantRefused({error:'unrelated failure'},check),'unrelated error must fail the oracle');
  assert.throws(()=>assertExpiredGrantRefused({error:'invalid claim'},{...check,row:{...row(),state:'active'}}),'unexplained generic error must fail oracle');
  const successor=store.claim(id,'successor','local-principal',8,null,'dot','fixture-successor',100);
  assert.equal(successor.epoch,2);
  assert.equal(row().lease_ms,100);
});
