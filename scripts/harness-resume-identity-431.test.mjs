import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {workContinuity} from '../src/work-recovery.mjs';
import {createW2Effects} from '../src/w2-effects.mjs';

const digest=text=>createHash('sha256').update(text).digest('hex');
const id='req_resume_identity_431', owner='r091-fixture-owner-431', subject='fixture-worker-431';
const assignment={schema_version:1,request_id:id,brief:'Make one inert report.',inputs:[],execution_scope:'read-only',expected_output:'One report.'};
const noDelivery={mode:'none'}, command='r091-resume-command-431';
const checkpoint='CHECKPOINT v1: '+JSON.stringify({key:'saved-once',summary:'Prepared one fixture observation.',artifact_ids:[]});
const read=store=>{store.owner(id,owner);return store.get(id);};
const submit=(store,body=assignment)=>store.submit(body,noDelivery,null,owner,false,null,'normal',
  null,body,null,'dot',null,'none',null,null,command);

test('a reopened owner journey keeps checkpoints, human decisions, transport and actual use distinct',t=>{
  const root=mkdtempSync(join(tmpdir(),'dalan-r091-identity-431-')), file=join(root,'store.db');
  let time=Date.UTC(2034,0,1,12), store;
  const open=()=>new Store(file,{now:()=>time,resumeIdleMs:0});
  const reopen=()=>{store.db.close();store=open();};
  t.after(()=>{store?.db.close();rmSync(root,{recursive:true,force:true});});
  store=open();
  submit(store);
  const prior=store.claim(id,'first-431',subject,4);
  const accepted=store.ownerOfferView(id);
  assert.equal(accepted.state,'accepted');
  assert.equal(accepted.started_at,null);
  const grant=store.liveHeldClaim(id,prior.claim_id,subject,'dot');
  assert.equal(store.recordClaimFact(id,grant,'provider_timeout','fixture_timeout'),true);
  assert.equal(store.ownerOfferView(id).started_at,null);
  assert.ok(store.liveHeldClaim(id,prior.claim_id,subject,'dot'),'a timeout alone neither stops nor replaces a current grant');
  store.progress(id,prior.claim_id,checkpoint,subject);
  time=Date.parse(read(store).claim.lease_expires_at)+1;
  store.sweepStaleLeases();
  const current=store.claim(id,'second-431',subject,4);
  assert.ok(current.epoch>prior.epoch);
  // Simulate a pre-projection schema: old work survives, but old deployments
  // did not write any authorized projection observation for the new reader.
  store.db.exec('DROP TABLE IF EXISTS work_checkpoint_projections');
  reopen();
  assert.equal(submit(store).duplicate,true);
  assert.throws(()=>submit(store,{...assignment,brief:'Changed fixture intent.'}),/KEY_CONFLICT|request_id conflict/);
  assert.throws(()=>store.owner(id,'unrelated-owner-431'),{owner_access_unavailable:true});
  assert.equal(workContinuity(store,id),'fresh');
  assert.equal(store.workerRecovery(id,prior.claim_id,subject,'dot'),null);
  assert.equal(store.workerRecovery(id,current.claim_id,'unrelated-worker-431','dot'),null);
  assert.throws(()=>store.progress(id,prior.claim_id,'Stale report must not alter the new epoch.',subject),/claim_superseded|claim_lost|claim_mismatch/);
  assert.equal(workContinuity(store,id),'fresh');
  const resumed=store.workerRecovery(id,current.claim_id,subject,'dot');
  assert.equal(resumed.continuity,'checkpoint_replay');
  assert.equal(resumed.checkpoint.epoch,prior.epoch);
  assert.equal(resumed.prior_runtime_stop,'not_observed_by_bridge_lease');
  assert.equal(resumed.runtime_state,'not_resumed');
  assert.equal(store.ownerOfferView(id).started_at,null,'a projection cannot establish a substantive start');
  assert.deepEqual(store.workerRecovery(id,current.claim_id,subject,'dot'),resumed);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM work_checkpoint_projections').get().n,1);

  // Calling the actual Store operator gate is an inert role fixture, not evidence of a real human or provider stop.
  const qid='human-431', response='Approve the fictional label.', key={key:'exact-human-answer-431'};
  store.askQuestion(id,current.claim_id,qid,'Which fictional label should be used?',subject,'dot',null,null,'human_decision');
  assert.throws(()=>store.answerQuestion(id,qid,response,key,owner,'owner'),{code:'FORBIDDEN'});
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM ordinary_question_answer_receipts').get().n,0);
  const approval=store.answerQuestion(id,qid,response,key,null,'operator');
  assert.equal(approval.answered,true);
  assert.deepEqual(store.answerQuestion(id,qid,response,key,null,'operator'),approval);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM ordinary_question_answer_receipts').get().n,1);
  assert.throws(()=>store.answerQuestion(id,qid,response,key,owner,'owner'),{code:'FORBIDDEN'},'an approval cannot be replayed under weaker authority');
  store.releaseWorkerClaim(id,current.claim_id,current.epoch,undefined,{subject});
  const finisher=store.claim(id,'third-431',subject,4);
  assert.ok(finisher.epoch>current.epoch);
  assert.equal(store.consumeAnswer(id,finisher.claim_id,qid,subject).answer,response);
  const exact='Only this original finished result is read back.';
  const receipt=store.finish(id,finisher.claim_id,'completed','Fixture terminal report',exact,subject);
  const finish=read(store);
  assert.equal(finish.report.receipt_id,receipt.receipt_id);
  assert.equal(finish.report.result,exact);
  assert.equal(finish.use_states.verified.value,false);
  assert.equal(finish.use_states.landed.value,false);
  assert.equal(finish.use_states.used.value,false);

  // The real effect ledger in the same disposable DB. The boundary signal
  // is synthetic; no receiver, service, host, credential source or socket is consulted.
  const ledger=()=>createW2Effects({db:store.db,clock:()=>time,rootOf:x=>x,readyOf:()=>time,gates:{check:()=>null}});
  const effect={owner,requestId:id,eventId:'terminal-fixture-431',kind:'continue',route:'fixture-route-431',
    caller:'receiver',bodyDigest:digest(exact),cost:1,fenced:true};
  let effects=ledger();
  effects.bind({owner,kind:'continue',route:effect.route,enabled:true,maxUnitCost:1});
  effects.bind({owner,kind:'continue',route:'other-fixture-431',enabled:true,maxUnitCost:1});
  const reserve=(extra={})=>store.transaction(()=>effects.reserve({...effect,...extra}));
  const sending=reserve();
  assert.equal(effects.markSending(sending.effectKey,{fence:sending.fence}),true);
  assert.equal(effects.transition(sending.effectKey,'sending','host_accepted'),true);
  assert.equal(read(store).use_states.used.value,false,'a transport ACK says nothing about use');
  reopen(); effects=ledger();
  assert.equal(reserve().replayed,true);
  assert.equal(reserve().fence,undefined,'the acknowledged effect cannot be sent under a new grant');
  assert.equal(reserve({route:'other-fixture-431'}).reason,'occurrence_route_switch_refused');
  assert.equal(reserve({bodyDigest:digest('changed')}).reason,'occurrence_conflict');
  assert.equal(read(store).report.receipt_id,receipt.receipt_id);
  assert.equal(read(store).report.result,exact);
  assert.equal(read(store).use_states.used.value,false);
  assert.equal(read(store).use_states.landed.value,false);
  assert.equal(read(store).use_states.verified.value,false);
  assert.throws(()=>store.owner(id,'unrelated-owner-431'),{owner_access_unavailable:true});
  store.owner(id,owner);
  const use=store.integrated(id,'inert explicit use',{revision:'a'.repeat(40),receipt:'fixture use 431'});
  assert.equal(use.duplicate,false);
  assert.equal(read(store).use_states.used.value,true);
  assert.equal(read(store).use_states.landed.value,false);
  assert.equal(read(store).use_states.verified.value,false);
  assert.equal(effects.get(sending.effectKey).state,'host_accepted','owner use does not invent a host start');
});
