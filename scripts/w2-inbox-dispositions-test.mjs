// v3 W2.3: the owner inbox records a disposition per event in the same transaction as the position, and a held event
// (open owner check) never blocks the page.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../src/store.mjs';
import { Workspace } from '../src/workspace.mjs';
import { freezeRequirements, recordFrozenRequirements } from '../src/delegated-frozen-requirements.mjs';

const subject='fixture-subject', worker='dot', repo='fixture/repo';
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'dalan-w2-disp-'));
  const store=new Store(join(dir,'bridge.db'));
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  return store;
}
function start(store,id) {
  const payload={schema_version:1,request_id:id,brief:'disp fixture '+id,inputs:[],execution_scope:'implementation',expected_output:'fixture',scope_paths:['src']};
  store.submit(payload,{mode:'none'},null,'fixture-owner',false,null,'normal',null,payload,null,worker,'worker');
  return store.claim(id,'fixture',subject,10,null,worker,'first',10000);
}
const owner={[repo]:{verification_plan:{id:'plan',version:1,checks:['unit']},checks:{unit:{argv:['node','--test','scripts/example-test.mjs']}}}};
const finish=(store,id)=>{const c=start(store,id);store.finish(id,c.claim_id,'completed','done','done',subject,null,worker);};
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
  Object.assign(Object.create(Workspace.prototype),{store}).finishVerificationNotRun(id,receipt.receipt_id,'verification_materialization_not_scheduled');
};
const ids=page=>page.events.map(e=>e.requestId);
const receiptOf=p=>({position:p.position,through:p.through,limit:p.limit,witness:p.witness});
const rows=store=>store.db.prepare('SELECT request_id,disposition,reason,seq,event_id FROM w2_inbox_dispositions ORDER BY seq').all();
const stateOf=(store,id)=>rows(store).filter(r=>r.request_id===id).map(r=>r.disposition);

test('a held job between two finished jobs does not block the later one; it settles, shows once, then is accepted',t=>{
  const store=fixture(t);
  finish(store,'d_a');
  const receipt=finishChecked(store,'d_b');
  finish(store,'d_c');
  const page=store.readOwnerInboxPage();
  assert.deepEqual(ids(page),['d_a','d_c'],'the later job is readable while the earlier check is open');
  assert.deepEqual(page.held,[{request_id:'d_b',reason:'verification_pending'}]);
  assert.equal(rows(store).length,0,'a read writes no disposition');
  store.acknowledgeOwnerInboxPage(receiptOf(page));
  assert.equal(page.through>0,true);
  assert.equal(store.readOwnerInboxPage().position,page.through,'the position passed the held event');
  assert.deepEqual(stateOf(store,'d_b'),['held','held']);
  assert.deepEqual(stateOf(store,'d_c'),['accepted']);
  const later=store.readOwnerInboxPage();
  assert.deepEqual(later.held,[{request_id:'d_b',reason:'verification_pending'}],'listed on later pages while open');
  settle(store,'d_b',receipt);
  const shown=store.readOwnerInboxPage();
  assert.equal(shown.held,undefined);
  assert.deepEqual(ids(shown),['d_b','d_b'],'shows once per event when the check settles');
  store.acknowledgeOwnerInboxPage(receiptOf(shown));
  assert.deepEqual(stateOf(store,'d_b'),['accepted','accepted']);
  assert.deepEqual(ids(store.readOwnerInboxPage()),[]);
  assert.equal(store.readOwnerInboxPage().held,undefined);
});

