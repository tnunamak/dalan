import assert from 'node:assert/strict';
import {test} from 'node:test';
import {spawnSync} from 'node:child_process';
import {mkdirSync,mkdtempSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {saveWorkCheckpoint} from './work-recovery.mjs';
import {ownerReportProjection,REPORT_NOTICE} from './owner-report-return.mjs';
import {formatGetSummary} from './get-summary.mjs';
import {projectWorkerStatus} from './worker-status-read.mjs';
import {bridge} from './test-support/running-bridge.mjs';
import {seedPinnedFixtureMirror} from './test-support/pinned-fixture-mirror.mjs';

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
  return {get store(){return store;},get claim(){return claim;},dir,id,finish,release,count,
    get:()=>store.get(id),checkpoint:(key,summary='Finished fixture step.')=>store.transaction(()=>saveWorkCheckpoint(store,{work:id,claimId:claim.claim_id,subject,worker,connectionId:null},'CHECKPOINT v1: '+JSON.stringify({key,summary,artifact_ids:[]}))),
    reclaim:()=>{claim=store.claim(id,'fixture',subject,10,null,worker,'next-'+claim.epoch,10000);return claim;},
    resume:()=>{claim=store.resume(id,subject);return claim;},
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
test('the first reason also survives a saved step and then a declined question',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.checkpoint('after');
  f.store.askQuestion(f.id,f.claim.claim_id,'fixture-q','Which fixture option?','fixture-subject','dot');
  f.release();
  assert.equal(f.get().status,'queued');
  f.store.declineContinuingQuestion(f.id,'fixture-owner','fixture-q');
  assert.equal(f.get().report.result,'First exact reason.');
  assert.equal(f.count(),1);
});
test('a saved step, then an answered question: the job goes on and can give one more first reason',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.checkpoint('after');
  f.store.askQuestion(f.id,f.claim.claim_id,'fixture-q','Which fixture option?','fixture-subject','dot');
  f.release();
  f.store.answerQuestion(f.id,'fixture-q','Use the fixture.',{key:'fixture-key'});
  f.reclaim();
  f.store.consumeAnswer(f.id,f.claim.claim_id,'fixture-q','fixture-subject','dot');
  assert.equal(f.get().continuation_reason.state,'continued');
  assert.equal(f.finish().deferred,true);
  assert.equal(f.count(),0);
});
for(const saved of [false,true]) test(`an answer that comes before the asking run lets go is not lost${saved?', also after a saved step':''}`,t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  if(saved)f.checkpoint('after');
  f.store.askQuestion(f.id,f.claim.claim_id,'fixture-q','Which fixture option?','fixture-subject','dot');
  f.store.answerQuestion(f.id,'fixture-q','Use the fixture.',{key:'fixture-key'});
  f.release();
  assert.equal(f.get().status,'queued');
  assert.equal(f.count(),0);
  assert.equal(f.get().continuation_reason.result,'First exact reason.');
  assert.equal(f.get().continuation_reason.state,'pending');
  f.reclaim();
  assert.equal(f.store.consumeAnswer(f.id,f.claim.claim_id,'fixture-q','fixture-subject','dot').answer,'Use the fixture.');
  assert.equal(f.get().continuation_reason.state,'continued');
});
test('an answer that nobody reads in time ends with the first reason, whichever came first, answer or release',t=>{
  for(const saved of [false,true]) for(const answerFirst of [false,true]) {
    const f=fixture(t);
    f.finish();
    if(saved)f.checkpoint('after');
    f.store.askQuestion(f.id,f.claim.claim_id,'fixture-q','Which fixture option?','fixture-subject','dot');
    const answer=()=>f.store.answerQuestion(f.id,'fixture-q','Use the fixture.',{key:'fixture-key'});
    if(answerFirst){answer();f.release();}else{f.release();answer();}
    f.advance(f.store.settlement.config.horizonMs+60*60*1000);
    f.store.settlement.drain();
    assert.equal(f.get().status,'finished',`${saved} ${answerFirst}`);
    assert.match(f.get().report.result,/First exact reason\./);
    assert.equal(f.count(),1);
  }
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

test('an expired answered park resumes only after verified stop and settles the prior reason',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  const prior=f.claim.epoch;
  f.store.askQuestion(f.id,f.claim.claim_id,'fixture-resume-q','Which fixture option?','fixture-subject','dot');
  f.store.answerQuestion(f.id,'fixture-resume-q','Use fixture.',{key:'fixture-resume-key'});
  f.store.transaction(()=>f.store.resolveStopUnprovedInTransaction(f.id,f.claim.claim_id,'stop_proved','observer:fixture'));
  f.advance(11000);
  f.resume();
  f.store.consumeAnswer(f.id,f.claim.claim_id,'fixture-resume-q','fixture-subject','dot');
  assert.equal(f.claim.epoch,prior+1);
  assert.equal(f.get().continuation_reason.state,'continued');
  assert.equal(f.count(),0);
  f.checkpoint('step','A new fixture step.');
  assert.equal(f.finish().deferred,true);
  assert.ok(f.finish().receipt_id);
});

test('decline during a still held parked question keeps the first exact reason',t=>{
  const f=fixture(t);
  assert.equal(f.finish().deferred,true);
  f.store.askQuestion(f.id,f.claim.claim_id,'fixture-q','Which fixture option?','fixture-subject','dot');
  const hold=f.store.stopUnprovedHold(f.id,f.claim.claim_id);
  assert.ok(hold);
  f.store.declineContinuingQuestion(f.id,'fixture-owner','fixture-q');
  assert.equal(f.get().status,'finished');
  assert.match(f.get().report.result,/First saved worker reason \(quoted worker output\): .*"First exact reason\."/);
  assert.equal(f.count(),1);
  assert.ok(f.store.stopUnprovedHold(f.id,f.claim.claim_id));
});

test('the same checkpoint under a new key does not continue a job',t=>{
  const f=fixture(t);
  f.checkpoint('one');
  assert.equal(f.finish().deferred,true);
  f.checkpoint('two');
  f.release();
  assert.equal(f.get().status,'finished');
  assert.equal(f.get().report.result,'First exact reason.');
});

test('a schema 92 database from an earlier release gets the additions, keeps its number and is not copied first',t=>{
  const f=fixture(t);
  f.store.db.exec("DROP TABLE finish_continuations; DROP TABLE agent_messages; DROP INDEX messages_in_reply_to; ALTER TABLE messages DROP COLUMN in_reply_to; ALTER TABLE claims DROP COLUMN lease_renewed_at; PRAGMA user_version=92;");
  f.reopen();
  const db=()=>f.store.db, version=()=>db().prepare('PRAGMA user_version').get().user_version,
    additions=()=>db().prepare("SELECT name,rootpage,sql FROM sqlite_master WHERE tbl_name IN ('finish_continuations','agent_messages') ORDER BY name").all();
  assert.equal(version(),92);
  for(const [table,column] of [['finish_continuations','report_json'],['agent_messages','message_id'],['messages','in_reply_to'],['claims','lease_renewed_at']])
    assert.ok(db().prepare('SELECT 1 FROM pragma_table_info(?) WHERE name=?').get(table,column),`${table}.${column}`);
  assert.deepEqual(readdirSync(f.dir).filter(name=>name.endsWith('.bak')),[]);
  assert.equal(f.get().status,'claimed');
  assert.equal(f.finish().deferred,true);
  const before=additions();
  f.reopen();
  assert.deepEqual(additions(),before,'a later start makes nothing again');
  assert.equal(f.get().continuation_reason.result,'First exact reason.');
});

test('a job that an earlier release ended does not show its old reason as open',t=>{
  const f=fixture(t), rows=()=>f.store.db.prepare('SELECT count(*) n FROM finish_continuations').get().n;
  assert.equal(f.finish().deferred,true);
  // An earlier release files the report and does not know the table.
  const row=f.store.db.prepare('SELECT * FROM finish_continuations').get();
  f.finish('reason: tests_not_runnable, fixture','Second reason.');
  assert.equal(rows(),0);
  f.store.db.prepare(`INSERT INTO finish_continuations(${Object.keys(row).join()}) VALUES(${Object.keys(row).map(()=>'?').join()})`).run(...Object.values(row));
  f.reopen();
  assert.equal(rows(),0);
  assert.equal(f.get().continuation_reason,undefined);
  assert.equal(f.get().report.result,'Second reason.');
});

test('distinct checkpoint evidence continues across many turns; repeating one ends with the saved reason',t=>{
  const f=fixture(t);
  f.store.limits={...f.store.limits,handbackCap:1};
  for(let i=0;i<4;i++){
    assert.equal(f.finish().deferred,true);
    f.checkpoint('unique-'+i,'Finished independent fixture step '+i);
    f.release();
    assert.equal(f.get().status,'queued');
    assert.equal(f.store.db.prepare('SELECT continued_with_checkpoint FROM finish_continuations WHERE request_id=? AND claim_id=?').get(f.id,f.claim.claim_id).continued_with_checkpoint,1);
    f.reclaim();
  }
  assert.equal(f.finish().deferred,true);
  f.checkpoint('repeat','Finished independent fixture step 3');
  f.release();
  assert.equal(f.get().status,'finished');
  assert.equal(f.count(),1);
});

test('only the exact owner reads the kept reason, and it is marked as worker text',t=>{
  const f=fixture(t);
  f.finish('reason: other, FIRST_SUMMARY','FIRST_RESULT');
  const row=f.get();
  const owner=ownerReportProjection(row,true);
  assert.equal(owner.continuation_reason.result,'FIRST_RESULT');
  assert.equal(owner.continuation_reason.report_text_is,REPORT_NOTICE);
  const words=formatGetSummary(owner,{id:f.id,cli:'dalan'});
  assert.match(words,/Kept first reason \(not a final report\)/);
  assert.match(words,/FIRST_RESULT/);
  const other=ownerReportProjection(row,false);
  assert.doesNotMatch(JSON.stringify(other),/FIRST_/);
  assert.doesNotMatch(formatGetSummary(other,{id:f.id,cli:'dalan'}),/FIRST_|Kept first reason/);
  // The worker that holds the job, and one that does not.
  f.store.destinationProfile=()=>({legacy:true});
  const authority={claimId:f.claim.claim_id,subject:'fixture-subject',worker:'dot',connectionId:null};
  let held=0;
  assert.doesNotMatch(JSON.stringify(projectWorkerStatus(f.store,row,authority,()=>{held++;return row;})),/FIRST_/);
  assert.equal(held,1);
  assert.doesNotMatch(JSON.stringify(projectWorkerStatus(f.store,row,{...authority,subject:'other-subject'},()=>assert.fail('not the holder'))),/FIRST_/);
});
test('on a running Dalan a wait and the worker do not show the kept reason; the owner reads it',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'j-k-')), origin=join(dir,'origin'), work=join(dir,'work');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  mkdirSync(origin);writeFileSync(join(origin,'a.txt'),'x\n');
  const git=(...a)=>{const r=spawnSync('git',['-C',origin,'-c','user.name=f','-c','user.email=f@example.invalid',...a],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);return r.stdout.trim();};
  git('init','-q','-b','main');git('add','.');git('commit','-qm','one');
  seedPinnedFixtureMirror(origin,work,'dot','example-owner/fixture');
  const b=await bridge(t,{worker:{repos:['example-owner/fixture'],workspaceAllowed:true},env:{DALAN_ENABLE_WORKSPACE:'1',DALAN_WORKSPACE_ROOT:work,DALAN_GITHUB_REPO_URL_EXAMPLE_HOWNER_SFIXTURE:origin}});
  const id='kept_reason_0001', token='o'.repeat(64);
  const sent=await b.admin('/submit',{method:'POST',body:{assignment:{schema_version:1,request_id:id,brief:'Change it.',inputs:[{github_repo:'example-owner/fixture',base_sha:git('rev-parse','HEAD')}],expected_output:'A patch',execution_scope:'implementation',scope_paths:['.']},
    owner_token:token,queue_anyway:true,delivery:'none',consumer:'owner-digest',execution:'worker'}});
  assert.equal(sent.status,200,JSON.stringify(sent.body));
  const claim=await b.rpc('claim',{request_id:id,claimant:'run-a',acquisition_id:'a1'});
  const first=await b.rpc('finish',{request_id:id,claim_id:claim.claim_id,outcome:'blocked',summary:'reason: other, FIRST_SUMMARY',result:'FIRST_RESULT'});
  assert.equal(first.deferred,true,JSON.stringify(first));
  assert.doesNotMatch(JSON.stringify(await b.rpc('get',{request_id:id,claim_id:claim.claim_id})),/FIRST_/);
  const get=who=>b.admin(`/get?id=${id}`,{token:who}), wait=who=>b.admin(`/wait?id=${id}&timeout=1`,{token:who});
  assert.equal((await get(token)).body.continuation_reason.result,'FIRST_RESULT');
  const [waited,stranger]=await Promise.all([wait(token),wait('x'.repeat(64))]);
  assert.equal(waited.body.status,'timeout',JSON.stringify(waited.body));
  assert.doesNotMatch(JSON.stringify([waited.body,stranger.body,(await get('x'.repeat(64))).body]),/FIRST_/);
});

