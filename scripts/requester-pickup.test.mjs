import assert from 'node:assert/strict';
import test from 'node:test';
import {Store} from '../src/store.mjs';
import {inboxItem,formatInbox} from '../src/inbox.mjs';
import {t3RouteOf,W2_OWNER} from '../src/w2-effects.mjs';

const AT='2026-12-18T00:30:00.000Z', MS=Date.parse(AT), ID='pickup-example', EID='terminal-notice', RECEIPT='original-result';
function fixture(t,{delivery='t3:fixture-thread',state='pending',kind='t3',attempt=null}={}) {
  const store=new Store(':memory:',{now:()=>MS});
  t.after(()=>store.db.close());
  const {db}=store;
  db.prepare(`INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,delivery,delivery_adapter,consumer)
    VALUES (?, '{"brief":"fixture"}', 'fixture', 'fixture-thread', 'fixture-environment', 'finished', ?, ?, ?, 'owner-digest')`)
    .run(ID,AT,delivery,delivery==='none'?'none':'t3');
  db.prepare(`INSERT INTO reports(request_id,claim_id,result,summary,outcome,created_at,late,receipt_id)
    VALUES (?, 'fixture', 'fixture original result', 'fixture summary', 'completed', ?, 0, ?)`).run(ID,AT,RECEIPT);
  db.prepare('INSERT INTO notifications(id,kind,request_id,created_at,state,attempt_id) VALUES (?,?,?,?,?,?)').run(EID,kind,ID,AT,state,attempt);
  db.prepare(`INSERT INTO w2_bindings(binding_id,owner_ref,kind,route,generation,enabled,max_unit_cost,created_ms,updated_ms)
    VALUES ('binding',?,'continue',?,1,1,0,?,?)`).run(W2_OWNER,delivery.startsWith('resume:')?delivery:t3RouteOf('fixture-thread'),MS,MS);
  const view=()=>store.ownerInbox(ID).requester_pickup;
  const effect = (key,eventId,state,reason=null,revision=0) => db.prepare(`INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,installation_id,incarnation,cost,state,reason,ready_ms,expires_ms,reserved_ms,updated_ms)
    VALUES (?,?,?,?,?,'continue','binding',1,?,?,'receiver','fixture-installation',2,0,?,?,?,?,?,?)`)
    .run(key,W2_OWNER,ID,revision,eventId,'a'.repeat(64),ID,state,reason,MS,MS+60000,MS,MS);
  const accepted = (key,incarnation=2) => db.prepare("INSERT INTO w2_host_acceptances(effect_key,installation_id,incarnation,accepted_ms) VALUES (?,'fixture-installation',?,?)").run(key,incarnation,MS);
  // Inject post-verification receipt rows, not a fake signed or external request. Verification is upstream of this projection.
  const started = (key,incarnation=2) => db.prepare(`INSERT INTO w2_host_receipts VALUES (?,?, 'fixture-installation',?,'fixture-kid',
    'turn_started','receipt','private-fixture-payload','private-fixture-signature',?,?)`).run('receipt-'+key+'-'+incarnation,key,incarnation,MS,MS);
  return {store,db,view,effect,accepted,started};
}
test('accepted notification is neither a matching host start nor a requester result read',t=>{
  const {store,db,view,effect,accepted,started}=fixture(t,{state:'delivered',attempt:'attempt_fixture'});
  effect('question','different-notification','turn_started'); accepted('question'); started('question');
  assert.equal(view().notification.state,'accepted');
  assert.equal(view().host_start.state,'unknown');
  assert.equal(view().requester_read.state,'not_observed');
  assert.deepEqual(view().original_result,{receipt_id:RECEIPT,recover:'inbox'});
  store.markInboxRead(ID,'inbox');
  assert.equal(view().requester_read.state,'not_observed','moving an inbox marker did not take in the result');
  assert.equal(store.get(ID).report.result,'fixture original result');
  assert.equal(store.get(ID).requester_pickup,undefined,'shared Store and worker get shape has no owner pickup evidence');
  assert.equal(db.prepare('SELECT count(*) n FROM consumption_receipts').get().n,0);
});

test('signed host start requires exact effect, promoted state, accepted installation/incarnation',t=>{
  const {db,view,effect,accepted,started}=fixture(t,{delivery:'resume:claude:fixture-session'});
  effect('right',EID,'host_accepted'); accepted('right');
  started('right',1);
  assert.equal(view().notification.state,'accepted');
  assert.equal(view().host_start.state,'unknown');
  started('right');
  assert.equal(view().host_start.state,'unknown','unpromoted evidence is not a verified start fact');
  db.prepare("UPDATE w2_effects SET state='turn_started' WHERE effect_key='right'").run();
  assert.deepEqual(view().host_start,{state:'observed',at_ms:MS});
  assert.equal(view().requester_read.state,'not_observed');
  assert.doesNotMatch(JSON.stringify(view()),/fixture-installation|private-fixture|fixture-kid/);
  effect('newer',EID,'uncertain','uncertain:readback_no_answer',1);
  assert.deepEqual(view().host_start,{state:'unknown',reason:'uncertain:readback_no_answer'});
});

