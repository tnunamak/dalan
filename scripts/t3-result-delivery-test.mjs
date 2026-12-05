#!/usr/bin/env node
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AckLedger } from '../src/ack-ledger.mjs';
import { createT3Destination } from '../src/destinations/t3.mjs';
import { resultDeliveryIds } from '../src/t3-transport.mjs';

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
const makeDestination=()=>createT3Destination({
  ackLedger,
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
// Reopen durable driver state after the destination accepts a result but before
// Dalan records its delivery receipt. The fixture directory holds both the fake
// destination's receipts and the acknowledgment ledger; nothing leaves it.
{
  const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 't3-result-reopen-'));
  try {
    const receiptFile = path.join(fixtureDir, 'destination-receipts.json');
    const ledgerFile = path.join(fixtureDir, 'ack-ledger.db');
    const reopenJob = 'job-result-reopen', reopenEffect = 'evt_durable_reopen';
    const reopenRow = { request_id: reopenJob, delivery_mode: `t3:${threadId}`, thread_id: threadId,
      environment_id: environmentId, target_worker: 'dot', status: 'finished',
      report: { outcome: 'completed', summary: 'reopen fixture result' }, t3_muted: false };
    const reopenItem = { id: reopenEffect, kind: 't3', request_id: reopenJob };
    const loadReceipts = () => fs.existsSync(receiptFile)
      ? new Map(Object.entries(JSON.parse(fs.readFileSync(receiptFile, 'utf8')))) : new Map();
    let effects = 0, transportUp = true, dropResponse = true;
    const makeDestination = (ledger, job = reopenJob, effect = reopenEffect, row = reopenRow) => createT3Destination({
      store: { get: id => { assert.equal(id, job); return row; },
        paused: () => false, deliveryAttemptIsCurrent: () => true },
      inspectThread: async (thread, environment) => {
        if (!transportUp) return { state: 'uncertain_lifecycle' };
        return thread === threadId && environment === environmentId
          ? { state: 'active' } : { state: 'unavailable' };
      },
      quiet: () => null, mainThreadIds: () => [], env: {}, ackLedger: ledger,
      callT3: async (_argv, message, options) => {
        const bound = options.resultDelivery;
        assert.deepEqual([bound.threadId, bound.environmentId, bound.jobId, bound.effectId],
          [threadId, environmentId, job, effect], 'requester identity is preserved');
        assert.ok(message.includes(row.report.summary), 'original result is preserved');
        const ids = resultDeliveryIds(bound.jobId, bound.effectId);
        const receipts = loadReceipts();
        if (!receipts.has(ids.commandId)) {
          receipts.set(ids.commandId, { messageId: ids.messageId, text: message });
          fs.writeFileSync(receiptFile, JSON.stringify(Object.fromEntries(receipts)));
          effects++;
          if (dropResponse) { dropResponse = false; throw new Error('response lost after destination accept'); }
        }
        return { accepted: true, receipt: receipts.get(ids.commandId) };
      },
    });
    let ledger = new AckLedger(ledgerFile);
    const firstSend = await makeDestination(ledger)
      .send(reopenItem, { started: { attempts: 0, attempt_id: 'attempt-reopen-first' } });
    assert.equal(firstSend.state, 'uncertain', 'accept without a recorded receipt stays uncertain');
    assert.equal(effects, 1, 'the destination accepted exactly one delivery');
    ledger.close();
    // Reopen both durable stores: the exact destination receipt is on disk, but
    // Dalan has no acknowledgment for it yet.
    ledger = new AckLedger(ledgerFile);
    const reopened = makeDestination(ledger);
    const beforeRetry = await reopened.reconcilePositiveAck(reopenItem, reopenRow);
    assert.equal(beforeRetry.state, 'ambiguous', 'no recorded receipt means no positive reconciliation yet');
    const reconciled = await reopened
      .send(reopenItem, { started: { attempts: 1, attempt_id: 'attempt-reopen-retry' } });
    assert.equal(reconciled.state, 'delivered', 'the exact destination receipt reconciles after reopen');
    assert.equal(effects, 1, 'reconciliation does not deliver a second time');
    assert.equal(loadReceipts().size, 1, 'one destination receipt survives reopen');
    const afterRetry = await reopened.reconcilePositiveAck(reopenItem, reopenRow);
    assert.equal(afterRetry.state, 'confirmed', 'the reconciled receipt is now recorded durably');
    ledger.close();
    // Second scenario: no matching remote receipt and no reachable destination
    // must remain visibly uncertain, with no new effect.
    transportUp = false;
    ledger = new AckLedger(ledgerFile);
    const orphanJob = 'job-result-no-receipt', orphanEffect = 'evt_no_remote_receipt';
    const orphanRow = { ...reopenRow, request_id: orphanJob,
      report: { outcome: 'completed', summary: 'orphan fixture result' } };
    const orphanItem = { id: orphanEffect, kind: 't3', request_id: orphanJob };
    const orphanDestination = makeDestination(ledger, orphanJob, orphanEffect, orphanRow);
    assert.equal((await orphanDestination.reconcilePositiveAck(orphanItem, orphanRow)).state, 'ambiguous',
      'no matching remote receipt cannot reconcile positively');
    const uncertain = await orphanDestination
      .send(orphanItem, { started: { attempts: 0, attempt_id: 'attempt-orphan-offline' } });
    assert.equal(uncertain.state, 'uncertain', 'no matching receipt remains visibly uncertain');
    assert.equal(effects, 1, 'the uncertain scenario adds no delivery effect');
    assert.ok(!loadReceipts().has(resultDeliveryIds(orphanJob, orphanEffect).commandId),
      'the uncertain scenario creates no destination receipt');
    ledger.close();
  } finally {
    fs.rmSync(fixtureDir, { recursive: true, force: true });
  }
}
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
