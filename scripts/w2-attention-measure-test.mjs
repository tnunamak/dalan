// The owner can see host-accepted alerts and cap-held occurrences over the ledger's rolling 24 hours; neither proves a person saw an alert.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {DAY_MS,createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {attentionStatus} from '../src/owner-attention.mjs';
import * as ownerHttp from '../src/owner-http-problems.mjs';

const digest=text=>createHash('sha256').update(text).digest('hex');

function ledger(t) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Effects(db);
  const state={now:Date.now()};
  // Every job is in one chain, so the third alert meets the per-chain attention cap (2 per 24 h).
  const effects=createW2Effects({db,clock:()=>state.now,rootOf:()=>'chain-a',readyOf:()=>state.now,gates:{check:()=>null}});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  effects.bind({owner:'owner',kind:'attention',route:'t3:owner-thread',enabled:true,maxUnitCost:0});
  const alert=(job,revision=0,route='t3:owner-thread',requestId=job)=>tx(()=>effects.reserve({owner:'owner',requestId,revision,eventId:`blocked:${job}`,kind:'attention',
    route,caller:'receiver',bodyDigest:digest(job),cost:0}));
  return {db,effects,state,alert};
}

test('status counts host-accepted alerts and cap-held alerts as suppressed, over 24 h', t => {
  const {effects,state,alert}=ledger(t);
  const first=alert('job-1');
  assert.equal(first.state,'reserved');
  assert.ok(effects.markSending(first.effectKey));
  assert.ok(effects.transition(first.effectKey,'sending','host_accepted','accepted'));
  // Reserved but not yet accepted: it counts against the cap, but there is no host acceptance receipt.
  assert.equal(alert('job-2').state,'reserved');
  const third=alert('job-3');
  assert.equal(third.state,'suppressed');
  assert.equal(third.reason,'suppressed:attention_cap_chain');

  const now=effects.status('owner').attention;
  assert.equal(now.owner_24h.used,2,'the cap counter is unchanged');
  assert.equal(now.accepted_alerts_24h,1);
  assert.equal(now.cap_suppressed_24h,1);

  state.now+=DAY_MS+1;
  const later=effects.status('owner').attention;
  assert.equal(later.accepted_alerts_24h,0);
  assert.equal(later.cap_suppressed_24h,0);
});

test('owner attention status carries the measures without naming the owner thread', t => {
  const {db,effects,alert}=ledger(t);
  const first=alert('job-1');
  effects.markSending(first.effectKey);
  effects.transition(first.effectKey,'sending','host_accepted','accepted');
  const view=attentionStatus(db,'owner-thread',true,effects);
  assert.equal(view.budget.accepted_alerts_24h,1);
  assert.equal(view.budget.cap_suppressed_24h,0);
  assert.ok(!JSON.stringify(view.budget).includes('owner-thread'));
});

test('an unconfirmed send is not accepted until readback, and is counted once after readback', t => {
  const {effects,alert}=ledger(t);
  const effect=alert('job-readback');
  assert.ok(effects.markSending(effect.effectKey));
  assert.ok(effects.transition(effect.effectKey,'sending','uncertain','send_unconfirmed'));
  const measured=()=>effects.status('owner').attention;
  assert.equal(measured().owner_24h.used,1);
  assert.equal(measured().accepted_alerts_24h,0);
  assert.ok(effects.transition(effect.effectKey,'uncertain','host_accepted','readback'));
  assert.equal(effects.transition(effect.effectKey,'uncertain','host_accepted','readback'),false);
  assert.equal(measured().accepted_alerts_24h,1);
  assert.equal(measured().owner_24h.used,1);
  assert.ok(!Object.hasOwn(measured(),'interrupts_24h'));
});

test('a cap-held alert stops counting as suppressed once its newest revision is admitted', t => {
  const {effects,alert}=ledger(t);
  const holder=alert('job-a');
  assert.equal(alert('job-b').state,'reserved');
  assert.equal(alert('job-c').state,'suppressed');
  assert.equal(alert('job-c',1).replayed,true,'another raise while capped does not add an occurrence');
  assert.equal(effects.status('owner').attention.cap_suppressed_24h,1);
  assert.ok(effects.markSending(holder.effectKey));
  assert.ok(effects.transition(holder.effectKey,'sending','rejected_before_accept','not_accepted'));
  const retry=alert('job-c',1);
  assert.equal(retry.state,'reserved');
  assert.equal(effects.status('owner').attention.cap_suppressed_24h,0,'the earlier suppressed revision is only history');
  assert.ok(effects.markSending(retry.effectKey));
  assert.ok(effects.transition(retry.effectKey,'sending','host_accepted','accepted'));
  const measured=effects.status('owner').attention;
  assert.equal(measured.cap_suppressed_24h,0);
  assert.equal(measured.accepted_alerts_24h,1);
});

