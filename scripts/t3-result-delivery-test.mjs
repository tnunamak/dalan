#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createT3Destination } from '../src/destinations/t3.mjs';
import { resultDeliveryIds } from '../src/t3-transport.mjs';
import './t3-result-live-proof.test.mjs';
// The W2 gate is open in this fixture: these tests drive the T3 transport; scripts/t3-w2-gate-test.mjs drives the gate.
const openT3Gate={claimThread:()=>({state:'sending',effectKey:'fixture'}),settleThread:()=>({ok:true})};

const threadId='scratch-thread-123', environmentId='scratch-environment';
const jobId='job-result-retry', effectId='evt_durable_result';
const item={id:effectId,kind:'t3',request_id:jobId};
const row={request_id:jobId,delivery_mode:`t3:${threadId}`,thread_id:threadId,environment_id:environmentId,
  target_worker:'dot',status:'finished',report:{outcome:'completed',summary:'fixture result'},t3_muted:false};
const receipts=new Map(), messages=new Map(), runs=new Map(), sessions=[];
// Disposable acknowledgement recorder, distinct from provider acceptance at the receiver.
const ackRecords=new Map();
const ackLedger={key:(id,message,destination)=>[id,destination,message].join('\0'),has:key=>ackRecords.has(key),record:key=>ackRecords.set(key,true)};
let dropFirstResponse=true, transportAvailable=true;
const assertSameReceiptIdentity=(expected,observed)=>
  assert.deepEqual(observed,expected,'stable identity survives session replacement');
assert.throws(()=>assertSameReceiptIdentity(
  resultDeliveryIds(jobId,effectId),resultDeliveryIds(jobId,'other-offline-effect'),
),/stable identity survives session replacement/);
const targetReads=[];
const makeDestination=()=>createT3Destination({ w2Wake: openT3Gate, ackLedger,
  store:{get:id=>{assert.equal(id,jobId);return row;},paused:()=>false,deliveryAttemptIsCurrent:()=>true},
  inspectThread:async(thread,environment)=>{
    targetReads.push([thread,environment]);
    if(!transportAvailable) return {state:'uncertain_lifecycle'};
    return thread===threadId&&environment===environmentId?{state:'active'}:{state:'unavailable'};
  },
  quiet:()=>null,mainThreadIds:()=>[],env:{},
  callT3:async(_argv,message,options)=>{
    assert.match(message,/Fetch full report/);
    const {threadId:boundThread,environmentId:boundEnvironment,jobId:boundJob,effectId:boundEffect}=options.resultDelivery;
    assert.deepEqual([boundThread,boundEnvironment,boundJob,boundEffect],[threadId,environmentId,jobId,effectId]);
    const ids=resultDeliveryIds(boundJob,boundEffect);
    sessions.push({id:sessions.length+1,ids:{...ids}});
    if(!receipts.has(ids.commandId)) {
      receipts.set(ids.commandId,{threadId:boundThread,messageId:ids.messageId,text:message});
      messages.set(ids.messageId,{...receipts.get(ids.commandId)});
      runs.set(ids.commandId,{messageId:ids.messageId,effects:1});
      if(dropFirstResponse) { dropFirstResponse=false; throw new Error('response lost after commit'); }
    }
    return {accepted:true};
  },
});
const destination=makeDestination();

const first=await destination.send(item,{started:{attempts:0,attempt_id:'attempt-first'}});
assert.equal(first.state,'uncertain','unknown response stays uncertain');
assert.equal(ackRecords.size,0,'provider acceptance with a lost reply is not an acknowledgement');
assert.equal((await destination.reconcilePositiveAck(item,row)).state,'ambiguous','no distinct acknowledgement recorded yet');
transportAvailable=false;
const offlineRetry=await destination.send(item,{started:{attempts:1,attempt_id:'attempt-offline'}});
assert.equal(offlineRetry.state,'uncertain','unavailable transport cannot confirm the result');
assert.equal(sessions.length,1,'unavailable transport cannot start a second send');
assert.equal(receipts.size,1,'unavailable transport cannot issue a replacement receipt');
transportAvailable=true;
const retry=await destination.send(item,{started:{attempts:2,attempt_id:'attempt-retry'}});
assert.equal(retry.state,'delivered','receiver receipt makes retry safe');
assert.equal(ackRecords.size,1,'exactly one distinct acknowledgement recorded');
assert.equal((await destination.reconcilePositiveAck(item,row)).state,'confirmed','acknowledgement is separately confirmable');
assert.equal(sessions.length,2,'retry used a separate transport session');
assertSameReceiptIdentity(sessions[0].ids,sessions[1].ids);
assert.equal(receipts.size,1);
assert.equal(messages.size,1);
assert.equal(runs.size,1);
assert.equal([...runs.values()][0].effects,1);
assert.ok(targetReads.every(([thread,environment])=>thread===threadId&&environment===environmentId),'target binding checked on each attempt');
assert.notEqual(resultDeliveryIds(jobId,effectId).commandId,resultDeliveryIds('other-job',effectId).commandId);
assert.notEqual(resultDeliveryIds(jobId,effectId).commandId,resultDeliveryIds(jobId,'other-effect').commandId);
// Epoch is deliberately absent from the identity API: every epoch for this effect gets the same IDs.
for(const epoch of [1,2,99]) {
  void epoch;
  assert.deepEqual(resultDeliveryIds(jobId,effectId),sessions[0].ids);
}
// Bridge restart: a fresh destination instance reconciles the original delivery from the
// durable acknowledgement, keeping the original event identity and destination binding,
// without a second wake/message/run.
const restarted=makeDestination();
const afterRestart=await restarted.send(item,{started:{attempts:3,attempt_id:'attempt-after-restart'}});
assert.equal(afterRestart.state,'delivered','restart reconciles the original delivery');
assert.match(afterRestart.reason,/durable T3 acceptance acknowledgment/);
assert.equal(sessions.length,2,'restart created no second wake');
assert.equal(messages.size,1);assert.equal(runs.size,1);assert.equal(receipts.size,1);
assert.equal((await restarted.reconcilePositiveAck(item,row)).state,'confirmed');
console.log('PASS: retries across sessions persist one message, run, effect, and receipt with bound target');
