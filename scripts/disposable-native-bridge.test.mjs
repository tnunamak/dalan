import assert from 'node:assert/strict';
import {access} from 'node:fs/promises';
import {test} from 'node:test';
import {runStdioFixture,verifyDisposableJourney} from './disposable-native-bridge.mjs';

test('qualification oracle refuses a substituted receipt or second handle',()=>{
  const fixture={original:{subagent_id:'sg_fixture',request_id:'one'},follow:{subagent_id:'sg_fixture',request_id:'two'},
    firstReceipt:'r1',followReceipt:'r2',recovered:{report:{receipt_id:'r1'}},recoveredFollow:{report:{receipt_id:'r2'}}};
  assert.doesNotThrow(()=>verifyDisposableJourney(fixture));
  assert.throws(()=>verifyDisposableJourney({...fixture,recovered:{report:{receipt_id:'substitute'}}}));
  assert.throws(()=>verifyDisposableJourney({...fixture,follow:{...fixture.follow,subagent_id:'sg_substitute'}}));
});

test('exact supported stdio and owner socket run in disposable state, not an installed caller', {timeout:45_000}, async()=>{
  const outcome=await runStdioFixture();
  assert.equal(outcome.exact_original,true);
  assert.equal(outcome.linked_follow,true);
  assert.equal(outcome.qualified_installed_caller,false);
  await assert.rejects(access(outcome.home),{code:'ENOENT'});
});