test('the dispositions and the position commit together',t=>{
  const store=fixture(t);
  finish(store,'d_a'); finishChecked(store,'d_b');
  const page=store.readOwnerInboxPage();
  const real=store.db.prepare.bind(store.db);
  // Force the position write (the last statement of acknowledge) to throw after the dispositions were written.
  store.db.prepare=sql=>{
    if(/INSERT INTO w2_inbox_positions/.test(sql)) throw new Error('forced_commit_failure');
    return real(sql);
  };
  assert.throws(()=>store.acknowledgeOwnerInboxPage(receiptOf(page)),/forced_commit_failure/);
  store.db.prepare=real;
  assert.equal(rows(store).length,0,'no disposition survives a failed acknowledge');
  assert.equal(store.db.prepare('SELECT count(*) n FROM w2_inbox_positions').get().n,0,'and no position');
  store.acknowledgeOwnerInboxPage(receiptOf(store.readOwnerInboxPage()));
  assert.ok(rows(store).length>0);
});

test('re-reading and re-acknowledging writes no duplicate and no backwards step',t=>{
  const store=fixture(t);
  finish(store,'d_a'); const receipt=finishChecked(store,'d_b'); finish(store,'d_c');
  const page=store.readOwnerInboxPage();
  store.acknowledgeOwnerInboxPage(receiptOf(page));
  const snapshot=JSON.stringify(rows(store));
  assert.deepEqual(store.acknowledgeOwnerInboxPage(receiptOf(page)),{position:page.through,replayed:true});
  store.readOwnerInboxPage(); store.readOwnerInboxPage();
  assert.equal(JSON.stringify(rows(store)),snapshot);
  assert.equal(new Set(rows(store).map(r=>r.event_id)).size,rows(store).length,'one row per event');
  settle(store,'d_b',receipt);
  const shown=store.readOwnerInboxPage();
  store.acknowledgeOwnerInboxPage(receiptOf(shown));
  assert.deepEqual(stateOf(store,'d_b'),['accepted','accepted']);
});

test('a ledger entry never moves backwards, even if the source regresses',async()=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {createW2InboxPositions,migrateW2InboxPositions}=await import('../src/w2-inbox-question.mjs');
  const db=new DatabaseSync(':memory:'); db.exec('CREATE TABLE w2_return_binding(request_id TEXT PRIMARY KEY)'); migrateW2InboxPositions(db);
  const scope={owner:'o',installation:'i',stream:'s',filter:'*'};
  let source={sequence:1,kind:'completed',eventId:'event_1',requestId:'r1',visible:true};
  const positions=createW2InboxPositions({db,authorize:s=>s===scope,readRows:()=>[source],recheck:()=>source});
  const ack=()=>{db.exec('BEGIN');const p=positions.read(scope);positions.acknowledge(scope,{position:p.position,through:p.through,limit:p.limit,witness:p.witness});db.exec('COMMIT');};
  ack();
  assert.equal(db.prepare('SELECT disposition d FROM w2_inbox_dispositions').get().d,'accepted');
  db.exec('DELETE FROM w2_inbox_positions'); // the same event is scanned again, now looking held
  source={...source,visible:false,held:'verification_pending'};
  ack();
  assert.equal(db.prepare('SELECT count(*) n FROM w2_inbox_dispositions').get().n,1);
  assert.equal(db.prepare('SELECT disposition d FROM w2_inbox_dispositions').get().d,'accepted');
});

test('a malformed event is parked, stays listed and does not block later jobs',t=>{
  const store=fixture(t);
  finish(store,'d_a');
  store.db.prepare("INSERT INTO continuing_events(request_id,kind,at,source,reason) VALUES('d_a','working','2032-01-01T00:00:00.000Z','live','question:ask:bad id!')").run();
  finish(store,'d_z');
  const page=store.readOwnerInboxPage();
  assert.deepEqual(page.gaps.map(g=>g.reason),['malformed_event']);
  assert.ok(ids(page).includes('d_z'),'the later job is not blocked');
  store.acknowledgeOwnerInboxPage(receiptOf(page));
  assert.deepEqual(rows(store).filter(r=>r.disposition==='parked').map(r=>r.reason),['malformed_event']);
  const later=store.readOwnerInboxPage();
  assert.deepEqual(later.gaps.map(g=>[g.reason,g.standing]),[['malformed_event',true]],'a parked entry stays listed');
  assert.deepEqual(ids(later),[]);
});
