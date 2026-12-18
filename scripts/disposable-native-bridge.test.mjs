import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {access} from 'node:fs/promises';
import {test} from 'node:test';
import {assignment,runStdioFixture,verifyDisposableJourney,withDisposableNativeBridge} from './disposable-native-bridge.mjs';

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


const offer = () => {
  const job=assignment('fixture_'+randomUUID());
  return {assignment:job,subagent_id:'sg_'+createHash('sha256').update(job.request_id).digest('base64url'),return_to:'none'};
};
const ids = ({assignment,subagent_id}) => ({request_id:assignment.request_id,subagent_id});
async function ok(client,name,args) {
  const reply=await client.call(name,args);
  assert.notEqual(reply.isError,true,JSON.stringify(reply.structuredContent));
  return reply.structuredContent;
}

test('a fresh requester recovers an accepted offer after losing its reply; exact retry never duplicates a job',
  {timeout:60_000}, async()=>withDisposableNativeBridge('fixture-lost-offer',async fixture=>{
    const original=offer(), chosen=ids(original);
    const dropped=await fixture.offerDroppingReply(original);
    assert.equal(dropped.isError,true);
    assert.equal(dropped.structuredContent.request_certainty,'unconfirmed');
    assert.equal(fixture.admittedCount(chosen.request_id),1);
    // Only IDs chosen before sending are carried into this new requester process. No previous CLI receipt was saved.
    const recovered=await fixture.client();
    const accepted=await ok(recovered,'dalan_work_recover',chosen);
    assert.deepEqual({request_id:accepted.request_id,subagent_id:accepted.subagent_id},chosen);
    const repeated=await ok(recovered,'dalan_work_offer',original);
    assert.equal(repeated.duplicate,true);
    assert.equal(fixture.admittedCount(chosen.request_id),1);
    const receipt=await fixture.complete(chosen.request_id,'one retained fixture result');
    const waited=await ok(recovered,'dalan_wait',{request_id:chosen.request_id,timeout_seconds:10});
    assert.equal(waited.status,'finished');
    assert.equal(waited.receipt_id,receipt);
    assert.equal(waited.report_result,'one retained fixture result');

    const notSent=offer(), absentIds=ids(notSent);
    const interrupted=await fixture.offerDroppingReply(notSent,{admit:false});
    assert.equal(interrupted.structuredContent.request_certainty,'unconfirmed');
    const newSession=await fixture.client();
    const absent=await ok(newSession,'dalan_work_recover',absentIds);
    assert.equal(absent.status,'not_found');
    assert.equal(absent.request_certainty,'absent');
    assert.equal(fixture.admittedCount(absentIds.request_id),0);
    const created=await ok(newSession,'dalan_work_offer',notSent);
    assert.notEqual(created.duplicate,true);
    assert.equal((await ok(newSession,'dalan_work_offer',notSent)).duplicate,true);
    assert.equal(fixture.admittedCount(absentIds.request_id),1);
  }));

test('the same requester in a new session can cancel its second job by ID, and another requester cannot cancel either',
  {timeout:60_000},async()=>withDisposableNativeBridge('fixture-owner-cancel',async fixture=>{
    const first=offer(), second=offer(), one=ids(first).request_id, two=ids(second).request_id;
    const original=await fixture.client();
    await ok(original,'dalan_work_offer',first);
    await ok(original,'dalan_work_offer',second);
    // Model a new requester process without either receipt from the old session.
    await fixture.discardRequesterReceipt(one);
    await fixture.discardRequesterReceipt(two);
    const other=await fixture.client(undefined,{foreign:true});
    for(const request_id of [one,two]) {
      const refused=await other.call('dalan_cancel',{request_id});
      assert.equal(refused.isError,true);
      assert.equal(refused.structuredContent.code,'owner_access_unavailable');
      assert.equal(fixture.jobStatus(request_id),'queued');
    }
    const owner=await fixture.client();
    // Recover only from the chosen IDs and same requester identity before cancel-by-ID.
    await ok(owner,'dalan_work_recover',ids(second));
    await ok(owner,'dalan_work_recover',ids(first));
    const cancelled=await ok(owner,'dalan_cancel',{request_id:two,reason:'The requester no longer needs the second fixture job.'});
    assert.equal(cancelled.status,'cancelled');
    const secondWait=await ok(owner,'dalan_wait',{request_id:two,timeout_seconds:10});
    assert.equal(secondWait.status,'cancelled');
    const receipt=await fixture.complete(one,'the first fixture job still ran');
    const firstWait=await ok(owner,'dalan_wait',{request_id:one,timeout_seconds:10});
    assert.equal(firstWait.status,'finished');
    assert.equal(firstWait.receipt_id,receipt);
    assert.equal(firstWait.report_result,'the first fixture job still ran');
  }));
