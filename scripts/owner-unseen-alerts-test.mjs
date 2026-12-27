// With no owner alert channel, nothing is sent, but everything the owner would be alerted about is counted and shown.
// Real Store; the status document is what /status serves (attentionStatus) and the line is what `dalan status` prints.
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../src/store.mjs';
import {attentionStatus} from '../src/owner-attention.mjs';
import {OWNER_UNSEEN_KINDS,UNSEEN_SQL,unseenAlerts,unseenCounts,unseenView} from '../src/owner-unseen.mjs';
import {formatStatusSummary,ownerUnseenLine} from '../src/status-summary.mjs';

const dir=mkdtempSync(join(tmpdir(),'owner-unseen-'));
process.on('exit',()=>rmSync(dir,{recursive:true,force:true}));
let now=Date.now(); // attentionStatus reads the real clock, so the store clock must match it or ages grow past the asserted units
const store=new Store(join(dir,'store.sqlite'),{now:()=>now});
const owner='fixture-owner',subject='fixture-subject';
const payload=id=>({schema_version:1,request_id:id,brief:'unseen fixture',inputs:[],execution_scope:'read-only',expected_output:'fixture'});
const open=id=>{store.submit(payload(id),{mode:'none'},null,owner,false,null,'normal',null,payload(id),null,'dot','worker');return store.claim(id,'fixture',subject,10,null,'dot',`acq-${id}`,10000);};
const status=()=>attentionStatus(store.db,null,true,null);
const counts=()=>status().unseen.counts;

test('a bridge with no owner thread counts every alert the owner has not seen, and the line says so',()=>{
  assert.equal(status().channel,'none');
  assert.equal(status().unseen.total,0);
  assert.equal(ownerUnseenLine(status().unseen),null,'nothing unseen prints nothing');

  const note=open('unseen-note');
  store.progress('unseen-note',note.claim_id,'BLOCKED: diff held as private key material',subject,false,'dot');
  const ask=open('unseen-question');
  store.askQuestion('unseen-question',ask.claim_id,'q1','Which fixture?',subject,'dot');
  const done=open('unseen-result');
  store.transaction(()=>store.finishOnce('unseen-result',done.claim_id,'blocked','reason: other, release evidence refused','result',subject,null,'dot'));
  store.db.prepare("INSERT INTO held_followups(request_id,prior_id,owner_hash,submit_body,pass_result,on_failure,state,created_at) VALUES('held-1','unseen-result','h','{}',0,'cancel','held',?)").run(new Date(now-5*3600*1000).toISOString());
  store.db.prepare("INSERT INTO t3_audit(at,call_id,subject,tool,args_summary,result_status) VALUES(?,?,?,?,?,?)").run(new Date(now-3600*1000).toISOString(),'c1','owner','notify_owner','{}','error: no owner thread configured');

  const c=counts();
  assert.deepEqual(Object.keys(c),[...OWNER_UNSEEN_KINDS]);
  for(const kind of OWNER_UNSEEN_KINDS) assert.equal(c[kind],['unresolved_alerts','parked_effects','failed_commands','agent_messages'].includes(kind)?0:1,kind);
  const unseen=status().unseen;
  assert.equal(unseen.total,5);
  assert.equal(unseen.reason,'no_owner_thread');
  assert.ok(unseen.oldest_age_seconds>=3600);
  const text=formatStatusSummary({owner_attention:status(),by_worker:{},counts:[]},{home:'/h'});
  assert.match(text,/Owner alerts not seen: 1 blocked note, 1 blocked result, 1 question, 1 job on hold, 1 refused note \(oldest \d+h\) - no alert channel set; run `dalan inbox` \(counted \d\d:\d\d:\d\d UTC\)$/m,'the line says when the counts were taken');
});

