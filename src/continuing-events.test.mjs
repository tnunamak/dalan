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
  store.settlement.drain();store.db.close();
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
test('accepted then unstarted loss is not a start; a lapsed lease does not make a parked answer stale',()=>fixture(file=>{
  let time=Date.now();
  const store=new Store(file,{now:()=>time});
  const job='fixture_late_attempt';
  try{
    store.submit(payload(job),none,null,owner);
    const first=store.claim(job,'cli',subject,4,undefined,'dot',undefined,5);
    time+=600000;
    store.abandon(job,{actor:'system',reason:'lease_expired'});
    const next=store.claim(job,'cli-next',subject,4);
    const feed=store.continuingEvents(job,owner);
    const accepts=feed.events.filter(e=>e.kind==='accepted');
    assert.equal(accepts.length,2);
    assert.notEqual(accepts[0].attempt_id,accepts[1].attempt_id);
    assert.equal(feed.events.some(e=>e.kind==='started'),false);
    assert.notEqual(next.claim_id,first.claim_id);

    // A question parks its asking attempt: the lease lapses at once, the answer is still accepted and the next attempt consumes it.
    const parked='fixture_parked_attempt';
    store.submit(payload(parked),none,null,owner);
    const asker=store.claim(parked,'cli',subject,4,undefined,'dot',undefined,5);
    store.askQuestion(parked,asker.claim_id,'ask-one','Which finite fixture?',subject);
    time+=600000;
    const parkedView=store.continuingQuestions(parked,owner)[0];
    assert.equal(parkedView.state,'parked');
    assert(parkedView.expires_at&&Date.parse(parkedView.expires_at)>time);
    store.releaseWorkerClaim(parked,asker.claim_id,asker.epoch,undefined,{subject});
    assert.equal(store.continuingQuestions(parked,owner)[0].state,'parked');
    assert.equal(store.answerQuestion(parked,'ask-one','late but valid').answered,true);
    assert.equal(store.continuingQuestions(parked,owner)[0].state,'input_ready');
    const successor=store.claim(parked,'cli-next',subject,4);
    assert.equal(store.consumeAnswer(parked,successor.claim_id,'ask-one',subject).answer,'late but valid');
  }finally{store.db.close();}
}));
test('answer and decline share owner and epoch fencing, exact replay and closed records',()=>fixture(file=>{
  const store=new Store(file);
  const job='fixture_decision';
  try{
    store.submit(payload(job),none,null,owner);
    const grant=store.claim(job,'cli',subject,4);
    const ask=(g,q,purpose='clarification')=>store.askQuestion(job,g.claim_id,q,'Inert question?',subject,'dot',null,null,purpose);
    const stop=g=>store.releaseWorkerClaim(job,g.claim_id,g.epoch,undefined,{subject});
    // A question parks its run, so each later question is asked by the successor attempt after the answer.
    ask(grant,'q-answer');stop(grant);
    const ans=store.answerQuestion(job,'q-answer','inert answer');
    const second=store.claim(job,'cli',subject,4);
    store.consumeAnswer(job,second.claim_id,'q-answer',subject);
    ask(second,'q-decline');stop(second);
    assert.deepEqual(store.answerQuestion(job,'q-answer','inert answer'),ans);
    assert.throws(()=>store.declineContinuingQuestion(job,'other','q-decline'),/invalid owner capability/);
    const declined=store.declineContinuingQuestion(job,owner,'q-decline');
    assert.deepEqual(store.declineContinuingQuestion(job,owner,'q-decline'),declined);
    assert.throws(()=>store.answerQuestion(job,'q-decline','attempted rewrite',{key:'rewrite'}),/declined/);
    // A human-purpose question is not an ordinary clarification, so the continuing decline refuses it.
    const humanJob='fixture_human_decision';
    store.submit(payload(humanJob),none,null,owner);
    const human=store.claim(humanJob,'cli',subject,4);
    store.askQuestion(humanJob,human.claim_id,'q-human','Inert question?',subject,'dot',null,null,'human_decision');
    assert.throws(()=>store.declineContinuingQuestion(humanJob,owner,'q-human'),/no ordinary clarification/);
    assert.equal(store.questions(job).find(q=>q.question_id==='q-decline').park.state,'declined');
    assert.equal(store.get(job).status,'finished');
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
test('continuingEvents reads its page and projections in one transaction',()=>fixture(file=>{
  const store=new Store(file);
  const job='fixture_snapshot';
  try {
    store.submit(payload(job),none,null,owner);
    let inTransaction=null;
    const view=store.ownerOfferView.bind(store);
    store.ownerOfferView=id=>{inTransaction=store.db.isTransaction;return view(id);};
    const feed=store.continuingEvents(job,owner);
    assert.equal(inTransaction,true);
    assert(feed.events.length>0);
  } finally {store.db.close();}
}));

test('the two-clarification cap counts distinct (job, question) pairs across a rooted chain',()=>fixture(file=>{
  const store=new Store(file);
  const root='fixture_chain_root', next='fixture_chain_next';
  try{
    store.submit(payload(root),none,null,owner);
    let grant=store.claim(root,'cli',subject,4);
    store.askQuestion(root,grant.claim_id,'q1','First?',subject);
    store.releaseWorkerClaim(root,grant.claim_id,grant.epoch,undefined,{subject});
    store.answerQuestion(root,'q1','one');
    grant=store.claim(root,'cli',subject,4);
    store.consumeAnswer(root,grant.claim_id,'q1',subject);
    store.askQuestion(root,grant.claim_id,'q2','Second?',subject);
    store.releaseWorkerClaim(root,grant.claim_id,grant.epoch,undefined,{subject});
    store.answerQuestion(root,'q2','two');
    grant=store.claim(root,'cli',subject,4);
    store.consumeAnswer(root,grant.claim_id,'q2',subject);
    store.finish(root,grant.claim_id,'completed','done','done',subject);
    store.submit(payload(next),{mode:'none'},null,owner,false,null,'normal',null,payload(next),null,undefined,'none','none',
      null,null,next,null,null,null,null,null,null,{prior_id:root,prior_token:owner});
    assert.deepEqual(store.questionLimit(next),{limit:2,used:2,remaining:0});
    const followGrant=store.claim(next,'cli',subject,4);
    // Reusing q1 with new text on a later job of the chain is a third clarification, not a replay.
    assert.throws(()=>store.askQuestion(next,followGrant.claim_id,'q1','A new question reusing the id?',subject),/two clarifications/);
  }finally{store.db.close();}
}));

test('same-owner lost withdrawal replies replay once across reboot; changed key is a typed conflict',()=>fixture(file=>{
  const queued='r091_keyed_withdraw_queued', active='r091_keyed_withdraw_held';
  const firstKey='r091-exact-withdrawal-fixture';
  let store=new Store(file);
  let withdrawn, retained;
  try {
    store.submit(payload(queued),none,null,owner);
    withdrawn=store.cancelIfQueued(queued,{key:firstKey,owner});
    assert.equal(withdrawn.disposition,'withdrawn_while_queued');
    store.submit(payload(active),none,null,owner);
    const claim=store.claim(active,'cli',subject,4);
    retained=store.cancelIfQueued(active,{key:firstKey,owner});
    assert.equal(retained.disposition,'already_accepted');
    assert.equal(retained.offer_at_decision.started_at,null);
    assert.equal(store.get(active).status,'claimed');
    assert.ok(claim.epoch>=1);
  } finally {store.db.close();}
  store=new Store(file);
  try {
    assert.deepEqual(store.cancelIfQueued(queued,{key:firstKey,owner}),withdrawn);
    assert.deepEqual(store.cancelIfQueued(active,{key:firstKey,owner}),retained);
    assert.throws(()=>store.cancelIfQueued(queued,{key:firstKey,owner:'foreign-fixture'}),/invalid owner capability/);
    assert.throws(()=>store.cancelIfQueued(queued,{key:'r091-changed-withdrawal-fixture',owner}),
      error=>error.code==='withdrawal_key_conflict');
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM offer_withdraw_receipts').get().n,2);
    assert.equal(store.continuingEvents(active,owner).events.filter(e=>e.kind==='accepted').length,1);
  } finally {store.db.close();}
}));
