import assert from 'node:assert/strict';
import test from 'node:test';
import {normalizeForgeObservation} from '../src/forge-observation.mjs';
const identity={request_id:'forge-observation-fixture',repo:'acme/example',head_sha:'a'.repeat(40),patch_sha256:'b'.repeat(64),pr_url:'https://github.com/acme/example/pull/19'};
const proof={...identity,job_status:'finished',published_at:'2030-01-02T00:00:00.000Z'};
const run={name:'fixture',kind:'check_run',conclusion:'success',url:null,state:'passed'};
const value={...identity,contract_version:1,state:'passed',checks:[run],reason:null,observed_at:'2030-01-02T00:03:00.000Z'};
const now=Date.parse('2030-01-02T00:04:00.000Z');
test('only exact stored publication and finished job qualify',()=>{
  assert.equal(normalizeForgeObservation(value,proof,now).state,'passed');
  for(const edit of [{head_sha:'c'.repeat(40)},{patch_sha256:'c'.repeat(64)},{repo:'another/project'},{request_id:'another-job'},{pr_url:'https://github.com/acme/example/pull/20'}])
    assert.throws(()=>normalizeForgeObservation({...value,...edit},proof,now),/forge_observation_binding_mismatch/);
  assert.throws(()=>normalizeForgeObservation(value,{...proof,job_status:'queued'},now),/forge_observation_job_not_finished/);
});
test('reject inconsistent result, caller-selected assurance, and impossible times',()=>{
  for(const edit of [{checks:[]},{checks:[run,{...run,state:'pending'}]},{label:'bridge_verified'},{observed_at:'2030-01-02T00:15:00.000Z'},{observed_at:'2030-01-01T23:59:59.000Z'}])
    assert.throws(()=>normalizeForgeObservation({...value,...edit},proof,now),/forge_observation_invalid_state/);
});
test('exact replay digest is canonical, and a fresh observation differs',()=>{
  const a=normalizeForgeObservation(value,proof,now);
  const b=normalizeForgeObservation({...value,checks:[{state:'passed',url:null,conclusion:'success',kind:'check_run',name:'fixture'}]},proof,now);
  assert.equal(a.observation_digest,b.observation_digest);
  assert.notEqual(a.observation_digest,normalizeForgeObservation({...value,observed_at:'2030-01-02T00:03:01.000Z'},proof,now).observation_digest);
  assert.ok(!Object.hasOwn(a,'label'));
});