test('the counts drop once the owner answers, reads or settles each item',()=>{
  store.owner('unseen-note',owner);store.note('unseen-note','Proceed; the key is a fixture.');
  assert.equal(counts().blocked_notes,0,'an answered blocker is seen');
  store.owner('unseen-question',owner);store.answerQuestion('unseen-question','q1','Fixture A');
  assert.equal(counts().open_questions,0,'an answered question is seen');
  const consumer=store.db.prepare('SELECT consumer FROM assignments WHERE request_id=?').get('unseen-result').consumer;
  store.db.prepare("INSERT INTO consumption_receipts(request_id,consumer,at,result_digest,path) VALUES('unseen-result',?,?,'d','get')").run(consumer,new Date(now).toISOString());
  assert.equal(counts().blocked_results,0,'a blocked result its consumer took in is seen');
  store.db.prepare("UPDATE held_followups SET state='released' WHERE request_id='held-1'").run();
  assert.equal(counts().held,0);
  now+=8*24*3600*1000;
  assert.equal(unseenAlerts(store.db,now).counts.refused_notes,0,'a refused note ages out of the window');
  assert.deepEqual(unseenAlerts(store.db,now).counts,{blocked_notes:0,blocked_results:0,open_questions:0,held:0,unresolved_alerts:0,parked_effects:0,refused_notes:0,failed_commands:0,agent_messages:0});
});

test('a deleted blocked result is not counted as unseen',()=>{
  const done=open('unseen-deleted');
  store.transaction(()=>store.finishOnce('unseen-deleted',done.claim_id,'blocked','reason: other, will be deleted','result',subject,null,'dot'));
  const before=counts().blocked_results;
  assert.equal(before>=1,true);
  store.deleteJob('unseen-deleted',owner);
  assert.equal(counts().blocked_results,before-1);
});

test('an unread blocked result closes only for a non-cancelled correction',()=>{
  const done=open('unseen-corrected');
  store.transaction(()=>store.finishOnce('unseen-corrected',done.claim_id,'blocked','fixture','result',subject,null,'dot'));
  const before=unseenCounts(store.db,now).counts.blocked_results;
  open('unseen-correction');
  store.db.prepare('INSERT INTO job_revisions(request_id,prior_id,at) VALUES(?,?,?)').run('unseen-correction','unseen-corrected',new Date(now).toISOString());
  assert.equal(unseenCounts(store.db,now).counts.blocked_results,before-1);
  store.db.prepare("UPDATE assignments SET status='cancelled' WHERE request_id='unseen-correction'").run();
  assert.equal(unseenCounts(store.db,now).counts.blocked_results,before);
});

test('with an owner thread the counts stay and the reason is not the missing channel',()=>{
  const ask=open('unseen-question-2');
  store.askQuestion('unseen-question-2',ask.claim_id,'q1','Another?',subject,'dot');
  const withThread=attentionStatus(store.db,'thread-1',true,null);
  assert.equal(withThread.unseen.counts.open_questions,1);
  assert.equal(withThread.unseen.reason,'unread');
});

test('a blocked note is a line that starts with BLOCKED:, the way the worker tools define it',()=>{
  const before=counts().blocked_notes;
  const mid=open('unseen-mid-line');
  store.progress('unseen-mid-line',mid.claim_id,'Not BLOCKED: just quoting the word',subject,false,'dot');
  assert.equal(counts().blocked_notes,before,'BLOCKED: in the middle of a line is not a blocked note');
  const later=open('unseen-later-line');
  store.progress('unseen-later-line',later.claim_id,'Progress so far.\nBLOCKED: need the fixture key',subject,false,'dot');
  const lead=open('unseen-leading-blank');
  store.progress('unseen-leading-blank',lead.claim_id,'  blocked: lower case, after blanks',subject,false,'dot');
  const indented=open('unseen-indented-line');
  store.progress('unseen-indented-line',indented.claim_id,'Progress so far.\n  BLOCKED: need key',subject,false,'dot');
  const cr=open('unseen-cr-line');
  store.progress('unseen-cr-line',cr.claim_id,'Progress so far.\rBLOCKED: need key',subject,false,'dot');
  assert.equal(counts().blocked_notes,before+4,'every note the worker tools forward as blocked is counted');
});

