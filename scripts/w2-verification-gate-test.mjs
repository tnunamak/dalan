// v3 Amendment 3 item 4: no route receives a pending verification promise. The W2 owner projections (the return read, the
// archive read and the owner inbox stream) treat a finished job whose owner check is still open as not yet terminal.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { Workspace } from '../src/workspace.mjs';
import { freezeRequirements, recordFrozenRequirements } from '../src/delegated-frozen-requirements.mjs';
import { readW2Return, readW2Archive } from '../src/w2-return-journal.mjs';
import { formatInbox } from '../src/inbox.mjs';

const subject='fixture-subject', worker='dot', repo='fixture/repo';
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-w2-vgate-'));
  const store=new Store(join(dir,'bridge.db'));
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  return store;
}
function start(store,id) {
  const payload={schema_version:1,request_id:id,brief:'gate fixture '+id,inputs:[],execution_scope:'implementation',expected_output:'fixture',scope_paths:['src']};
  store.submit(payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,worker,'worker');
  return store.claim(id,'fixture',subject,10,null,worker,'first',10000);
}
const owner={[repo]:{verification_plan:{id:'plan',version:1,checks:['unit']},checks:{unit:{argv:['node','--test','scripts/example-test.mjs']}}}};
// A finished job whose owner check obligation is open (the mechanism of the W5 delivery gate tests).
function finishChecked(store,id) {
  const claim=start(store,id);
  store.transaction(()=>recordFrozenRequirements(store.db,id,
    freezeRequirements({execution_scope:'implementation',inputs:[{github_repo:repo,base_sha:'a'.repeat(40)}]},owner)));
  // The owner check needs a sealed candidate; a finish with no change settles at intake (M-342).
  const patch={artifact_id:'art_'+id,kind:'patch',size:17,sha256:'d'.repeat(64)};
  store.db.prepare(`INSERT INTO artifacts(id,request_id,claim_id,kind,path,size,sha256,sealed,created_at,origin_claim_id,origin_epoch)
    VALUES(?,?,?,'patch','fixture-only',17,?,1,?,?,?)`).run(patch.artifact_id,id,claim.claim_id,patch.sha256,store.stamp(),claim.claim_id,claim.epoch);
  const evidence={patch_artifact:patch,diff_bytes:17,diff_sha256:patch.sha256,diff_omissions_total:0};
  const call=()=>store.finish(id,claim.claim_id,'blocked','reason: tests_not_runnable, diagnostic fixture','exact result',subject,evidence,worker);
  const first=call();
  return (first?.reason==='sealed_patch_is_completed'?call():first);
}
const settle=(store,id,receipt)=>{
  const workspace=Object.assign(Object.create(Workspace.prototype),{store});
  workspace.finishVerificationNotRun(id,receipt.receipt_id,'verification_materialization_not_scheduled');
};
const read=(store,id)=>readW2Return(store.db,id,{at:store.nowMs(),now:()=>store.nowMs()});
const ids=page=>page.events.map(e=>e.requestId);

test('a finished job with an open check is not terminal in the W2 return read, and is unchanged once it settles',t=>{
  const store=fixture(t), id='gate-return', receipt=finishChecked(store,id);
  assert.equal(store.verificationSettling(id),true);
  // The internal report is stable, but opening a verification leg must not
  // make it a requester result or extend the ordinary result's original floor.
  const original=store.get(id).report;
  assert.equal(original.receipt_id,receipt.receipt_id);
  assert.deepEqual(original.retention,{kind:'floor',days:30,
    retain_until:new Date(Date.parse(original.created_at)+30*86_400_000).toISOString()});
  const held=read(store,id);
  assert.deepEqual(Object.keys(held).sort(),['horizon','state']);
  assert.equal(held.state,'verification_pending');
  settle(store,id,receipt);
  assert.equal(store.verificationSettling(id),false);
  const done=read(store,id);
  assert.equal(done.state,'terminal');
  assert.equal(done.receipt_id,receipt.receipt_id);
  const settled=store.get(id).report;
  assert.equal(settled.receipt_id,original.receipt_id);
  assert.equal(settled.result,original.result);
  assert.deepEqual(settled.retention,original.retention);
});

