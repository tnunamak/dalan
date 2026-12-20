import test from 'node:test';
import assert from 'node:assert/strict';
import {guardedHostLaunch} from './host-budget.mjs';
import {checkSkipReason,workspaceAuthorityError} from './workspace.mjs';

test('internal workspace closure has a typed code and preserves the public detail',()=>{
  const error=workspaceAuthorityError('claim_superseded','fixture claim expired');
  assert.equal(error.code,'claim_superseded');
  assert.deepEqual(JSON.parse(error.message),{error:'claim_superseded',message:'fixture claim expired'});
  assert.equal(checkSkipReason(error),'claim_superseded');
  assert.equal(checkSkipReason(new Error('fixture setup unavailable')),'fixture setup unavailable');
});

test('native launch does not occur after authority ends during preparation',async()=>{
  let current=true, launches=0, resume;
  const prepared=new Promise(resolve=>{resume=resolve;});
  const assertCurrent=()=>{
    if(!current) throw workspaceAuthorityError('assignment_cancelled','fixture cancelled');
  };
  const run=(async()=>{
    assertCurrent();
    await prepared;
    return guardedHostLaunch(assertCurrent,()=>++launches);
  })();
  current=false;
  resume();
  await assert.rejects(run,{code:'assignment_cancelled'});
  assert.equal(launches,0);
  current=true;
  assert.equal(guardedHostLaunch(assertCurrent,()=>++launches),1);
});
