// Paired fixture for the registered owner-step contract. It exercises the
// core dispatcher from the registry work, not a lookalike test dispatcher.
import assert from 'node:assert/strict';
import {Store} from '../src/store.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {workerAdapterDispatcher} from '../src/worker-adapter-registry.mjs';

const checkedAdapter='a2a-owner-step-v1';
const profiles=parseWorkers({default_execution:'none',workers:{
  first:{adapter:checkedAdapter},second:{adapter:checkedAdapter},'built-in':{adapter:'mcp'}
}},{builtin:true});
const profileAdapters=new Map([...profiles.workers].map(([name,row])=>[name,row.adapter]));
const calls=[];
const store=new Store(':memory:',{workers:profiles});
const owner='inert-owner';
const submit=(request_id,worker)=>{const a={request_id,schema_version:1,brief:'one isolated observation',
  inputs:[],expected_output:'text',execution_scope:'read-only'};
  return store.submit(a,{mode:'none'},null,owner,false,null,'normal',null,a,null,worker,'none');};
function binding(worker,target){
  return {worker,adapter:checkedAdapter,step:async input=>{
    calls.push([worker,target,input.requestId]);return {state:'accepted',configured_target:target,request_id:input.requestId};
  }};
}
try{
  submit('fixture_first','first');submit('fixture_second','second');submit('fixture_builtin','built-in');
  const lookup=worker=>profileAdapters.get(worker);
  const disabled=workerAdapterDispatcher({store,configuredAdapter:lookup});
  assert.equal(disabled.enabled,false);
  await assert.rejects(disabled.step({requestId:'fixture_second',ownerCapability:owner,action:'offer'}),{code:'worker_adapter_unavailable'});
  const dispatcher=workerAdapterDispatcher({store,configuredAdapter:lookup,
    entries:[binding('first','fixture-peer-1'),binding('second','fixture-peer-2')]});
  assert.equal(dispatcher.enabled,true);
  const step=requestId=>dispatcher.step({requestId,ownerCapability:owner,action:'offer',worker:'not-authority'});
  assert.equal((await step('fixture_first')).configured_target,'fixture-peer-1');
  assert.equal((await step('fixture_second')).configured_target,'fixture-peer-2');
  profileAdapters.delete('first');
  await assert.rejects(step('fixture_first'),{code:'worker_adapter_unavailable'});
  assert.equal((await step('fixture_second')).configured_target,'fixture-peer-2');
  await assert.rejects(step('fixture_builtin'),{code:'worker_adapter_unavailable'});
  const baseline=store.claim('fixture_builtin','inert-holder','fixture-subject',4,null,'built-in');
  const receipt=store.finish('fixture_builtin',baseline.claim_id,'completed','done','ordinary built-in result',
    'fixture-subject',null,'built-in');
  assert.equal(receipt.result_authority,true);
  assert.equal(store.get('fixture_builtin').report.result,'ordinary built-in result');
  assert.deepEqual(calls,[['first','fixture-peer-1','fixture_first'],['second','fixture-peer-2','fixture_second'],
    ['second','fixture-peer-2','fixture_second']]);
  console.log('PASS registered worker routes are separate, absent/disabled routes refuse, and ordinary worker finish is unchanged');
}finally{store.db.close();}
