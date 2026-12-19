#!/usr/bin/env node
// v3 T6 (A-46): "Correct or replace the parent before original result delivery ... no automatic stale application or parent
// delivery." and P3-2: default no-switch, the original route is kept. A job that has a newer revision is not sent to its
// parent; its result stays readable (get, inbox) and is marked superseded. Real Store on a SQLite file; a restart is a
// closed Store and a new one on the same file.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, supersededResultReason } from '../src/store.mjs';
import { inboxItem, formatInbox } from '../src/inbox.mjs';

const T1='11111111-2222-4333-8444-555555555551', T2='11111111-2222-4333-8444-555555555552';
const assignment=id=>({schema_version:1,request_id:id,brief:'revised parent fixture',inputs:[],expected_output:'one result',execution_scope:'read-only'});
const meta=(revision,key)=>({objective_key:key,revision,task_kind:'fix',source:'agent'});
// Store.submit arguments: 8 meta, 22 revises.
const submit=(s,id,owner,thread,{m,revises=null}={})=>s.submit(assignment(id),{mode:'t3',threadId:thread},'env-1',owner,false,null,'normal',m,assignment(id),null,undefined,null,'none',null,null,null,null,null,null,null,null,revises);
const pass=message=>console.log(`PASS ${message}`);

const root=fs.mkdtempSync(path.join(process.env.DOT_BRIDGE_TEST_TMP??os.tmpdir(),'rpnd-'));
const file=path.join(root,'bridge.db');
let s=new Store(file);
const restart=()=>{ s.settlement.drain();s.db.close(); s=new Store(file); };
const claim=id=>s.claim(id,'W1','local-principal',100);
const finish=id=>s.finish(id,claim(id).claim_id,'completed','summary','result');
const resultEvent=id=>s.db.prepare("SELECT * FROM notifications WHERE request_id=? AND body IS NULL AND kind IN ('t3','wait') ORDER BY rowid").all(id).map(r=>({...r}));
const route=id=>{ const a=s.db.prepare('SELECT delivery,delivery_adapter,delivery_address,delivery_adapter_version,thread_id,environment_id FROM assignments WHERE request_id=?').get(id); return JSON.stringify({...a}); };
try {
  // ---- Revise before finish: A is revised by B, then A finishes. A's result is not sent and stays readable as superseded.
  submit(s,'job_a_old_0001','oa',T1,{m:meta('r1','ctx:a')});
  const routeA=route('job_a_old_0001');
  submit(s,'job_a_new_0001','nb',T2,{m:meta('r2','ctx:a'),revises:{prior_id:'job_a_old_0001',prior_token:'oa'}});
  assert.equal(route('job_a_old_0001'),routeA,'P3-2: the revision does not rebind the original route');
  assert.notEqual(route('job_a_new_0001'),routeA,'the revision has its own route and the original keeps its own');
  assert.equal(s.get('job_a_old_0001').thread_id,T1);
  finish('job_a_old_0001');
  const [event]=resultEvent('job_a_old_0001');
  assert.equal(resultEvent('job_a_old_0001').length,1);
  assert.deepEqual([event.kind,event.state],['t3','pending'],'the result notification is due before the guard runs');
  assert.ok(s.due().some(n=>n.id===event.id),'store.due() offers it: the guard is at the send gate, startAttempt');
  assert.equal(s.startAttempt(event.id,null),null,'no send attempt starts for a revised job');
  let after=resultEvent('job_a_old_0001')[0];
  assert.deepEqual([after.kind,after.state,after.attempts,after.attempt_id],['wait','pending',0,null],'moved to the wait queue, never attempted');
  assert.equal(after.last_error,supersededResultReason('job_a_new_0001'));
  assert.equal(s.due().some(n=>n.id===event.id),false,'no longer due');
  const got=s.get('job_a_old_0001');
  assert.equal(got.status,'finished'); assert.equal(got.report.outcome,'completed'); assert.equal(got.report.summary,'summary');
  assert.equal(got.revised_by.request_id,'job_a_new_0001','get names the correction');
  const shown=got.delivery.find(d=>d.id===event.id);
  assert.ok(shown,'the held result is listed in get.delivery');
  assert.notEqual(shown.state,'delivered'); assert.notEqual(shown.state,'failed');
  assert.match(shown.last_error??shown.reason??'',/superseded by job_a_new_0001/,'marked superseded, not delivered, failed or lost');
  const inbox=s.ownerInbox('job_a_old_0001');
  assert.deepEqual([inbox.outcome,inbox.superseded_by,inbox.delivered_t3,inbox.delivery_unknown],['completed','job_a_new_0001',false,null],'inbox reads it, marked superseded, not delivered-and-not-failed');
  const item=inboxItem({request_id:'job_a_old_0001',status:'finished',inbox});
  assert.equal(item.superseded_by,'job_a_new_0001'); assert.equal(item.group,'finished_unread','the result stays an unread item to read');
  assert.match(formatInbox({total:1,counts:{finished_unread:1,question:0,undecided:0,cancelled_unread:0,held_wake:0},items:[item]}),/superseded by job_a_new_0001/);
  pass('revise before finish: no send, readable as superseded, route unchanged');

  // ---- Exact retry and restart never send it later.
  assert.equal(s.startAttempt(event.id,null),null,'a retry of the send does not start an attempt');
  const before=JSON.stringify(resultEvent('job_a_old_0001'));
  restart();
  assert.equal(s.due().some(n=>n.id===event.id),false,'a restart does not make it due');
  assert.equal(s.startAttempt(event.id,null),null);
  assert.equal(JSON.stringify(resultEvent('job_a_old_0001')),before,'restart and retry change nothing');
  assert.equal(route('job_a_old_0001'),routeA,'the route survives a restart');
  // A held notification put back to its first kind (releaseHeld restores held_kind) meets the same fence.
  s.db.prepare("UPDATE notifications SET kind='t3',state='pending',next_at=0 WHERE id=?").run(event.id);
  assert.equal(s.startAttempt(event.id,null),null,'restoring the row to the send queue still does not send');
  assert.equal(s.db.prepare('SELECT kind FROM notifications WHERE id=?').get(event.id).kind,'wait');
  pass('an exact retry or restart does not send the revised job result later');

  // ---- The revision's own result is delivered normally.
  finish('job_a_new_0001');
  const own=resultEvent('job_a_new_0001')[0];
  assert.equal(own.kind,'t3');
  const attempt=s.startAttempt(own.id,null);
  assert.ok(attempt,'the correction (no newer revision) starts a send attempt');
  s.finishAttempt(own.id,attempt.attempt_id,'delivered');
  assert.equal(resultEvent('job_a_new_0001')[0].state,'delivered');
  assert.equal(s.get('job_a_new_0001').thread_id,T2);
  pass("the revision's own result is delivered normally, to its own route");

  // ---- Finish before revise: the original delivery happened before the correction and is unaffected.
  submit(s,'job_c_old_0001','oc',T1,{m:meta('r1','ctx:c')});
  finish('job_c_old_0001');
  const cEvent=resultEvent('job_c_old_0001')[0];
  const cAttempt=s.startAttempt(cEvent.id,null);
  assert.ok(cAttempt,'no revision yet: the send starts');
  s.finishAttempt(cEvent.id,cAttempt.attempt_id,'delivered');
  const routeC=route('job_c_old_0001');
  submit(s,'job_c_new_0001','nc',T1,{m:meta('r2','ctx:c'),revises:{prior_id:'job_c_old_0001',prior_token:'oc'}});
  const c=resultEvent('job_c_old_0001');
  assert.deepEqual([c.length,c[0].kind,c[0].state],[1,'t3','delivered'],'a later correction leaves the delivered result delivered');
  assert.equal(s.get('job_c_old_0001').revised_by.request_id,'job_c_new_0001');
  assert.equal(route('job_c_old_0001'),routeC);
  restart();
  assert.equal(resultEvent('job_c_old_0001')[0].state,'delivered','and across a restart');
  pass('finish before revise: the original delivery is unaffected');

  // ---- A withdrawn correction supersedes nothing, so the original result is sent as before.
  s.cancel('job_c_new_0001','tidy the queue: the claim order serves the oldest job first');
  submit(s,'job_d_old_0001','od',T1,{m:meta('r1','ctx:d')});
  submit(s,'job_d_new_0001','nd',T1,{m:meta('r2','ctx:d'),revises:{prior_id:'job_d_old_0001',prior_token:'od'}});
  s.cancel('job_d_new_0001','withdrawn');
  finish('job_d_old_0001');
  assert.ok(s.startAttempt(resultEvent('job_d_old_0001')[0].id,null),'a cancelled correction does not hold the original result');
  pass('a withdrawn correction does not hold the original result');
  console.log('PASS revised-parent-no-delivery');
} finally { try { s.db.close(); } catch {} fs.rmSync(root,{recursive:true,force:true}); }
