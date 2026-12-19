import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import * as lifecycle from '../src/lifecycle.mjs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {Store} from '../src/store.mjs';
import {answerProtocolQuestion,cancelProtocolJob,requesterCancelReason,REQUESTER_CANCEL_REASON_MAX_BYTES} from '../src/protocol-owner-mutations.mjs';
import {registerSecret} from '../src/redaction.mjs';
import {TOOLS} from '../src/mcp-stdio.mjs';

// Extract only the owner cancel projection; never start a bridge or call a
// live cancel. The old pre-read would see a cancelled row on the exact replay.
{
  const source=readFileSync(new URL('../src/server.mjs',import.meta.url),'utf8');
  const at=source.indexOf("    if(url.pathname==='/cancel') {");
  const end=source.indexOf("    if(url.pathname==='/delete'",at);
  assert(at>=0&&end>at);
  const route=new Function('url','body','id','cancelOwner','store','requesterCancelReason','req','waiters',
    'answerRegisteredWaiter','json','res','controlScopeText','cancelReceiptScopeText',source.slice(at,end));
  const body={id:'fixture',command_key:'fixture-key',expected_revision:7};
  let claimed=true;
  const receipt={request_id:'fixture',status:'cancelled',compute_stopped:false,stop_report:'worker stop not verified'};
  const fake={db:{prepare:()=>({get:()=>claimed?{}:undefined})},cancel:()=>receipt,continuingAttribution:()=>({})};
  const project=()=>route({pathname:'/cancel'},body,x=>x,()=>{},fake,()=>null,{headers:{}},new Map(),()=>{},
    (_res,status,value)=>{assert.equal(status,200);return value;},{},lifecycle.controlScopeText,lifecycle.cancelReceiptScopeText);
  const first=project();
  assert.equal(first.compute_stopped,false);
  assert.match(first.scope.not_controlled,/nothing here proves it stopped/);
  claimed=false;
  assert.deepEqual(project(),first,'the exact replay must not infer a stopped worker');
  delete receipt.stop_report;
  assert.match(project().scope.not_controlled,/nothing here proves it stopped/);
  receipt.stop_report='Stopped: the job was still queued and no worker had started it, so nothing was running. It will not be picked up.';
  assert.match(project().scope.not_controlled,/nothing was running/);
}

const longReason='The requester changed the scope, so this queued job is no longer needed for the current review.';
assert.ok(Buffer.byteLength(longReason)>64);
assert.equal(requesterCancelReason(longReason),longReason);
assert.equal(requesterCancelReason(undefined),null);
assert.equal(requesterCancelReason(null),null);
const cancelTool=TOOLS.find(tool=>tool.name==='dalan_cancel');
assert.deepEqual(cancelTool.inputSchema.required,['request_id']);
assert.equal(cancelTool.inputSchema.properties.reason.maxLength,REQUESTER_CANCEL_REASON_MAX_BYTES);
assert.match(cancelTool.inputSchema.properties.reason.description,/free-text cancellation note.*512 UTF-8 bytes/);
const utf8Boundary='é'.repeat(REQUESTER_CANCEL_REASON_MAX_BYTES/2);
assert.equal(requesterCancelReason(utf8Boundary),utf8Boundary);
for(const bad of [utf8Boundary+'é','',12])
  assert.throws(()=>requesterCancelReason(bad),/512 UTF-8 bytes/);
const testCanary='cancelReasonSyntheticCanary59cP';
registerSecret(testCanary);
assert.ok(!requesterCancelReason('Do not save '+testCanary+' in the cancellation record.').includes(testCanary));