test('a continued job that runs out of queue time keeps its first reason across a restart',t=>{
  const f=fixture(t);
  f.finish();f.checkpoint('after');f.release();
  f.store.db.prepare("UPDATE assignments SET valid_until=?,valid_until_source='requester' WHERE request_id=?").run(f.store.stamp(),f.id);
  f.advance(1000);f.store.sweepExpired();f.reopen();
  assert.equal(f.get().status,'finished');
  assert.equal(f.get().report.result,'First exact reason.');
  assert.equal(f.get().report.outcome,'blocked');
  assert.equal(f.count(),1);
});

test('a release that files the saved reason tells the worker the job ended, including on replay',t=>{
  const f=fixture(t);
  f.finish();
  const first=f.release();
  assert.equal(first.status,'finished');
  assert.equal(first.receipt_id,f.get().report.receipt_id);
  f.reopen();
  assert.deepEqual(f.release(),{...first,duplicate:true});
});

for(const later of ['another release','a late blocked finish']) test('queue expiry keeps the first reason after '+later,t=>{
  const f=fixture(t), first=f.claim.claim_id;
  f.finish();f.checkpoint('saved');f.release();
  if(later==='another release') {f.reclaim();f.release();}
  f.store.db.prepare("UPDATE assignments SET valid_until=?,valid_until_source='requester' WHERE request_id=?").run(f.store.stamp(),f.id);
  if(later==='a late blocked finish') f.finish();
  f.store.sweepExpired();f.reopen();
  assert.equal(f.count(),1);
  assert.equal(f.get().report.result,'First exact reason.');
  assert.equal(f.store.db.prepare('SELECT claim_id FROM reports WHERE request_id=?').get(f.id).claim_id,first);
});

test('a different blocked finish at the deadline says the earlier explanation was kept, even on replay',t=>{
  const f=fixture(t);
  f.finish();f.checkpoint('saved');f.release();
  f.store.db.prepare("UPDATE assignments SET valid_until=?,valid_until_source='requester' WHERE request_id=?").run(f.store.stamp(),f.id);
  const late=()=>f.finish('reason: other, a different reason','Later explanation.');
  const reply=late();
  assert.equal(reply.terminal,true);
  assert.equal(reply.result_authority,false);
  assert.match(reply.guidance,/job had already ended/i);
  assert.match(reply.guidance,/kept the earlier explanation/i);
  assert.doesNotMatch(reply.guidance,/your report was recorded/i);
  f.reopen();
  assert.deepEqual(late(),reply);
  assert.throws(()=>f.finish('reason: other, a different reason','Changed again.'),/invalid claim/);
  assert.equal(f.count(),1);
  assert.equal(f.get().report.result,'First exact reason.');
});
