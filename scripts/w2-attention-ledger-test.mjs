import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {migrateW2Effects,createW2Effects} from '../src/w2-effects.mjs';
import {ownerAttention,backfillAttentionReceipts,bindOwnerAttention} from '../src/owner-attention.mjs';

const sha=text=>createHash('sha256').update(text).digest('hex');
function setup(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  migrateW2Effects(db);
  const effects=createW2Effects({db,clock:()=>Date.now(),rootOf:id=>id,readyOf:()=>null,gates:{check:()=>null}});
  const transact=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}};
  const sent=[];
  let answer={state:'accepted'};
  const attention=threadId=>ownerAttention({db,effects,transact,threadId,log:()=>{},sanitize:(title,message)=>({title,message}),
    stamp:()=>new Date().toISOString(),send:async args=>{sent.push(args);return answer;}});
  return {db,effects,transact,sent,attention,answer:value=>{answer=value;}};
}
const optIn=(h,thread)=>h.effects.bind({owner:'owner',kind:'attention',route:'t3:'+thread,enabled:true,maxUnitCost:0});

test('with no attention binding nothing is sent and nothing is written (default zero)',async t=>{
  const h=setup(t);
  assert.equal(await h.attention('thread-a').alert('Notice','x','k1'),false);
  assert.equal(h.sent.length,0);
  assert.equal(h.db.prepare('SELECT count(*) n FROM w2_effects').get().n,0);
  // Configuring the owner thread is the opt-in; removing it disables the route again.
  bindOwnerAttention(h.db,h.effects,'thread-a');
  assert.equal(await h.attention('thread-a').alert('Notice','x','k1'),true);
  bindOwnerAttention(h.db,h.effects,null);
  assert.equal(await h.attention('thread-a').alert('Notice','x','k2'),false);
  assert.equal(h.sent.length,1);
});

test('the 7th alert per binding and the 13th per owner are suppressed with typed owner-visible reasons',async t=>{
  const h=setup(t);
  for(const thread of ['thread-a','thread-b','thread-c']) optIn(h,thread);
  const a=h.attention('thread-a');
  for(let i=1;i<=6;i++) assert.equal(await a.alert('Notice','x',`a${i}`),true,`alert ${i}`);
  assert.equal(await a.alert('Notice','x','a7'),false);
  assert.equal(h.sent.length,6);
  assert.equal(h.db.prepare("SELECT reason FROM w2_effects WHERE event_id='a7'").get().reason,'suppressed:attention_cap_binding');
  const b=h.attention('thread-b');
  for(let i=1;i<=6;i++) assert.equal(await b.alert('Notice','x',`b${i}`),true);
  assert.equal(await h.attention('thread-c').alert('Notice','x','c1'),false);
  assert.equal(h.sent.length,12);
  assert.equal(h.db.prepare("SELECT reason FROM w2_effects WHERE event_id='c1'").get().reason,'suppressed:attention_cap_owner');
  const status=a.status();
  assert.ok(status.suppressed.some(item=>item.reason==='suppressed:attention_cap_binding'));
  assert.equal(status.budget.owner_24h.remaining,0);
  assert.equal(JSON.stringify(status).includes('thread-a'),false);
});

test('the 3rd attention effect in one job chain is suppressed with the chain reason',t=>{
  const h=setup(t);
  optIn(h,'thread-a');
  const reserve=eventId=>h.transact(()=>h.effects.reserve({owner:'owner',requestId:'req1',revision:0,eventId,kind:'attention',
    route:'t3:thread-a',caller:'receiver',bodyDigest:sha(eventId),cost:0}));
  assert.equal(reserve('e1').state,'reserved');
  assert.equal(reserve('e2').state,'reserved');
  const third=reserve('e3');
  assert.equal(third.state,'suppressed');
  assert.equal(third.reason,'suppressed:attention_cap_chain');
});

test('an unconfirmed send stays uncertain, counts, and is never sent again; a definite refusal may retry',async t=>{
  const h=setup(t);
  optIn(h,'thread-a');
  const a=h.attention('thread-a');
  h.answer({});
  assert.equal(await a.alert('Notice','x','u1'),false);
  h.answer({state:'accepted'});
  assert.equal(await a.alert('Notice','x','u1'),false);
  assert.equal(await h.attention('thread-a').alert('Notice','x','u1'),false);
  assert.equal(h.sent.length,1);
  assert.equal(h.db.prepare("SELECT state FROM w2_effects WHERE event_id='u1'").get().state,'uncertain');
  assert.equal(a.status().budget.owner_24h.used,1);
  h.answer({state:'refused'});
  assert.equal(await a.alert('Notice','x','r1'),false);
  h.answer({state:'accepted'});
  assert.equal(await a.alert('Notice','x','r1'),true);
  assert.equal(h.sent.length,3);
  assert.equal(a.status().budget.owner_24h.used,2,'the refusal released its credit');
});

test('upgrade: legacy bridge_state receipts backfill by stable key, once, with no double send',async t=>{
  const h=setup(t);
  const legacy=(condition,state,reason=null)=>h.db.prepare('INSERT INTO bridge_state VALUES(?,?)')
    .run('attention:receipt:'+sha(condition),JSON.stringify({condition,state,at:'2026-12-01T00:00:00.000Z',reason}));
  legacy('old-accepted','accepted');legacy('old-written','written');legacy('old-logged','logged');
  legacy('old-unconfirmed','unresolved','send_unconfirmed');legacy('old-nothread','unresolved','no_owner_thread');
  assert.equal(backfillAttentionReceipts(h.db),5);
  assert.equal(backfillAttentionReceipts(h.db),0,'idempotent');
  const state=id=>h.db.prepare('SELECT state FROM w2_effects WHERE event_id=?').get(id).state;
  assert.equal(state('old-accepted'),'host_accepted');
  assert.equal(state('old-logged'),'uncertain','a log-only alert is never assumed sent');
  assert.equal(state('old-unconfirmed'),'uncertain');
  assert.equal(state('old-nothread'),'rejected_before_accept');
  optIn(h,'thread-a');
  const a=h.attention('thread-a');
  for(const id of ['old-accepted','old-written','old-logged','old-unconfirmed','old-nothread']) await a.alert('Notice','x',id);
  assert.deepEqual(h.sent.map(x=>x.message),['Notice\nx'],'only the one definite non-send is tried again; accepted and unconfirmed legacy alerts are not');
  assert.equal(await a.alert('Notice','x','fresh'),true);
  assert.equal(h.sent.length,2);
});

test('a worker notice without a caller key goes through the ledger once and counts against the cap',async t=>{
  const h=setup(t);
  optIn(h,'thread-a');
  const {NotifyLedger}=await import('../src/notify-ledger.mjs');
  const {mkdtempSync,rmSync}=await import('node:fs');
  const dir=mkdtempSync(process.env.HOME+'/.tmp/w2a-attn-');
  const ledger=new NotifyLedger(dir+'/n.db');
  t.after(()=>{ledger.close();rmSync(dir,{recursive:true,force:true});});
  const a=ownerAttention({db:h.db,effects:h.effects,transact:h.transact,threadId:'thread-a',ledger,log:()=>{},
    sanitize:(title,message)=>({title,message}),stamp:()=>new Date().toISOString(),send:async args=>{h.sent.push(args);return {state:'accepted'};}});
  assert.deepEqual(await a.notify('dot','hello'),{notified:true});
  assert.deepEqual(await a.notify('dot','hello'),{notified:true});
  assert.equal(h.sent.length,1);
  assert.equal(a.status().budget.owner_24h.used,1);
});
