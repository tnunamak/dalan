import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {saveWorkCheckpoint} from './work-recovery.mjs';
import {ownerReportProjection} from './owner-report-return.mjs';

function fixture(t,scope='implementation') {
  const dir=mkdtempSync(join(tmpdir(),'dalan-finish-cont-')), file=join(dir,'db');
  let now=Date.parse('2026-12-01T00:00:00Z'), store=new Store(file,{now:()=>now});
  const id='fixture-job', subject='fixture-subject', worker='dot';
  const p={schema_version:1,request_id:id,brief:'Fixture: preserve the exact first report',inputs:[],execution_scope:scope,expected_output:'fixture'};
  store.submit(p,{mode:'none'},null,'fixture-owner',false,null,'normal',null,p,null,worker,'worker');
  let claim=store.claim(id,'fixture',subject,10,null,worker,'first',10000);
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const finish=(summary='reason: other, time ran out',result='First exact reason.',outcome='blocked')=>store.finish(id,claim.claim_id,outcome,summary,result,subject,null,worker);
  const release=()=>store.releaseWorkerClaim(id,claim.claim_id,claim.epoch,'Saved fixture work.',{subject,worker});
  const count=()=>store.db.prepare('SELECT count(*) n FROM reports WHERE request_id=?').get(id).n;
  return {get store(){return store;},get claim(){return claim;},id,finish,release,count,
    get:()=>store.get(id),checkpoint:(key)=>store.transaction(()=>saveWorkCheckpoint(store,{work:id,claimId:claim.claim_id,subject,worker,connectionId:null},'CHECKPOINT v1: '+JSON.stringify({key,summary:'Finished fixture step.',artifact_ids:[]}))),
    reclaim:()=>{claim=store.claim(id,'fixture',subject,10,null,worker,'next',10000);return claim;},
    reopen:()=>{store.settlement.drain();store.db.close();store=new Store(file,{now:()=>now});},
    advance:ms=>{now+=ms;},sweep:()=>store.sweepStaleLeases()};
}

test('first answer persists evidence; second finish is the one report, duplicate is idempotent',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  assert.equal(f.count(),0);
  assert.equal(f.get().continuation_reason.result,'First exact reason.');
  const second=f.finish('reason: tests_not_runnable, fixture','Second reason.');
  assert.ok(second.receipt_id);
  assert.equal(f.get().report.result,'Second reason.');
  assert.equal(f.get().continuation_reason,undefined);
  assert.equal(f.finish('reason: tests_not_runnable, fixture','Second reason.').receipt_id,second.receipt_id);
  assert.equal(f.count(),1);
});
test('restart before release without a newer checkpoint files first reason once',t=>{
  const f=fixture(t);
  f.checkpoint('before');
  assert.equal(f.finish().deferred,true);
  f.reopen();
  f.release();
  assert.equal(f.get().status,'finished');
  assert.equal(f.get().report.result,'First exact reason.');
  assert.equal(f.count(),1);
});
test('a new checkpoint followed by release continues and preserves first reason',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.checkpoint('after');
  f.release();
  assert.equal(f.get().status,'queued');
  assert.equal(f.count(),0);
  assert.match(f.get().dalan_notice,/goes on in a later turn/);
  assert.equal(f.get().continuation_reason.result,'First exact reason.');
  assert.equal(ownerReportProjection(f.get(),false).continuation_reason,undefined);
  f.reclaim();
  assert.equal(f.finish().deferred,true);
  f.finish();
  assert.equal(f.count(),1);
});
test('reading and explicit scope denial remain terminal',t=>{
  const reading=fixture(t,'read-only');
  assert.ok(reading.finish().receipt_id);
  const denied=fixture(t);
  assert.ok(denied.finish('reason: scope_denied, fixture','Not authorized.').receipt_id);
  const refusal=fixture(t);
  assert.ok(refusal.finish('reason: other, safety refusal','Permission denied.').receipt_id);
});
test('expiry first files the saved report; late duplicate cannot create a second one',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.advance(11000);
  f.sweep();
  assert.equal(f.get().status,'finished');
  assert.equal(f.count(),1);
  assert.equal(f.get().report.result,'First exact reason.');
  assert.equal(f.finish().receipt_id,f.get().report.receipt_id);
  assert.equal(f.count(),1);
});
test('direct takeover after expiry files the saved reason instead of granting a successor',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.advance(11000);
  assert.throws(()=>f.reclaim(),/assignment finished/);
  assert.equal(f.get().status,'finished');
  assert.equal(f.get().report.result,'First exact reason.');
});
test('cancellation drops the kept reason and never files it',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.store.cancel(f.id);
  assert.equal(f.get().status,'cancelled');
  assert.equal(f.count(),0);
  assert.equal(f.get().continuation_reason,undefined);
});
test('expired resume settles first reason rather than creating a new grant',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.advance(11000);
  assert.throws(()=>f.store.resume(f.id,'fixture-subject'),/assignment finished/);
  assert.equal(f.get().report.result,'First exact reason.');
});
test('a prior checkpoint replay cannot serve as a new checkpoint',t=>{
  const f=fixture(t);
  f.checkpoint('old');
  assert.equal(f.finish().deferred,true);
  f.checkpoint('old');
  f.release();
  assert.equal(f.get().status,'finished');
});
test('park remains authoritative; declined question files the saved reason',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.store.askQuestion(f.id,f.claim.claim_id,'fixture-q','Which fixture option?','fixture-subject','dot');
  f.release();
  assert.equal(f.get().status,'queued');
  assert.equal(f.get().waiting_for_question.question_id,'fixture-q');
  assert.equal(f.count(),0);
  f.store.declineContinuingQuestion(f.id,'fixture-owner','fixture-q');
  assert.equal(f.get().status,'finished');
  assert.equal(f.get().report.result,'First exact reason.');
  assert.equal(f.count(),1);
});
test('a parked answer takes precedence over the first continuation',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.store.askQuestion(f.id,f.claim.claim_id,'fixture-q','Which fixture option?','fixture-subject','dot');
  f.release();
  f.store.answerQuestion(f.id,'fixture-q','Use the fixture.',{key:'fixture-key'});
  f.reclaim();
  f.store.consumeAnswer(f.id,f.claim.claim_id,'fixture-q','fixture-subject','dot');
  const done=f.finish('reason: other, still blocked','Second exact reason.');
  assert.ok(done.receipt_id);
  assert.equal(f.get().report.result,'Second exact reason.');
  assert.equal(f.count(),1);
});
