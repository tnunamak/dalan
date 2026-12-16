// With no owner alert channel, nothing is sent, but everything the owner would be alerted about is counted and shown.
// Real Store; the status document is what /status serves (attentionStatus) and the line is what `dalan status` prints.
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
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
  for(const kind of OWNER_UNSEEN_KINDS) assert.equal(c[kind],1,kind);
  const unseen=status().unseen;
  assert.equal(unseen.total,5);
  assert.equal(unseen.reason,'no_owner_thread');
  assert.ok(unseen.oldest_age_seconds>=3600);
  const text=formatStatusSummary({owner_attention:status(),by_worker:{},counts:[]},{home:'/h'});
  assert.match(text,/Owner alerts not seen: 1 blocked note, 1 blocked result, 1 question, 1 held, 1 refused note \(oldest \d+h\) - no alert channel set; run `dalan inbox` \(counted \d\d:\d\d:\d\d UTC\)$/m,'the line says when the counts were taken');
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
  assert.deepEqual(unseenAlerts(store.db,now).counts,{blocked_notes:0,blocked_results:0,open_questions:0,held:0,refused_notes:0});
});

test('a deleted blocked result is not counted as unseen',()=>{
  const done=open('unseen-deleted');
  store.transaction(()=>store.finishOnce('unseen-deleted',done.claim_id,'blocked','reason: other, will be deleted','result',subject,null,'dot'));
  const before=counts().blocked_results;
  assert.equal(before>=1,true);
  store.deleteJob('unseen-deleted',owner);
  assert.equal(counts().blocked_results,before-1);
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
  assert.match(ownerUnseenLine(unseenView({counts:{blocked_notes:0,blocked_results:null,open_questions:0,held:0,refused_notes:0},oldest_ms:{blocked_notes:null,blocked_results:null,open_questions:null,held:null,refused_notes:null},unknown:['blocked_results']},now)),
    /^Owner alerts not seen: could not count blocked results; run `dalan inbox`$/,'nothing counted but one kind unknown still prints a line');
  const missing={prepare:sql=>{ if(sql===UNSEEN_SQL.held) throw new Error('no such table: held_followups'); return store.db.prepare(sql); }};
  assert.equal(unseenCounts(missing,now).counts.held,0,'a missing table (a minimal database) counts as none');
  assert.equal(unseenCounts(missing,now).unknown,undefined);
});
