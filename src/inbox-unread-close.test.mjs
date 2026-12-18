import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Store } from './store.mjs';

// A worker's unread inbox was buried under messages about jobs that had already ended. A message that
// concerns one job closes when that job finishes or is cancelled: it stops counting as unread (and stops
// filling the inbox list) but stays readable by id. A message with no job keeps counting.
const subject='local-principal',worker='dot';
const payload=id=>({schema_version:1,request_id:id,brief:`inbox fixture ${id}`,inputs:[{github_repo:'tnunamak/faravan',base_sha:'9'.repeat(40)}],expected_output:'branch',execution_scope:'implementation'});

function fixture(t) {
  const root=mkdtempSync(path.join(os.tmpdir(),'dalan-inbox-close-'));
  const store=new Store(path.join(root,'store.db'),{capacity:8});
  t.after(()=>{ store.db.close(); rmSync(root,{recursive:true,force:true}); });
  const submit=id=>store.submit(payload(id),{mode:'none'},'','owner',false,null,'normal',null,payload(id),null,worker);
  return {store,submit};
}
const unreadIds=store=>store.listMessages(worker).map(m=>m.message_id);

test('a nudge about a job that finishes no longer counts as unread; a message with no job keeps counting',t=>{
  const {store,submit}=fixture(t);
  submit('job-finishes');
  const claim=store.claim('job-finishes','dot',subject,8);
  const nudge=store.tell('please hurry on this job',null,{requestId:'job-finishes',capability:'owner'});
  const loose=store.tell('a message with no job',worker);
  assert.deepEqual(unreadIds(store).sort(),[nudge.message_id,loose.message_id].sort(),'both count while the job is open');
  assert.deepEqual(store.unreadByKind(worker),{message:2});
  store.finish('job-finishes',claim.claim_id,'completed','done','done',subject,null,worker);
  assert.deepEqual(unreadIds(store),[loose.message_id],'the finished job nudge closes; the jobless message keeps counting');
  assert.deepEqual(store.unreadByKind(worker),{message:1},'unread counts by kind exclude the closed nudge');
  assert.deepEqual(store.listPending(worker).filter(x=>x.kind==='message').map(x=>x.request_id),[loose.message_id],
    'the inbox list itself no longer shows the closed nudge');
  const kept=store.getMessage(nudge.message_id,worker);
  assert.equal(kept.text,'please hurry on this job','a closed message stays readable by id');
  assert.equal(kept.stale,true);
});

test('a nudge about a job that is cancelled no longer counts as unread',t=>{
  const {store,submit}=fixture(t);
  submit('job-cancelled');
  const nudge=store.tell('about the doomed job',null,{requestId:'job-cancelled',capability:'owner'});
  const loose=store.tell('still relevant',worker);
  store.cancel('job-cancelled','owner cancelled it');
  assert.deepEqual(unreadIds(store),[loose.message_id]);
  assert.deepEqual(store.unreadByKind(worker),{message:1});
  assert.equal(store.getMessage(nudge.message_id,worker).text,'about the doomed job','a closed message stays readable by id');
});