test('a count the bridge could not read is unknown, never zero',()=>{
  const failing={prepare:sql=>{ if(sql===UNSEEN_SQL.blocked_results) throw new Error('database is locked'); return store.db.prepare(sql); }};
  const read=unseenCounts(failing,now);
  assert.equal(read.counts.blocked_results,null);
  assert.deepEqual(read.unknown,['blocked_results']);
  const view=unseenView(read,now);
  assert.deepEqual(view.unknown,['blocked_results']);
  assert.equal(view.total,OWNER_UNSEEN_KINDS.filter(k=>k!=='blocked_results').reduce((sum,k)=>sum+read.counts[k],0));
  assert.match(ownerUnseenLine(view),/could not count blocked results/);
  assert.match(ownerUnseenLine(unseenView({counts:{blocked_notes:0,blocked_results:null,open_questions:0,held:0,unresolved_alerts:0,parked_effects:0,refused_notes:0},oldest_ms:{blocked_notes:null,blocked_results:null,open_questions:null,held:null,refused_notes:null},unknown:['blocked_results']},now)),
    /^Owner alerts not seen: could not count blocked results; run `dalan inbox`$/,'nothing counted but one kind unknown still prints a line');
  const missing={prepare:sql=>{ if(sql===UNSEEN_SQL.held) throw new Error('no such table: held_followups'); return store.db.prepare(sql); }};
  assert.equal(unseenCounts(missing,now).counts.held,0,'a missing table (a minimal database) counts as none');
  assert.equal(unseenCounts(missing,now).unknown,undefined);
});

test('parked alerts are not jobs and non-job inbox dispositions are not held jobs',()=>{
  const streamRef=g=>createHash('sha256').update(`w2-owner-inbox-v1:g${g}`).digest('hex').slice(0,40);
  const before=unseenCounts(store.db,now).counts.held;
  assert.equal(before,0);
  store.db.prepare("INSERT INTO w2_bindings(binding_id,owner_ref,kind,route,generation,enabled,max_unit_cost,created_ms,updated_ms) VALUES('fx-binding','owner','attention','fx-route',1,1,0,?,?)").run(now,now);
  const effect=store.db.prepare("INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,cost,state,ready_ms,expires_ms,reserved_ms,updated_ms) VALUES(?,'owner',?,1,?,'attention','fx-binding',1,'d','r','native',0,?,?,?,?,?)");
  for(const [i,state] of ['held','rejected_before_accept','uncertain','used'].entries())
    effect.run(`fx-${state}`,`fx-req-${state}`,`fx-ev-${state}`,state,now,now+100000,now-9000+i*1000,now);
  const disp=store.db.prepare("INSERT INTO w2_inbox_dispositions(owner_ref,installation_ref,stream_ref,filter,scope_request,event_id,seq,request_id,disposition,first_at,updated_at) VALUES('bridge-local-admin',?,?,?, ?,?,?,NULL,?,?,?)");
  disp.run('bridge-local',streamRef(1),'*','','ev-active',1,'held',now-1000,now);
  disp.run('bridge-local',streamRef(0),'*','','ev-old-gen',2,'held',now-2000,now);
  disp.run('other-install',streamRef(1),'*','','ev-other',3,'parked',now-2000,now);
  disp.run('bridge-local',streamRef(1),'*','some-request','ev-recovery',4,'held',now-2000,now);
  let read=unseenCounts(store.db,now);
  assert.equal(read.counts.held,before,'non-job dispositions and effects are not held jobs');
  assert.equal(read.counts.unresolved_alerts,3,'three unresolved unknown alert conditions remain counted');
  assert.equal(read.oldest_ms.unresolved_alerts,now-9000,'oldest unresolved alert reserved_ms');
  // Re-pair: an active installation at incarnation 2 supersedes the bridge-local generation-1 scope.
  store.db.prepare("INSERT INTO w2_installations(installation_id,owner_ref,harness,incarnation,state,isolation,paired_at_ms) VALUES('fx-install','owner','fx-harness',2,'active','same-uid',?)").run(now);
  assert.equal(unseenCounts(store.db,now).counts.held,before,'old scope not counted after re-pair');
  disp.run('fx-install',streamRef(2),'*','','ev-gen2',5,'parked',now-500,now);
  assert.equal(unseenCounts(store.db,now).counts.held,before,'event without a job remains excluded');
});

