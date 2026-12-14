// W2a rows on the one effect ledger: route switch (v3:452), report-text bound (v3:471), retention retire (v3:475),
// delivery attempts (v3:468) and the admission-time chain depth (v3:456). Each test fails when its rule is removed.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import * as W from '../src/w2-effects.mjs';

const T0=Date.UTC(2034,0,1,12,0,0), MIN=60000;
const digest=text=>createHash('sha256').update(text).digest('hex');
function ledger(t,{ready=()=>T0,root=id=>id}={}) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  W.migrateW2Effects(db);
  const state={now:T0};
  const effects=W.createW2Effects({db,clock:()=>state.now,rootOf:root,readyOf:ready,gates:{check:()=>null}});
  const tx=fn=>{ db.exec('BEGIN IMMEDIATE'); try { const out=fn(); db.exec('COMMIT'); return out; } catch(e) { db.exec('ROLLBACK'); throw e; } };
  for(const route of ['r1','r2']) effects.bind({owner:'o',kind:'continue',route,enabled:true,maxUnitCost:10});
  let n=0;
  const reserve=(over={})=>tx(()=>effects.reserve({owner:'o',requestId:`job-${over.job??++n}`,revision:0,eventId:`ev-${over.job??n}`,kind:'continue',
    route:'r1',caller:'receiver',bodyDigest:digest('b'),cost:1,...over}));
  return {db,effects,state,tx,reserve};
}

test('W2a-27: an occurrence that has an effect row cannot be reserved through another route, binding or revision', t => {
  const {effects,reserve,db}=ledger(t);
  const first=reserve({job:1});
  assert.equal(first.state,'reserved');
  const other=reserve({job:1,route:'r2'});
  assert.deepEqual([other.state,other.reason],['refused','occurrence_route_switch_refused']);
  const unbound=reserve({job:1,route:'nobody'});
  assert.equal(unbound.reason,'occurrence_route_switch_refused');
  const revision=reserve({job:1,route:'r2',revision:1});
  assert.equal(revision.reason,'occurrence_route_switch_refused');
  assert.equal(db.prepare('SELECT count(*) n FROM w2_effects').get().n,1,'nothing was written for the other route');
  assert.equal(reserve({job:1}).replayed,true,'the original route still replays');
  assert.equal(effects.get(first.effectKey).state,'reserved');
});

test('W2a-27: a definite pre-accept refusal lets an alert, never a continuation, take the owner\'s new route', t => {
  const {effects,reserve,tx}=ledger(t);
  for(const route of ['a1','a2']) effects.bind({owner:'o',kind:'attention',route,enabled:true,maxUnitCost:0});
  const alert=over=>tx(()=>effects.reserve({owner:'o',requestId:'',eventId:'cond-1',kind:'attention',route:'a1',caller:'receiver',bodyDigest:digest('b'),cost:0,...over}));
  const a=alert(); assert.equal(a.state,'reserved');
  effects.markSending(a.effectKey);
  assert.equal(alert({route:'a2',revision:1}).reason,'occurrence_route_switch_refused','a sending alert never switches');
  effects.transition(a.effectKey,'sending','rejected_before_accept','not_accepted');
  assert.equal(alert({route:'a2',revision:1}).state,'reserved');
  const c=reserve({job:5}); effects.markSending(c.effectKey); effects.transition(c.effectKey,'sending','rejected_before_accept','x');
  assert.equal(reserve({job:5,route:'r2',revision:1}).reason,'occurrence_route_switch_refused');
});