const directory=mkdtempSync(join(tmpdir(),'protocol-owner-'));
const file=join(directory,'isolated.sqlite');
let now=1800000000000,store;
const token='offline-owner-capability',subject='offline-subject';
const open=()=>new Store(file,{now:()=>now});
const context=(id,key)=>({key,revision:store.protocolRevision(id)});
function submit(id) {
  const payload={schema_version:1,request_id:id,brief:'Offline native regression',
    inputs:[],scope_paths:[],execution_scope:'read-only',expected_output:'test evidence',
    protocol:{profile:'job-v0',source:'offline-source',scope:'offline-scope',
      policy:'offline-policy',destination:'offline-owner',retain_until_ms:now+86400000}};
  store.submit(payload,{mode:'none'},null,token,false,null,'normal',null,payload,null,'dot','worker');
  return store.claim(id,'offline-claimant',subject,10,null,'dot','acquisition-'+id,1000,context(id,'claim-'+id));
}
function ask(id,claim,q) {
  return store.askQuestion(id,claim.claim_id,q,'Please answer',subject,'dot',
    {...context(id,'ask-'+q),epoch:claim.epoch});
}
function snapshot(id) {
  return JSON.stringify({
    revision:store.protocolRevision(id),questions:store.questions(id),facts:store.protocolFacts(id),
    notifications:store.db.prepare('SELECT * FROM notifications WHERE request_id=? ORDER BY id').all(id),
    receipts:store.db.prepare('SELECT * FROM claim_command_receipts WHERE job=? ORDER BY command_key').all(id),
    assignment:store.db.prepare('SELECT status FROM assignments WHERE request_id=?').get(id),
  });
}
function unchanged(id,fn,pattern) {
  const before=snapshot(id);assert.throws(fn,pattern);assert.equal(snapshot(id),before);
}
try {
  store=open();
  store.subscribe('offline-subscription','https://example.invalid/events','offline-secret',
    new Date(now+86400000).toISOString(),subject,'dot');
  const id='answer-case',claim=submit(id);
  ask(id,claim,'question');
  // W2b-20: a human-only protocol question refuses an answer without stated operator authority, before the command receipt or any event.
  const humanId='human-answer-case',humanClaim=submit(humanId);
  store.askQuestion(humanId,humanClaim.claim_id,'secret','Please authenticate',subject,'dot',
    {...context(humanId,'ask-secret'),epoch:humanClaim.epoch},null,'authentication');
  const humanCommand=context(humanId,'human-answer-key');
  unchanged(humanId,()=>answerProtocolQuestion(store,humanId,'secret','yes',token,humanCommand),/FORBIDDEN/);
  unchanged(humanId,()=>answerProtocolQuestion(store,humanId,'secret','yes',token,humanCommand,'owner'),/FORBIDDEN/);
  unchanged(humanId,()=>store.answerQuestion(humanId,'secret','yes',humanCommand,token),/FORBIDDEN/);
  assert.equal(answerProtocolQuestion(store,humanId,'secret','yes',token,humanCommand,'operator').answered,true);
  // A keyed replay of the operator's answer by an owner-only caller is refused too, not handed the operator's receipt.
  unchanged(humanId,()=>answerProtocolQuestion(store,humanId,'secret','yes',token,humanCommand),/FORBIDDEN/);
  unchanged(humanId,()=>answerProtocolQuestion(store,humanId,'secret','yes',token,humanCommand,'owner'),/FORBIDDEN/);
  assert.equal(answerProtocolQuestion(store,humanId,'secret','yes',token,humanCommand,'operator').answered,true);
  const command=context(id,'answer-key');
  unchanged(id,()=>answerProtocolQuestion(store,id,'question','yes','wrong',command),/owner/);
  unchanged(id,()=>answerProtocolQuestion(store,id,'question','yes',token,{...command,revision:0}),/revision_conflict/);
  const receipt=answerProtocolQuestion(store,id,'question','yes',token,command);
  assert.deepEqual(receipt,{request_id:id,question_id:'question',answered:true,
    answer_digest:createHash('sha256').update('yes').digest('hex'),revision:command.revision+1});
  assert.equal(store.questions(id)[0].answer,'yes');
  assert.equal(store.protocolFacts(id).filter(x=>x.type==='answered').length,1);
  const answered=store.protocolFacts(id).at(-1);
  assert.equal(answered.revision,receipt.revision);assert.equal(answered.epoch,claim.epoch);
  assert.equal(answered.state,'awaiting_input');
  unchanged(id,()=>answerProtocolQuestion(store,id,'question','different',token,command),/command_conflict/);
  unchanged(id,()=>answerProtocolQuestion(store,id,'question','yes',token,context(id,'new-answer-key')),/ALREADY_ANSWERED/);
  // Test setup only: parent integrates the public consume route separately.
  store.transaction(()=>store.protocolMutationInTransaction(id,claim.claim_id,subject,'dot',
    {...context(id,'consume-key'),epoch:claim.epoch,operation:'consume',args:{questionId:'question'}},()=>{
      const value=store.consumeAnswerInTransaction(id,claim.claim_id,'question',subject,'dot');
      store.protocolEventInTransaction(id,'consumed',{question_id:'question'},claim.epoch);
      return value;
    }));
  const afterConsume=snapshot(id);
  assert.deepEqual(answerProtocolQuestion(store,id,'question','yes',token,command),receipt);
  assert.equal(snapshot(id),afterConsume);
  unchanged(id,()=>answerProtocolQuestion(store,id,'question','yes','wrong',command),/owner/);
  store.db.close();store=open();
  assert.deepEqual(answerProtocolQuestion(store,id,'question','yes',token,command),receipt);
  assert.equal(snapshot(id),afterConsume);
  assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM claim_command_receipts').all()).includes(token));
  const cancelId='cancel-case',cancelClaim=submit(cancelId);ask(cancelId,cancelClaim,'open-question');
  const cancelCommand=context(cancelId,'cancel-key');
  const cancelReason=requesterCancelReason(longReason);
  unchanged(cancelId,()=>cancelProtocolJob(store,cancelId,cancelReason,'wrong',cancelCommand),/owner/);
  unchanged(cancelId,()=>cancelProtocolJob(store,cancelId,cancelReason,token,{...cancelCommand,revision:0}),/revision_conflict/);
  const cancelled=cancelProtocolJob(store,cancelId,cancelReason,token,cancelCommand);
  assert.equal(cancelled.compute_stopped,false);assert.equal(cancelled.authority_revoked,true);
  assert.equal(store.db.prepare('SELECT cancelled_reason FROM assignments WHERE request_id=?').get(cancelId).cancelled_reason,longReason);
  assert.equal(store.protocolFacts(cancelId).filter(x=>x.type==='cancelled').length,1);
  assert.equal(store.protocolFacts(cancelId).at(-1).state,'cancelled');
  assert.equal(store.questions(cancelId)[0].consumed_at,null);
  assert.equal(store.questions(cancelId)[0].answered_at,null);
  const afterCancel=snapshot(cancelId);
  const assertOriginalCancellation=actual=>
    assert.deepEqual(actual,cancelled,'exact cancellation receipt is immutable');
  assert.throws(()=>assertOriginalCancellation({...cancelled,revision:cancelled.revision+1}),
    /exact cancellation receipt is immutable/);
  unchanged(cancelId,()=>cancelProtocolJob(store,cancelId,'later request',token,
    {...cancelCommand,key:'late-stale-cancel'}),/revision_conflict|TERMINAL/);
  assertOriginalCancellation(cancelProtocolJob(store,cancelId,cancelReason,token,cancelCommand));
  assert.equal(snapshot(cancelId),afterCancel);
  assert.equal(store.protocolFacts(cancelId).filter(x=>x.type==='cancelled').length,1);
  assert.equal(store.protocolFacts(cancelId).at(-1).state,'cancelled');
  unchanged(cancelId,()=>cancelProtocolJob(store,cancelId,cancelReason,token,context(cancelId,'cancel-again')),/TERMINAL/);
  unchanged(cancelId,()=>answerProtocolQuestion(store,cancelId,'open-question','yes',token,context(cancelId,'answer-after-cancel')),/TERMINAL/);
  assert.throws(()=>store.finish(cancelId,cancelClaim.claim_id,'blocked','Late evidence','Audit only',subject,null,'dot'),/assignment_cancelled/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM late_evidence WHERE request_id=?').get(cancelId).n,1);
  assert.equal(store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(cancelId).n,0);
  assert.equal(snapshot(cancelId),afterCancel);
  store.db.close();store=open();
  assert.deepEqual(cancelProtocolJob(store,cancelId,cancelReason,token,cancelCommand),cancelled);
  assert.equal(snapshot(cancelId),afterCancel);
  const oldId='epoch-case',old=submit(oldId);ask(oldId,old,'old-question');
  now+=1001;
  unchanged(oldId,()=>answerProtocolQuestion(store,oldId,'old-question','yes',token,context(oldId,'expired-answer')),/no longer open/i);
  // The expired native job is held; the old run releases (stop proof) before a successor may claim.
  store.sweepStaleLeases();store.releaseWorkerClaim(oldId,old.claim_id,old.epoch,'stopped',{subject,worker:'dot'});
  const fresh=store.claim(oldId,'offline-next',subject,10,null,'dot','next-acquisition',1000,context(oldId,'next-claim'));
  assert.equal(fresh.epoch,old.epoch+1);
  unchanged(oldId,()=>answerProtocolQuestion(store,oldId,'old-question','yes',token,context(oldId,'old-answer')),/no longer open/i);
  unchanged(oldId,()=>store.consumeAnswer(oldId,fresh.claim_id,'old-question',subject,'dot',context(oldId,'old-consume')),/STALE_EPOCH/);
  assert.equal(store.questions(oldId)[0].consumed_at,null);
  const finished='finished-case',finishedClaim=submit(finished);
  store.finish(finished,finishedClaim.claim_id,'completed','Native finish',JSON.stringify({source:'offline-source',policy:'offline-policy'}),subject,null,'dot',{...context(finished,'finish'),epoch:finishedClaim.epoch,args:{artifact_ids:[]}});
  unchanged(finished,()=>answerProtocolQuestion(store,finished,'missing','yes',token,context(finished,'answer-terminal')),/TERMINAL/);
  console.log('PASS: native owner answer/cancel transactions, receipts, replay and authority');
} finally {
  store?.db.close();rmSync(directory,{recursive:true,force:true});
}
