import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {migrateW2Effects,createW2Effects} from '../src/w2-effects.mjs';
import {ownerAttention,backfillAttentionReceipts,bindOwnerAttention,NOTE_DEDUPE_WINDOW_MS} from '../src/owner-attention.mjs';

const sha=text=>createHash('sha256').update(text).digest('hex');
function setup(t,rootOf=id=>id) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  migrateW2Effects(db);
  const clock={now:Date.now()};
  const effects=createW2Effects({db,clock:()=>clock.now,rootOf,readyOf:()=>null,gates:{check:()=>null}});
  const transact=fn=>{db.exec('BEGIN IMMEDIATE');try{const r=fn();db.exec('COMMIT');return r;}catch(e){if(db.isTransaction)db.exec('ROLLBACK');throw e;}};
  const sent=[];
  let answer={state:'accepted'};
  const attention=threadId=>ownerAttention({db,effects,transact,threadId,log:()=>{},sanitize:(title,message)=>({title,message}),
    stamp:()=>new Date(clock.now).toISOString(),send:async args=>{sent.push(args);return answer;}});
  return {db,effects,transact,sent,attention,clock,answer:value=>{answer=value;}};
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

test('the 51st alert per binding and the 51st per owner are suppressed with typed owner-visible reasons',async t=>{
  const h=setup(t);
  for(const thread of ['thread-a','thread-b','thread-c']) optIn(h,thread);
  const a=h.attention('thread-a');
  for(let i=1;i<=50;i++) assert.equal(await a.alert('Notice','x',`a${i}`),true,`alert ${i}`);
  h.clock.now+=1;
  assert.equal(await a.alert('Notice','x','a51'),false);
  assert.equal(h.sent.length,50);
  assert.equal(h.db.prepare("SELECT reason FROM w2_effects WHERE event_id='a51'").get().reason,'suppressed:attention_cap_binding');
  h.clock.now+=1;
  assert.equal(await h.attention('thread-c').alert('Notice','x','c1'),false);
  assert.equal(h.sent.length,50);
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

test('W2a-34: the 3rd alert about jobs in one chain is suppressed through ownerAttention.alert',async t=>{
  const h=setup(t,id=>id.startsWith('job-')?'chain-root':id);
  optIn(h,'thread-a');
  const a=h.attention('thread-a');
  assert.equal(await a.alert('Notice','x','c1',{requestId:'job-1'}),true);
  assert.equal(await a.alert('Notice','x','c2',{requestId:'job-2'}),true);
  assert.equal(await a.alert('Notice','x','c3',{requestId:'job-3'}),false);
  assert.equal(h.sent.length,2);
  assert.equal(h.db.prepare("SELECT reason FROM w2_effects WHERE event_id='c3'").get().reason,'suppressed:attention_cap_chain');
  // An alert that names no job stays its own chain.
  assert.equal(await a.alert('Notice','x','c4'),true);
});

test('an alert that may have arrived answers so after the owner thread or its binding changed, and goes nowhere else',async t=>{
  const h=setup(t);
  bindOwnerAttention(h.db,h.effects,'thread-a');
  h.answer({});
  assert.equal((await h.attention('thread-a').alertResult('Notice','x','moved')).disposition,'uncertain');
  h.answer({state:'accepted'});
  bindOwnerAttention(h.db,h.effects,'thread-b');
  assert.equal((await h.attention('thread-b').alertResult('Notice','x','moved')).disposition,'uncertain');
  bindOwnerAttention(h.db,h.effects,null);bindOwnerAttention(h.db,h.effects,'thread-a');
  assert.equal((await h.attention('thread-a').alertResult('Notice','x','moved')).disposition,'uncertain');
  assert.equal(h.sent.length,1);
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
  bindOwnerAttention(h.db,h.effects,'thread-a');
  const a=h.attention('thread-a');
  for(const id of ['old-accepted','old-written','old-logged','old-unconfirmed','old-nothread']) await a.alert('Notice','x',id);
  assert.deepEqual(h.sent.map(x=>x.message),['Notice\nx'],'only the one definite non-send is tried again; accepted and unconfirmed legacy alerts are not');
  assert.equal(await a.alert('Notice','x','fresh'),true);
  assert.equal(h.sent.length,2);
});

async function withNotes(t,h,thread) {
  const {migrateAgentMessages}=await import('../src/agent-messages.mjs'),{migrateAgentCalls,placeKey}=await import('../src/agent-calls.mjs');
  h.db.exec('CREATE TABLE messages(message_id TEXT)');migrateAgentMessages(h.db);migrateAgentCalls(h.db,Date.now());
  bindOwnerAttention(h.db,h.effects,thread);
  return ownerAttention({db:h.db,effects:h.effects,transact:h.transact,threadId:thread,log:()=>{},
    admit:id=>h.db.prepare('INSERT INTO agent_message_places(message_id,place) VALUES(?,?)').run(id,placeKey({client:'t3',thread})),
    where:id=>({state:h.db.prepare('SELECT state FROM agent_messages WHERE message_id=?').get(id).state,reason:null}), // what the ledger did with it
    sanitize:(title,message)=>({title,message}),stamp:()=>new Date(h.clock.now).toISOString(),send:async args=>{h.sent.push(args);return {state:'accepted'};}});
}

test('worker notes have their own budget: 12 notes cannot suppress a bridge alert',async t=>{
  const h=setup(t);
  const a=await withNotes(t,h,'thread-a');
  let notified=0;
  for(let i=0;i<12;i++) if((await a.notify('dot',`note ${i}`,`k${i}`)).state==='delivered') notified++;
  assert.equal(notified,6,'notes stop at their own cap');
  assert.equal(await a.alert('Dalan attention','uncertain_delivery: check','alert:uncertain:n1'),true);
  assert.ok(h.sent.some(x=>x.message.includes('uncertain_delivery')),'the alert reached the owner');
});

test('routine alerts take four fifths of the places at most; ten stay free for real faults, whichever comes first',async t=>{
  const h=setup(t), a=await withNotes(t,h,'thread-a');
  const routine=i=>a.alertResult('Dalan attention',`digest ${i}`,`alert:pickup-digest:${i}`,{routine:true}), fault=i=>a.alert('Dalan attention',`fault ${i}`,`alert:fault:${i}`);
  for(let i=0;i<40;i++) assert.equal((await routine(i)).ok,true);
  assert.match((await routine(40)).disposition,/attention_cap_routine/);
  assert.equal((await routine(40)).ok,false,'the next pass gets the same answer and writes nothing');
  assert.equal(h.db.prepare("SELECT count(*) n FROM w2_effects WHERE event_id='alert:pickup-digest:40'").get().n,1);
  for(let i=0;i<10;i++) assert.equal(await fault(i),true);
  assert.equal(await fault(10),false,'fifty a day stays the limit');
  h.clock.now+=25*60*60*1000;
  for(let i=11;i<51;i++) assert.equal(await fault(i),true);
  assert.equal((await routine(40)).ok,false,'faults that came first leave no place for a routine one');
  assert.equal(await fault(51),true);
  h.clock.now+=25*60*60*1000;
  assert.equal((await routine(40)).ok,true,'a routine alert that was held back goes out once there is a place');
});

test('a note held back by the cap is sent once the window reopens, and a suppressed alert is re-raised once',async t=>{
  const h=setup(t);
  const a=await withNotes(t,h,'thread-a');
  for(let i=1;i<=50;i++) assert.equal(await a.alert('Notice','x',`a${i}`),true);
  assert.equal(await a.alert('Notice','x','a51'),false);
  const rows=()=>h.db.prepare("SELECT count(*) n FROM w2_effects WHERE event_id='a51'").get().n;
  assert.equal(await a.alert('Notice','x','a51'),false);
  assert.equal(rows(),1,'while the cap binds the same suppressed row is the answer');
  h.clock.now+=25*60*60*1000;
  assert.equal(await a.alert('Notice','x','a51'),true,'sent once the window reopens');
  assert.equal(await a.alert('Notice','x','a51'),true);
  assert.equal(h.sent.filter(x=>x.message==='Notice\nx').length,51,'a51 went out exactly once');
  for(let i=0;i<6;i++) await a.notify('dot',`n${i}`,`nk${i}`);
  assert.equal((await a.notify('dot','held','held-key')).state,'held');
  h.clock.now+=25*60*60*1000;await a.flushNotes();
  assert.equal((await a.notify('dot','held','held-key')).state,'delivered');
});

test('identical keyless worker text is one note per window, not one note forever',async t=>{
  const h=setup(t);
  const a=await withNotes(t,h,'thread-a');
  await a.notify('dot','same');await a.notify('dot','same');
  assert.equal(h.sent.length,1);
  h.clock.now+=NOTE_DEDUPE_WINDOW_MS+1;
  await a.notify('dot','same');
  assert.equal(h.sent.length,2);
  assert.equal(h.db.prepare("SELECT count(*) n FROM w2_effects WHERE event_id LIKE 'notify:%'").get().n,2);
});

test('a legacy accepted alert is final: it reports done, sends nothing and writes nothing',async t=>{
  const h=setup(t);
  h.db.prepare('INSERT INTO bridge_state VALUES(?,?)').run('attention:receipt:'+sha('legacy-ok'),JSON.stringify({condition:'legacy-ok',state:'accepted',at:'2026-12-01T00:00:00.000Z',reason:null}));
  backfillAttentionReceipts(h.db);
  const a=await withNotes(t,h,'thread-a');
  const before=h.db.prepare('SELECT count(*) n FROM w2_effects').get().n;
  assert.equal(await a.alert('Notice','x','legacy-ok'),true);
  assert.equal(h.sent.length,0);
  assert.equal(h.db.prepare('SELECT count(*) n FROM w2_effects').get().n,before);
});
