// v3:16, P6 and T14/P3: a delivery or start receipt that was not observed stays an unknown on every read surface.
// No surface may turn it into "not delivered", "failed" or "never started", or leave the field out.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { formatGetSummary } from '../src/get-summary.mjs';
import { buildInbox, formatInbox, inboxItem } from '../src/inbox.mjs';
import { readPage } from '../src/read-api.mjs';

const worker='dot', subject='fixture-subject', reason='transcript_marker_not_found';
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-unknown-receipt-'));
  const file=join(dir,'bridge.sqlite');
  const store=new Store(file);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  return {store,file};
}
function finishedJob(store,id) {
  const payload={schema_version:1,request_id:id,brief:'Record an unknown receipt fixture',inputs:[],
    execution_scope:'implementation',expected_output:'fixture',scope_paths:['src']};
  store.submit(payload,{mode:'t3',threadId:'fixture-thread-0001'},'fixture-env','fixture-owner',false,null,'normal',null,payload,null,worker,'worker');
  const claim=store.claim(id,'fixture',subject,10,null,worker,'first',10000);
  store.finish(id,claim.claim_id,'completed','ok','exact result',subject,null,worker);
  return store.db.prepare("SELECT id FROM notifications WHERE request_id=? AND kind='t3' AND body IS NULL").get(id).id;
}
// The store's own end state for a result notice whose delivery could not be confirmed and aged out.
const makeUncertain=(store,noticeId,state)=>store.db.prepare(
  "UPDATE notifications SET state=?,uncertain_reason=?,attempts=1,attempt_started_at=?,terminal_at=?,terminal_reason=? WHERE id=?")
  .run(state,reason,store.stamp(),state==='uncertain_terminal'?store.stamp():null,state==='uncertain_terminal'?reason:null,noticeId);

// One walk over every JSON value an owner or requester reads: a negative claim anywhere fails the test.
function assertNoNegative(value,where) {
  const text=JSON.stringify(value);
  assert.doesNotMatch(text,/"(?:notice_)?delivered":false/,`${where} says delivered=false`);
  assert.doesNotMatch(text,/"delivery":"(?:failed|not_delivered|undelivered)"/,`${where} says the delivery failed`);
  assert.doesNotMatch(text,/never[ _]started/i,`${where} says the work never started`);
}

for(const state of ['uncertain','uncertain_terminal']) {
  test(`a ${state} result notice reads as unknown, with its reason and the inbox as recovery, on every surface`,t=>{
    const {store,file}=fixture(t),id=`unknown-delivery-${state}`;
    const notice=finishedJob(store,id);
    makeUncertain(store,notice,state);
    const expected={delivery:'unknown',uncertain_reason:reason,recover:'inbox'};

    const got=store.get(id);
    // `dalan get --json`, `dalan wait` and the MCP dalan_result tool all return this record.
    assert.equal(got.result_delivery.delivery_state,state,'the stored state stays visible');
    assert.deepEqual({delivery:got.result_delivery.delivery,uncertain_reason:got.result_delivery.uncertain_reason,recover:got.result_delivery.recover},expected);
    assert.equal(got.result_delivery.acknowledgment,'not_observed');
    assert.deepEqual(got.delivery.map(row=>[row.kind,row.state,row.uncertain_reason]),[['t3',state,reason]]);
    assertNoNegative(got.result_delivery,'get result_delivery');

    const summary=formatGetSummary(got,{id,cli:'dalan'});
    assert.match(summary,new RegExp(`Result delivery: unknown \\(${reason}\\)\\. The result is recoverable: dalan inbox`));
    assertNoNegative(summary,'get summary');

    // `dalan inbox`, `dalan status` notices and the MCP dalan_inbox tool read the owner state.
    const owner=store.ownerInbox(id);
    assert.equal(owner.delivered_t3,false,'the bridge still does not claim a confirmed delivery');
    assert.deepEqual(owner.delivery_unknown,expected);
    const item=inboxItem({request_id:id,status:'finished',inbox:owner});
    assert.equal(item.group,'finished_unread','the result stays recoverable through the inbox');
    assert.equal(item.notice_delivered,null,'unknown is not false');
    assert.deepEqual(item.notice_delivery,expected);
    const box=buildInbox([{request_id:id,status:'finished',inbox:owner}],'native');
    assert.deepEqual(box.items[0].notice_delivery,expected);
    assert.equal(box.delivered_t3,0);
    const line=formatInbox(box);
    assert.match(line,new RegExp(`notice delivery unknown: ${reason}; the result is recoverable here`));
    assertNoNegative({item,box,line},'inbox');

    // `dalan jobs`
    const jobs=readPage(file,'jobs',{limit:10,since:null}).jobs;
    assert.deepEqual(jobs.find(job=>job.request_id===id).result_delivery,expected);
    assertNoNegative(jobs,'jobs');

    // `dalan status` names the notice in its own uncertain lists; it does not report a failure.
    const status=store.status();
    const listed=state==='uncertain_terminal'?status.uncertain_terminal_deliveries.map(row=>row.id):[];
    if(state==='uncertain_terminal') assert.deepEqual(listed,[notice]);
    else assert.equal(status.uncertain_deliveries,1);
    assertNoNegative({uncertain_deliveries:status.uncertain_deliveries,uncertain_terminal_deliveries:status.uncertain_terminal_deliveries},'status');
  });
}

test('a delivered notice and a pending notice never read as unknown',t=>{
  const {store,file}=fixture(t);
  const delivered=finishedJob(store,'known-delivered'), pending=finishedJob(store,'known-pending');
  store.db.prepare("UPDATE notifications SET state='delivered',attempts=1,attempt_started_at=? WHERE id=?").run(store.stamp(),delivered);
  assert.equal(store.get('known-delivered').result_delivery.delivery,undefined);
  assert.equal(store.ownerInbox('known-delivered').delivery_unknown,null);
  assert.equal(store.get('known-pending').result_delivery.delivery,undefined);
  assert.equal(inboxItem({request_id:'known-delivered',status:'finished',inbox:store.ownerInbox('known-delivered')}).notice_delivered,true);
  for(const job of readPage(file,'jobs',{limit:10,since:null}).jobs) assert.equal(Object.hasOwn(job,'result_delivery'),false,job.request_id);
  assert.ok(pending);
});

test('a job with no start receipt reads start unknown, and an observed start reads observed',t=>{
  const {store,file}=fixture(t);
  const id='no-start-receipt';
  finishedJob(store,id);
  const got=store.get(id);
  assert.equal(got.timing.first_substantive_at,null);
  assert.equal(got.timing.start_receipt,'unknown');
  assert.match(formatGetSummary(got,{id,cli:'dalan'}),/Work started: unknown \(no start receipt observed\)/);
  assert.equal(readPage(file,'jobs',{limit:10,since:null}).jobs.find(job=>job.request_id===id).start_receipt,'unknown');
  assertNoNegative({timing:got.timing,summary:formatGetSummary(got,{id,cli:'dalan'})},'start receipt');

  const started='observed-start';
  const payload={schema_version:1,request_id:started,brief:'Record an observed start',inputs:[],execution_scope:'implementation',expected_output:'fixture',scope_paths:['src']};
  store.submit(payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,worker,'worker');
  const claim=store.claim(started,'fixture',subject,10,null,worker,'first',10000);
  store.recordToolActivity(started,subject,worker,'run_check',{workspace:true,claimId:claim.claim_id});
  assert.equal(store.get(started).timing.start_receipt,'observed');
  assert.equal(readPage(file,'jobs',{limit:10,since:null}).jobs.find(job=>job.request_id===started).start_receipt,'observed');
});
