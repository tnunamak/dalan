import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPullPacing,describePullOffer } from '../src/pull-pacing.mjs';

test('declared capacity replaces advice without exceeding work or service limits',()=>{
  const pacing=createPullPacing({now:()=>0,log(){}});
  const worker={worker:'fixture',subject:'fixture subject'};
  const base={advised:pacing.free(worker,0),free:8,available:8,ready:10};
  assert.equal(base.advised,1);
  assert.equal(describePullOffer(base).next,1);
  const declared=describePullOffer({...base,declared:4});
  assert.deepEqual(declared,{next:4,evidence:{declared_worker_free_slots:4,
    advised_worker_free_slots:null,effective_worker_slots:4,service_free_lanes:8,service_claimable_lanes:8,
    ready_jobs:10,max_batch_claims:8,limiting_inputs:['worker_slots']}});
  assert.equal(describePullOffer({...base,declared:0}).next,0);
  assert.equal(describePullOffer({...base,declared:4,free:2,available:2}).next,2);
  assert.equal(describePullOffer({...base,declared:4,ready:1}).next,1);
  assert.equal(describePullOffer({...base,declared:9,free:12,available:12,ready:12}).next,8);
  const held=describePullOffer({...base,advised:pacing.free(worker,1),free:0,available:1,declared:3});
  assert.equal(held.next,1);assert.equal(held.evidence.service_claimable_lanes,1);assert.equal(held.evidence.service_free_lanes,0);
});
