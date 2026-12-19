// dalan-design.md "Attention": the caps exist, so the owner must also see how often they were actually interrupted and how often
// a cap held an alert back. Both are counted from the W2 ledger over the caps' rolling 24 h.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {DAY_MS,createW2Effects,migrateW2Effects} from '../src/w2-effects.mjs';
import {attentionStatus} from '../src/owner-attention.mjs';

const digest=text=>createHash('sha256').update(text).digest('hex');

function ledger(t) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  migrateW2Effects(db);
  const state={now:Date.now()};
  // Every job is in one chain, so the third alert meets the per-chain attention cap (2 per 24 h).
  const effects=createW2Effects({db,clock:()=>state.now,rootOf:()=>'chain-a',readyOf:()=>state.now,gates:{check:()=>null}});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  effects.bind({owner:'owner',kind:'attention',route:'t3:owner-thread',enabled:true,maxUnitCost:0});
  const alert=job=>tx(()=>effects.reserve({owner:'owner',requestId:job,revision:0,eventId:`blocked:${job}`,kind:'attention',
    route:'t3:owner-thread',caller:'receiver',bodyDigest:digest(job),cost:0}));
  return {db,effects,state,alert};
}

test('status counts accepted alerts as interrupts and cap-held alerts as suppressed, over 24 h', t => {
  const {effects,state,alert}=ledger(t);
  const first=alert('job-1');
  assert.equal(first.state,'reserved');
  assert.ok(effects.markSending(first.effectKey));
  assert.ok(effects.transition(first.effectKey,'sending','host_accepted','accepted'));
  // Reserved but not yet accepted: it counts against the cap, but it has not interrupted the owner.
  assert.equal(alert('job-2').state,'reserved');
  const third=alert('job-3');
  assert.equal(third.state,'suppressed');
  assert.equal(third.reason,'suppressed:attention_cap_chain');

  const now=effects.status('owner').attention;
  assert.equal(now.owner_24h.used,2,'the cap counter is unchanged');
  assert.equal(now.interrupts_24h,1);
  assert.equal(now.cap_suppressed_24h,1);

  state.now+=DAY_MS+1;
  const later=effects.status('owner').attention;
  assert.equal(later.interrupts_24h,0);
  assert.equal(later.cap_suppressed_24h,0);
});

test('owner attention status carries the measures without naming the owner thread', t => {
  const {db,effects,alert}=ledger(t);
  const first=alert('job-1');
  effects.markSending(first.effectKey);
  effects.transition(first.effectKey,'sending','host_accepted','accepted');
  const view=attentionStatus(db,'owner-thread',true,effects);
  assert.equal(view.budget.interrupts_24h,1);
  assert.equal(view.budget.cap_suppressed_24h,0);
  assert.ok(!JSON.stringify(view.budget).includes('owner-thread'));
});
