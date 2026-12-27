import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { ownerAttention, bindOwnerAttention } from './owner-attention.mjs';
import { migrateW2Effects, createW2Effects } from './w2-effects.mjs';
import { migrateAgentMessages } from './agent-messages.mjs';

const ledgerFor=db=>{
  migrateW2Effects(db);
  const effects=createW2Effects({db,clock:()=>Date.now(),rootOf:id=>id,readyOf:()=>null,gates:{check:()=>null}});
  const transact=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}};
  return {effects,transact};
};
function fixture(t,threadId) {
  const db=new DatabaseSync(':memory:');
  db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT)');
  db.exec('CREATE TABLE messages(message_id TEXT)');migrateAgentMessages(db);
  const calls=[],logs=[];
  let reply={written:true}, paused=false, ahead=0, available=()=>true;
  const led=ledgerFor(db);
  const create=id=>(bindOwnerAttention(db,led.effects,id),ownerAttention({...led,db,threadId:id,log:x=>logs.push(x),sanitize:(title,message)=>({title,message}),
    stamp:()=>new Date(Date.now()+ahead).toISOString(),available:()=>available(),paused:()=>paused,send:async args=>{calls.push(args);if(reply instanceof Error)throw reply;return reply;}}));
  t.after(()=>db.close());
  return {create,calls,logs,availability:fn=>{available=fn;},later:ms=>{ahead+=ms;},pause:value=>{paused=value;},route:create(threadId),reply:x=>{reply=x;}};
}
test('missing destination logs, stays unresolved, and never tries a fallback',async t=>{
  const h=fixture(t,null);
  assert.equal(await h.route.alert('Attention','fixture','test'),false);
  assert.equal(h.logs.length,1);assert.deepEqual(h.calls,[]);
  assert.equal(h.route.status().state,'unresolved');
  assert.equal((await h.route.notify('dot','fixture','key')).state,'stored','the message waits in the inbox');
  assert.deepEqual(h.calls,[]);
});
test('a positive T3 receipt is distinct from a written message; one episode sends once',async t=>{
  const h=fixture(t,'lead-thread');
  h.reply({state:'accepted'});
  assert.equal(await h.route.alert('Attention','fixture','episode'),true);
  assert.equal(h.route.status().items[0].state,'accepted');
  assert.equal(await h.create('lead-thread').alert('Attention','fixture','episode'),true);
  assert.equal(h.calls.length,1);
  assert.deepEqual(h.calls[0],{threadId:'lead-thread',message:'Attention\nfixture',mode:'queue'});
  h.reply({written:true});
  assert.equal(await h.route.alert('Attention','again','episode-2'),true);
  assert.ok(h.route.status().items.some(x=>x.state==='written'));
});
test('refusals and missing receipts never become successful alerts or worker notifications',async t=>{
  const h=fixture(t,'lead-thread');
  h.reply({ok:false});
  assert.equal(await h.route.alert('Attention','fixture','episode'),false);
  assert.equal(h.route.status().state,'unresolved');
  h.reply(null);
  const first=await h.route.notify('dot','fixture','key');
  assert.equal(first.state,'uncertain');
  h.reply({written:true});
  assert.deepEqual(await h.create('lead-thread').notify('dot','fixture','key'),first);await h.route.flushNotes();
  assert.equal(h.calls.length,2,'uncertain send does not fall back or retry without evidence');
  const sent=await h.route.notify('dot','fixture','new-key');
  assert.equal(sent.state,'delivered');
  assert.deepEqual(await h.route.notify('dot','fixture','new-key'),sent);
  assert.equal(h.calls.length,3);
});

test('paused direct notices never dispatch or spend an attention reservation and remain retryable',async t=>{
  const h=fixture(t,'lead-thread');
  h.pause(true);
  assert.deepEqual(await h.route.alertResult('Attention','fixture','paused-alert'),{ok:false,disposition:'delivery_paused'});
  assert.equal((await h.route.notify('dot','fixture','paused-note')).state,'stored');
  assert.equal(h.route.status().items.length,0);
  assert.equal(h.calls.length,0);
  h.pause(false);
  assert.equal(await h.route.alert('Attention','fixture','paused-alert'),true);
  await h.route.flushNotes();
  assert.equal((await h.route.notify('dot','fixture','paused-note')).state,'delivered');
  h.pause(true);
  // Reading old receipts (including an exact notify replay) is not a new send.
  assert.equal(await h.route.alert('Attention','fixture','paused-alert'),true);
  assert.equal((await h.route.notify('dot','fixture','paused-note')).state,'delivered');
  assert.equal(h.route.status().items.length,2);
  assert.equal(h.calls.length,2);
});
test('a pause at the last moment before a message goes out keeps it saved, and it goes out later',async t=>{
  const h=fixture(t,'lead-thread');
  let reads=0;
  h.availability(()=>{if(++reads===2) h.pause(true);return true;});
  assert.equal((await h.route.notify('dot','fixture','held-note')).state,'stored');
  assert.ok(reads>=2);
  assert.equal(h.calls.length,0);
  h.pause(false);
  h.later(3600_000);await h.route.flushNotes();
  assert.equal((await h.route.notify('dot','fixture','held-note')).state,'delivered');
  assert.equal(h.calls.length,1);
});

test('a pause detected at the last transport boundary settles as a definite non-send',async t=>{
  const h=fixture(t,'lead-thread');
  let reads=0;
  h.availability(()=>{if(++reads===2) h.pause(true);return true;});
  assert.deepEqual(await h.route.alertResult('Attention','fixture','late-pause'),{ok:false,disposition:'delivery_paused',notAccepted:true});
  assert.equal(h.calls.length,0);
  assert.deepEqual(h.route.status().items.map(x=>x.state),['unresolved']);
  h.pause(false);
  assert.equal(await h.route.alert('Attention','fixture','late-pause'),true);
  assert.equal(h.calls.length,1);
});