test('the W2 archive read refuses while the check is open',t=>{
  const store=fixture(t), id='gate-archive', receipt=finishChecked(store,id);
  const ref={receiptId:receipt.receipt_id,artifactId:'art_x',size:1,sha256:'a'.repeat(64)};
  // With the check open the gate answers before any journal or artifact lookup.
  const queries=[];
  const spy={prepare:sql=>{queries.push(sql);return store.db.prepare(sql);}};
  assert.equal(readW2Archive(spy,id,ref,{at:store.nowMs()}),null);
  assert.ok(!queries.some(q=>q.includes('w2_return_terminal')),'no journal lookup while the check is open');
  settle(store,id,receipt);
  readW2Archive(spy,id,ref,{at:store.nowMs()});
  assert.ok(queries.some(q=>q.includes('w2_return_terminal')),'once settled the read reaches the journal as before');
});

test('the owner inbox lists a job whose check is open as held, never shows it as finished, and does not pass it unseen',t=>{
  const store=fixture(t);
  const finish=id=>{const c=start(store,id);store.finish(id,c.claim_id,'completed','done','done',subject,null,worker);};
  finish('gate_a');
  const receipt=finishChecked(store,'gate_b');
  finish('gate_c');
  const receiptOf=p=>({position:p.position,through:p.through,limit:p.limit,witness:p.witness});
  const page=store.readOwnerInboxPage();
  assert.deepEqual(ids(page),['gate_a','gate_c'],'the held job is not shown as finished; the later job is');
  assert.ok(page.events.every(e=>e.requestId!=='gate_b'));
  assert.deepEqual(page.held,[{request_id:'gate_b',reason:'verification_pending'}],'and it is listed, not skipped silently');
  assert.ok(!(page.skipped??[]).length&&!(page.gaps??[]).length);
  store.acknowledgeOwnerInboxPage(receiptOf(page));
  const second=store.readOwnerInboxPage();
  assert.deepEqual(ids(second),[]);
  assert.deepEqual(second.held,[{request_id:'gate_b',reason:'verification_pending'}],'listed first on every later page while open');
  // The held entry is part of the witness: a read taken while held cannot acknowledge once the hold clears.
  settle(store,'gate_b',receipt);
  assert.throws(()=>store.acknowledgeOwnerInboxPage(receiptOf(second)),/w2_inbox_snapshot_changed/);
  const third=store.readOwnerInboxPage();
  assert.equal(third.held,undefined);
  // The blocked-outcome fixture records its own two events (blocked, then completed); each appears once.
  assert.deepEqual(ids(third),['gate_b','gate_b'],'after the check settles the result appears once per event');
  assert.equal(new Set(third.events.map(e=>e.eventId)).size,2);
  store.acknowledgeOwnerInboxPage(receiptOf(third));
  assert.deepEqual(ids(store.readOwnerInboxPage()),[],'and exactly once');
});

test('dalan inbox prints held entries like gap lines',()=>{
  const text=formatInbox({total:0,items:[],inbox_held:[{request_id:'gate_b',reason:'verification_pending'}]});
  assert.match(text,/held  gate_b  verification_pending/);
});

test('the page witness covers the held entry, so an acknowledgement cannot skip it',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {createW2InboxPositions,migrateW2InboxPositions}=await import('../src/w2-inbox-question.mjs');
  const db=new DatabaseSync(':memory:');
  migrateW2InboxPositions(db);
  const scope={owner:'o',installation:'i',stream:'s',filter:'*'};
  const row=(sequence,extra={})=>({sequence,kind:'completed',eventId:'event_'+sequence,requestId:'r'+sequence,visible:true,...extra});
  let rows;
  const positions=createW2InboxPositions({db,authorize:s=>s===scope,readRows:()=>rows});
  rows=[row(1),row(2,{visible:false,held:'verification_pending'})];
  const heldPage=positions.read(scope);
  rows=[row(1)];
  const plain=positions.read(scope);
  assert.equal(heldPage.through,1);
  assert.notEqual(heldPage.witness,plain.witness,'the held entry is part of what the witness commits to');
  assert.deepEqual(heldPage.held,[{request_id:'r2',reason:'verification_pending'}]);
  db.exec('BEGIN');
  assert.throws(()=>positions.acknowledge(scope,{position:0,through:1,limit:64,witness:heldPage.witness}),/w2_inbox_snapshot_changed/);
  db.exec('ROLLBACK');
});
