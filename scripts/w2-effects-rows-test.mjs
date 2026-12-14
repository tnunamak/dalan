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

test('W2a-51: a start read of report text over 64 KiB delivers no bytes, holds with a typed reason and keeps the effect', t => {
  const {effects,reserve}=ledger(t);
  const read=bytes=>{ let loaded=0; const out=effects.startRead({effectKey:accepted.effectKey,reference:'r',size:bytes.length,sha256:digest(bytes),
    authorize:()=>({qualified:true}),loadBytes:()=>{ loaded++; return Buffer.from(bytes); }}); return {out,loaded}; };
  const accepted=reserve({job:1}); effects.markSending(accepted.effectKey); effects.transition(accepted.effectKey,'sending','host_accepted');
  const ok=read('x'.repeat(W.REPORT_TEXT_MAX_BYTES)); assert.equal(ok.out.state,'ready','exactly 64 KiB is allowed');
  const big=read('x'.repeat(W.REPORT_TEXT_MAX_BYTES+1));
  assert.deepEqual([big.out.state,big.out.reason,big.out.bytes],['held','inbox_only:report_too_large',undefined]);
  assert.equal(big.loaded,0,'the oversize bytes are not even loaded');
  const row=effects.get(accepted.effectKey);
  assert.deepEqual([row.state,row.reason],['host_accepted','inbox_only:report_too_large']);
  // A reference that lies about its size is held when the loaded bytes are over the bound.
  const liar=effects.startRead({effectKey:accepted.effectKey,reference:'r',size:3,sha256:digest('abc'),authorize:()=>({qualified:true}),
    loadBytes:()=>Buffer.alloc(W.REPORT_TEXT_MAX_BYTES+1)});
  assert.equal(liar.reason,'inbox_only:report_too_large'); assert.equal(liar.bytes,undefined);
});

test('W2a-33: the chain root follows follows, revises and after links; root and depth are fixed at admission and cannot change', async t => {
  const {Store}=await import('../src/store.mjs');
  const dir=mkdtempSync(join(tmpdir(),'w2-chain-')); 
  const store=new Store(join(dir,'s.db'),{now:()=>T0});
  t.after(()=>{ store.db.close(); rmSync(dir,{recursive:true,force:true}); });
  const payload=id=>({schema_version:1,request_id:id,brief:`b ${id}`,inputs:[],expected_output:'one',execution_scope:'read-only'});
  const submit=(id,{follows=null,revises=null}={})=>store.submit(payload(id),{mode:'none'},'','owner',false,null,'normal',null,payload(id),null,undefined,
    null,'host',null,null,null,null,null,null,null,null,revises,follows);
  const finish=id=>store.db.prepare("UPDATE assignments SET status='finished' WHERE request_id=?").run(id);
  submit('job-aaaa'); finish('job-aaaa'); submit('job-bbbb',{follows:{prior_id:'job-aaaa',prior_token:'owner'}}); finish('job-bbbb'); submit('job-cccc',{revises:{prior_id:'job-bbbb',prior_token:'owner'}});
  finish('job-cccc'); submit('job-dddd',{follows:{prior_id:'job-cccc',prior_token:'owner'}});
  assert.deepEqual(['job-aaaa','job-bbbb','job-cccc','job-dddd'].map(id=>store.w2ChainRoot(id)),Array(4).fill('job-aaaa'));
  assert.deepEqual(['job-aaaa','job-bbbb','job-cccc','job-dddd'].map(id=>store.w2ChainDepth(id)),[0,1,2,3]);
  // An `after` follow-up that is still held is linked through held_followups.
  store.db.prepare("INSERT INTO held_followups(request_id,prior_id,owner_hash,submit_body,pass_result,on_failure,state,created_at) VALUES(?,?,'h','{}',0,'cancel','held','now')").run('held-1','job-dddd');
  assert.equal(store.w2ChainRoot('held-1'),'job-aaaa'); assert.equal(store.w2ChainDepth('held-1'),4);
  // Immutable: a later link or a direct write cannot move a recorded root or depth.
  assert.throws(()=>store.db.prepare("UPDATE w2_job_chain SET root_id='job-dddd',depth=0 WHERE request_id='job-dddd'").run(),/w2_job_chain_immutable/);
  assert.throws(()=>store.db.prepare("DELETE FROM w2_job_chain WHERE request_id='job-dddd'").run(),/w2_job_chain_immutable/);
  store.db.prepare('DELETE FROM job_follows WHERE request_id=?').run('job-dddd');
  assert.equal(store.w2ChainRoot('job-dddd'),'job-aaaa','a removed link row does not turn the job into a fresh root');

});