test('owner status separates bridge alerts and worker notes by binding without exposing routes', t => {
  const {db,effects,alert}=ledger(t);
  const noteRoute='t3-notes:owner-thread';
  effects.bind({owner:'owner',kind:'attention',route:noteRoute,enabled:true,maxUnitCost:0});
  const bridge=alert('job-alert');
  assert.ok(effects.markSending(bridge.effectKey));
  assert.ok(effects.transition(bridge.effectKey,'sending','host_accepted','accepted'));
  for(let i=0;i<6;i++) {
    const note=alert(`note-${i}`,0,noteRoute,'');
    assert.ok(effects.markSending(note.effectKey));
    assert.ok(effects.transition(note.effectKey,'sending','host_accepted','accepted'));
  }
  assert.equal(alert('note-capped',0,noteRoute,'').reason,'suppressed:attention_cap_binding');
  const {budget}=attentionStatus(db,'owner-thread',true,effects);
  const binding=kind=>budget.bindings.find(b=>b.kind===kind);
  assert.deepEqual([binding('bridge_alerts')?.accepted_alerts_24h,binding('bridge_alerts')?.cap_suppressed_24h],[1,0]);
  assert.deepEqual([binding('worker_notes')?.accepted_alerts_24h,binding('worker_notes')?.cap_suppressed_24h],[6,1]);
  assert.equal(budget.accepted_alerts_24h,7);
  assert.ok(!JSON.stringify(budget).includes('owner-thread'));
});

test('owner status accepts old effects producers without exposing the old metric label', t => {
  const {db}=ledger(t);
  const old={owner_24h:{used:5,limit:12,remaining:7},binding_limit_24h:6,chain_limit_24h:2,
    interrupts_24h:2,cap_suppressed_24h:1,bindings:[{route:'t3:owner-thread'}]};
  const capture=raw=>attentionStatus(db,'owner-thread',true,{status:()=>({attention:raw})}).budget;
  const view=capture(old);
  assert.equal(view.accepted_alerts_24h,2);
  assert.ok(!Object.hasOwn(view,'interrupts_24h'));
  assert.equal(view.bindings[0].accepted_alerts_24h,null,'older producers did not measure per binding');
  assert.equal(capture({...old,accepted_alerts_24h:0}).accepted_alerts_24h,0,'a new explicit zero wins');
  assert.equal(capture({...old,interrupts_24h:undefined}).accepted_alerts_24h,null,'unknown does not mean zero');
});

test('owner-v1 only includes the deprecated interrupts alias with exact counter equality', t => {
  const {db}=ledger(t);
  const operation=ownerHttp.ownerOperation('/owner/v1/status','GET');
  const legacy=ownerHttp.ownerOperation('/status','GET');
  const project=ownerHttp.projectOwnerStatusAttention??(attention=>attention);
  const input={owner_24h:{used:2,limit:12,remaining:10},binding_limit_24h:6,chain_limit_24h:2,
    cap_suppressed_24h:1,bindings:[]};
  for(const [raw,expected] of [
    [{...input,accepted_alerts_24h:8},8],
    [{...input,accepted_alerts_24h:0,interrupts_24h:9},0],
    [{...input},null],
    [{...input,accepted_alerts_24h:null},null],
    [{...input,interrupts_24h:2},2],
  ]) {
    const attention=attentionStatus(db,'owner-thread',true,{status:()=>({attention:raw})});
    const view=project(attention,operation);
    assert.ok(Object.hasOwn(view.budget,'interrupts_24h'));
    assert.equal(view.budget.accepted_alerts_24h,expected);
    assert.equal(view.budget.interrupts_24h,view.budget.accepted_alerts_24h);
    assert.ok(!Object.hasOwn(attention.budget,'interrupts_24h'),'original projection remains unchanged');
    assert.ok(!Object.hasOwn(project(attention,legacy).budget,'interrupts_24h'));
  }
  assert.equal(project({budget:null},operation).budget,null);
});
