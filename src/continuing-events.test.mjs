import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {Store} from './store.mjs';
function fixture(fn){
  const root=mkdtempSync(join(tmpdir(),'dalan-event-fixture-')), file=join(root,'store.db');
  try{return fn(file);}finally{rmSync(root,{recursive:true,force:true});}
}
const payload=id=>({schema_version:1,request_id:id,brief:'Synthetic case',inputs:[],execution_scope:'read-only',expected_output:'text'});
const none={mode:'none'}, owner='fixture-owner',subject='fixture-worker';
test('old retained history is backfilled as history only; a filtered empty page advances',()=>fixture(file=>{
  let store=new Store(file);
  const job='fixture_reconnect';
  store.submit(payload(job),none,null,owner);
  const grant=store.claim(job,'cli',subject,4);
  store.progress(job,grant.claim_id,'Inert historical progress note',subject);
  store.db.exec(`DROP TRIGGER continuing_events_follow_lifecycle; DROP TRIGGER continuing_events_prune_lifecycle;
    DROP TABLE continuing_events; DROP TABLE continuing_question_declines;
    DELETE FROM bridge_state WHERE key='continuing-events-backfill-v1';`);
  store.db.close();
  store=new Store(file);
  try{
    assert.throws(()=>store.continuingEvents(job,'different owner'),/invalid owner capability/);
    const first=store.continuingEvents(job,owner,{limit:1,kind:'accepted'});
    assert.deepEqual(first.events,[]);
    assert.equal(first.has_more,true);
    assert(first.next_cursor>0);
    const second=store.continuingEvents(job,owner,{after:first.next_cursor,limit:1,kind:'accepted'});
    assert.equal(second.events[0].kind,'accepted');
    assert.equal(second.events[0].source,'backfill');
    assert.equal(second.current_attempt_id,second.events[0].attempt_id);
    assert.notEqual(second.current_attempt_id,grant.claim_id);
    assert.equal(second.offer.state,'accepted');
    assert.equal(second.offer.started_at,null);
    store.recordToolActivity(job,subject,'dot','read_file',{workspace:true,claimId:grant.claim_id});
    const after=store.continuingEvents(job,owner,{after:second.next_cursor});
    assert.deepEqual(after.events.map(e=>e.kind),['progress','started']);
    assert(after.events.every(e=>e.attempt_id===second.current_attempt_id));
    assert.equal(after.offer.state,'started');
    assert(!JSON.stringify(after).includes('Inert historical progress note'));
  }finally{store.db.close();}
}));
test('accepted then unstarted loss is not a start; stale attempts cannot answer',()=>fixture(file=>{
  let time=Date.now();
  const store=new Store(file,{now:()=>time});
  // The owner opted dot into recovery without stop proof, so this lease expiry requeues the job for a new attempt.
  store.limits={...store.limits,workerRecoverWithoutStopProof:{dot:true}};
  const job='fixture_late_attempt';
  try{
    store.submit(payload(job),none,null,owner);
    const first=store.claim(job,'cli',subject,4,undefined,'dot',undefined,5);
    store.askQuestion(job,first.claim_id,'ask-one','Which finite fixture?',subject);
    time+=600000;
    assert.equal(store.continuingQuestions(job,owner)[0].state,'timed_out');
    assert.throws(()=>store.declineContinuingQuestion(job,owner,'ask-one'),/expired|earlier grant/);
    store.abandon(job,{actor:'system',reason:'lease_expired'});
    const next=store.claim(job,'cli-next',subject,4);
    const feed=store.continuingEvents(job,owner);
    const accepts=feed.events.filter(e=>e.kind==='accepted');
    assert.equal(accepts.length,2);
    assert.notEqual(accepts[0].attempt_id,accepts[1].attempt_id);
    assert.equal(feed.events.some(e=>e.kind==='started'),false);
    assert.equal(store.continuingQuestions(job,owner)[0].state,'superseded');
    assert.notEqual(next.claim_id,first.claim_id);
    assert.throws(()=>store.answerQuestion(job,'ask-one','late'),/earlier grant/);
  }finally{store.db.close();}
}));
test('answer and decline share owner and epoch fencing, exact replay and closed records',()=>fixture(file=>{
  const store=new Store(file);
  const job='fixture_decision';
  try{
    store.submit(payload(job),none,null,owner);
    const grant=store.claim(job,'cli',subject,4);
    const ask=(q,purpose='clarification')=>store.askQuestion(job,grant.claim_id,q,'Inert question?',subject,'dot',null,null,purpose);
    ask('q-answer');ask('q-decline');ask('q-human','human_decision');
    const ans=store.answerQuestion(job,'q-answer','inert answer');
    assert.deepEqual(store.answerQuestion(job,'q-answer','inert answer'),ans);
    assert.throws(()=>store.declineContinuingQuestion(job,'other','q-decline'),/invalid owner capability/);
    assert.throws(()=>store.declineContinuingQuestion(job,owner,'q-human'),/no ordinary clarification/);
    const declined=store.declineContinuingQuestion(job,owner,'q-decline');
    assert.deepEqual(store.declineContinuingQuestion(job,owner,'q-decline'),declined);
    assert.throws(()=>store.answerQuestion(job,'q-decline','attempted rewrite'),/declined/);
    assert.deepEqual(store.consumeAnswer(job,grant.claim_id,'q-decline',subject),
      {question_id:'q-decline',answer:null,duplicate:false,disposition:'declined'});
    assert.equal(store.continuingQuestions(job,owner).find(q=>q.question_id==='q-decline').consumed,true);
    const kinds=store.continuingEvents(job,owner).events.map(e=>e.kind);
    assert.equal(kinds.filter(k=>k==='question_answered').length,1);
    assert.equal(kinds.filter(k=>k==='question_declined').length,1);
  }finally{store.db.close();}
}));

test('worker acceptance and owner result acceptance are separate events',()=>fixture(file=>{
  const store=new Store(file);
  const job='fixture_result_acceptance';
  try {
    store.submit(payload(job),none,null,owner);
    const grant=store.claim(job,'cli',subject,4);
    store.finish(job,grant.claim_id,'completed','Inert completed result','Inert result text',subject);
    store.decide(job,'accepted');
    const feed=store.continuingEvents(job,owner).events;
    assert.equal(feed.filter(event=>event.kind==='accepted').length,1);
    const decision=feed.find(event=>event.kind==='result_accepted');
    assert(decision);
    const completion=feed.find(event=>event.kind==='completed');
    assert.equal(decision.attempt_id,completion.attempt_id);
    assert(decision.seq>completion.seq);
    assert.deepEqual(store.continuingEvents(job,owner,{kind:'result_accepted'}).events,[decision]);
  } finally {store.db.close();}
}));