test('resolved episode alerts are absent, but unknown and active conditions remain',()=>{
  const before=unseenCounts(store.db,now).counts.unresolved_alerts;
  const started=new Date(now-60000).toISOString();
  const episode=store.db.prepare('INSERT INTO alert_episodes(condition,active,started_at,last_change_at) VALUES(?,?,?,?)');
  episode.run('fixture-over',0,null, new Date(now).toISOString());
  episode.run('fixture-active',1,started,started);
  const effect=store.db.prepare("INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,cost,state,ready_ms,expires_ms,reserved_ms,updated_ms) VALUES(?,'owner','',1,?,'attention','fx-binding',1,'d',?,'native',0,'rejected_before_accept',?,?,?,?)");
  for(const condition of ['fixture-over','fixture-active','fixture-unknown']) {
    const key=`alert:attention:${condition}:${started}`;
    effect.run(condition,key,`condition:${key}`,now,now+10000,now,now);
  }
  assert.equal(unseenCounts(store.db,now).counts.unresolved_alerts,before+2);
});

test('an alert about one job or one offer ends with a decision or a later claim, never with time',()=>{
  const count=()=>unseenCounts(store.db,now).counts.unresolved_alerts, before=count();
  const effect=store.db.prepare("INSERT INTO w2_effects(effect_key,owner_ref,request_id,revision,event_id,action_kind,binding_id,generation,body_digest,root_ref,caller,cost,state,ready_ms,expires_ms,reserved_ms,updated_ms) VALUES(?,'owner','',1,?,'attention','fx-binding',1,'d',?,'native',0,'rejected_before_accept',?,?,?,?)");
  const alert=(key,at=now)=>effect.run(key,key,`condition:${key}`,at,at+10000,at,at);
  const job=open('unseen-uncertain');
  store.transaction(()=>store.finishOnce('unseen-uncertain',job.claim_id,'completed','done','result',subject,null,'dot'));
  store.db.prepare("INSERT INTO notifications(id,kind,request_id,body,state,attempts,next_at,created_at) VALUES('evt_unseen_uncertain','event','unseen-uncertain',NULL,'uncertain_terminal',1,0,?)").run(new Date(now).toISOString());
  alert('alert:uncertain:evt_unseen_uncertain');
  const claimed=Date.parse(store.db.prepare("SELECT claimed_at FROM claims WHERE request_id='unseen-uncertain'").get().claimed_at);
  alert(`claim-offer-stalled:dot:${randomUUID()}`,claimed+1);
  assert.equal(count(),before+2,'nobody decided the job, and the worker has claimed nothing since');
  store.decide('unseen-uncertain','accepted');
  assert.equal(count(),before+1);
  alert(`claim-offer-stalled:dot:${randomUUID()}`,claimed-1);
  assert.equal(count(),before+1,'the worker has claimed a job since this offer');
});

test('multiple held events and follow-up for one open-check job count once; settled check and held wake do not count as jobs',()=>{
  const db=new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE w2_inbox_dispositions(request_id TEXT,first_at INTEGER,disposition TEXT,owner_ref TEXT,filter TEXT,scope_request TEXT,installation_ref TEXT,stream_ref TEXT);
      CREATE TABLE reports(request_id TEXT,receipt_id TEXT);
      CREATE TABLE delegated_result_obligations(report_id TEXT,kind TEXT,state TEXT);
      CREATE TABLE held_followups(request_id TEXT,created_at TEXT,state TEXT);
      CREATE TABLE notifications(request_id TEXT,held_kind TEXT,state TEXT);`);
    const stream=createHash('sha256').update('w2-owner-inbox-v1:g1').digest('hex').slice(0,40);
    const disp=db.prepare("INSERT INTO w2_inbox_dispositions VALUES(?,?,'held','bridge-local-admin','*','','bridge-local',?)");
    disp.run('open',now,stream); disp.run('open',now,stream); disp.run('closed',now,stream);
    db.exec("INSERT INTO reports VALUES('open','r1'),('closed','r2'); INSERT INTO delegated_result_obligations VALUES('r1','verification','open'),('r2','verification','done'); INSERT INTO notifications VALUES('wake','t3','pending');");
    db.prepare("INSERT INTO held_followups VALUES('open',?,'held')").run(new Date(now).toISOString());
    assert.equal(unseenCounts(db,now,['held']).counts.held,1);
  } finally { db.close(); }
});