test('only exact named receipt advances requester read, without attributing it to a turn',t=>{
  const {store,db,view}=fixture(t,{delivery:'none',kind:'wait'});
  store.recordConsumed(ID,'get',['other-consumer']);
  assert.equal(view().requester_read.state,'not_observed');
  store.receiveResult(ID,['owner-digest'],'recover');
  assert.deepEqual(view().requester_read,{state:'observed',at:AT,path:'recover'});
  assert.equal(view().host_start.state,'unknown');
  assert.equal(view().notification.state,'not_requested','a settled local wait is not a push notification');
  db.prepare("UPDATE consumption_receipts SET result_digest='other-digest' WHERE request_id=?").run(ID);
  assert.equal(view().requester_read.state,'not_observed');
});

test('held and unknown remain distinct and the original result stays recoverable',t=>{
  const {store,db,view,effect}=fixture(t);
  effect('right',EID,'held','inbox_only:wake_off');
  assert.deepEqual(view().notification,{state:'held',reason:'inbox_only:wake_off'});
  const item=()=>inboxItem({status:'finished',request_id:ID,inbox:store.ownerInbox(ID)});
  const display=()=>formatInbox({total:1,items:[item()],counts:{finished_unread:1}});
  assert.equal(item().group,'finished_unread');
  assert.match(display(),/notice held.*wake_off.*result is recoverable/);
  db.prepare("UPDATE w2_effects SET state='uncertain',reason='uncertain:t3_send_unconfirmed' WHERE effect_key='right'").run();
  assert.deepEqual(view().notification,{state:'unknown',reason:'uncertain:t3_send_unconfirmed'});
  assert.match(display(),/notice acceptance unknown.*result is recoverable/);
  assert.equal(store.get(ID).report.receipt_id,RECEIPT);
});

test('an attached waiter settling a routed row is not an accepted outbound notification',t=>{
  const {db,view}=fixture(t,{state:'delivered',attempt:'wait:fixture'});
  db.prepare('UPDATE notifications SET last_reconciled_at=? WHERE id=?').run(AT,EID);
  assert.equal(view().notification.state,'unknown');
  assert.equal(view().host_start.state,'unknown');
});

test('an owner check still settling exposes no pickup projection or original recovery pointer',t=>{
  const {store,view}=fixture(t,{state:'delivered',attempt:'attempt_fixture'});
  store.verificationSettling=()=>true;
  assert.equal(view(),undefined);
});

test('pickup state describes the finished result notice, not an earlier or later notice',t=>{
  const {db,view,effect}=fixture(t);
  // An earlier question/blocker wake was accepted; the result notice (EID) is held.
  db.prepare('DELETE FROM notifications WHERE id=?').run(EID);
  db.prepare(`INSERT INTO notifications(id,kind,request_id,created_at,state,attempt_id)
    VALUES ('earlier-question','t3',?,?,'delivered','attempt_question')`).run(ID,AT);
  db.prepare('INSERT INTO notifications(id,kind,request_id,created_at,state) VALUES (?,?,?,?,?)')
    .run(EID,'t3',ID,AT,'pending');
  effect('result',EID,'held','inbox_only:wake_off');
  assert.deepEqual(view().notification,{state:'held',reason:'inbox_only:wake_off'},
    'the earlier accepted question notice does not make the result notice accepted');
  // A later stray body-less notice must not replace the exact result notice either:
  // the delegated delivery obligation names the finished result's notification.
  db.prepare(`INSERT INTO delegated_results(report_id,request_id,fields) VALUES (?,?,'{}')`).run(RECEIPT,ID);
  db.prepare(`INSERT INTO delegated_result_obligations(report_id,request_id,kind,state,operation_id,created_at,updated_at)
    VALUES (?,?,'delivery','open',?,?,?)`).run(RECEIPT,ID,EID,AT,AT);
  db.prepare(`INSERT INTO notifications(id,kind,request_id,created_at,state,attempt_id)
    VALUES ('later-stray','t3',?,?,'delivered','attempt_stray')`).run(ID,AT);
  assert.deepEqual(view().notification,{state:'held',reason:'inbox_only:wake_off'},
    'the exact result notice wins over a later notice');
});
