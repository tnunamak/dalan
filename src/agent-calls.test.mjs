// The owner's agents and the one bell (docs/design/reach-my-agent.md), on a real store with pretended time and doors.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from './store.mjs';
import {agentMessages} from './agent-messages.mjs';
import {createAgentCalls} from './agent-calls.mjs';
import {createWorkOwner} from './work-owner.mjs';
import {sealOwnerPolicy} from './w2-owner-policy.mjs';
import {W2_OWNER} from './w2-effects.mjs';

const MIN=60_000, HOUR=60*MIN, A='session:claude:11111111-1111-4111-8111-111111111111', B='session:claude:22222222-2222-4222-8222-222222222222', C='session:codex:33333333-3333-4333-8333-333333333333';
const at=(address,folder,more={})=>({address,client:address.split(':')[1],config:'/home/u/.config',folder,process:{pid:4242,start:'7'},environment:{HOME:'/home/u'},...more});

function bench(t,{wake=true,limits={thread:20,total:100,threadKept:5,totalKept:20}}={}) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agent-calls-')); t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  let time=Date.parse('2026-01-05T12:00:00Z'), closed=[], answer={accepted:true}, work=[];
  const store=new Store(path.join(home,'bridge.db'),{now:()=>time}); t.after(()=>store.db.close());
  const owner=createWorkOwner({store,visit:async()=>{}});
  store.inTransaction(()=>sealOwnerPolicy(store.db,{owner:W2_OWNER,timeZone:'UTC',now:time}));
  const workOwner={...owner,unreadFor:({consumer})=>work.filter(row=>row.for===consumer),isFor:(id,{consumer})=>work.some(row=>row.request_id===id&&row.for===consumer)};
  const make=()=>createAgentCalls({store,workOwner,starts:()=>({total:0,limits}),openClosed:async asked=>{ closed.push(asked); return typeof answer==='function'?answer():answer; }});
  const it={store,make,calls:make(),closed,answer:value=>{answer=value;},work,pass:ms=>{time+=ms;}, n:0,
    say(worker='fern',more={}) { const {row}=store.inTransaction(()=>{ const kept=agentMessages(store.db).store(worker,`WORDS ${++it.n}`,`k${it.n}`,store.stamp()); it.calls.admit(kept.row.message_id,more); return kept; }); return row.message_id; },
    state:id=>agentMessages(store.db).get(id).state};
  if(wake) it.calls.wake(true);
  return it;
}
const now=promise=>Promise.race([promise,new Promise(resolve=>setTimeout(()=>resolve('still open'),30))]);

test('a message rings the open agent where the person typed last, once, without a word of the remote agent',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); b.pass(MIN); b.calls.remember(at(B,'/work/other'));
  const door=b.calls.door(at(A,'/work/shop',{can_ring:true})), other=b.calls.door(at(B,'/work/other',{can_ring:true})), id=b.say();
  assert.equal(b.calls.receipt(id).state,'waiting'); await b.calls.tick();
  const {bell}=await door; assert.match(bell.line_cli,new RegExp(`1 waiting for you: a message from fern \\(dalan get ${id}\\)`)); assert.match(bell.line_tools,/dalan_result amsg_/); assert.doesNotMatch(bell.line_cli,/WORDS/);
  assert.equal(await now(other),'still open'); assert.equal(b.calls.receipt(id).state,'called'); assert.equal(b.state(id),'uncertain','0.9.151 never sends it');
  for(const wait of [MIN,HOUR,25*HOUR]) { b.pass(wait); b.calls.remember(at(A,'/work/shop')); const again=b.calls.door(at(A,'/work/shop',{can_ring:true})); await b.calls.tick(); assert.equal(await now(again),'still open'); }
  assert.equal(b.calls.messagesFor({address:A}).length,1,'and it is still on the list'); b.calls.handed(id);
  assert.equal(b.calls.receipt(id).state,'handed_over'); assert.equal(b.calls.messagesFor({address:A}).length,0); assert.equal(b.calls.unanswered().length,1);
});

test('a message keeps its place: another agent does not take it, a new session in the same folder does',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const id=b.say(); b.pass(MIN);
  b.calls.remember(at(B,'/work/other',{typed:true})); assert.deepEqual(b.calls.messagesFor({address:B}),[]);
  b.calls.remember(at(B,'/work/shop',{typed:true})); assert.equal(b.calls.messagesFor({address:B})[0].message_id,id);
  b.calls.remember(at(C,'/work/shop',{typed:true})); assert.deepEqual(b.calls.messagesFor({address:C}),[],'another client is another place');
});

test('between several agents Dalan does not guess: it rings none, each says it until it is answered or closed',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop')); b.calls.remember(at(C,'/work/other'));
  const door=b.calls.door(at(A,'/work/shop',{can_ring:true})), id=b.say(); await b.calls.tick(); assert.equal(await now(door),'still open');
  assert.deepEqual(b.calls.receipt(id),{state:'waiting',reason:'several'}); b.calls.handed(id);
  for(const address of [A,C]) assert.equal(b.calls.messagesFor({address}).length,1); assert.equal(b.calls.openMessages().length,1);
  b.calls.close(id); assert.equal(b.calls.messagesFor({address:C}).length,0);
});

test('the choice of the person: one place, or nobody; a later choice moves no message',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); b.calls.remember(at(C,'/work/other'));
  b.calls.choose({to:'place',place:{client:'codex',config:'/home/u/.config',folder:'/work/other'}}); const id=b.say(); assert.equal(b.calls.messagesFor({address:C})[0].message_id,id);
  b.calls.choose({to:'nobody'}); assert.equal(b.calls.messagesFor({address:C}).length,1); const mine=b.say(); assert.deepEqual(b.calls.receipt(mine),{state:'waiting',reason:'nobody'});
  assert.equal(b.calls.messagesFor({address:C}).length,1); assert.equal(b.calls.openMessages().length,2); assert.throws(()=>b.calls.choose({to:'place'}),/invalid choice/);
});

test('nothing rings while it is off, paused or at the limit, and the reason is told',async t=>{
  const b=bench(t,{wake:false}); b.calls.remember(at(A,'/work/shop',{typed:true})); const door=b.calls.door(at(A,'/work/shop',{can_ring:true})), id=b.say();
  await b.calls.tick(); assert.equal(await now(door),'still open'); assert.equal(b.calls.receipt(id).reason,'off');
  b.calls.wake(true); await b.calls.tick(); assert.ok((await door).bell);
  const c=bench(t,{limits:{thread:1,total:100,threadKept:0,totalKept:0}}); c.calls.remember(at(A,'/work/shop',{typed:true}));
  const first=c.calls.door(at(A,'/work/shop',{can_ring:true})); c.say(); await c.calls.tick(); assert.ok((await first).bell);
  const second=c.calls.door(at(A,'/work/shop',{can_ring:true})), more=c.say(); await c.calls.tick(); assert.equal(await now(second),'still open'); assert.equal(c.calls.receipt(more).reason,'limit');
  c.pass(25*HOUR); await c.calls.tick(); assert.ok((await second).bell,'and it goes out when there is room');
});

test('a closed session is carried on once; a refusal tells nothing and is tried later; an unknown end is not repeated',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const id=b.say(); b.pass(2*MIN);
  b.answer({accepted:false,reason:'running'}); await b.calls.tick(); assert.equal(b.calls.receipt(id).state,'waiting'); assert.equal(b.state(id),'stored'); await b.calls.tick(); assert.equal(b.closed.length,1);
  b.pass(11*MIN); b.answer(()=>{ throw new Error('lost'); }); await b.calls.tick(); assert.equal(b.closed.length,2); assert.equal(b.calls.receipt(id).state,'called');
  b.pass(HOUR); await b.calls.tick(); assert.equal(b.closed.length,2); assert.equal(b.closed[1].place.folder,'/work/shop');
});

test('results and questions ring the same way: after two minutes, never those from before the update or that another way tells',async t=>{
  const b=bench(t), iso=ms=>new Date(b.store.nowMs()+ms).toISOString(), door=b.calls.door(at(A,'/work/shop',{can_ring:true}));
  b.store.db.exec('PRAGMA foreign_keys=OFF'); const cols=b.store.db.prepare('PRAGMA table_info(assignments)').all();
  const job=(id,created)=>{ const need=cols.filter(c=>c.notnull&&c.dflt_value===null||['request_id','created_at'].includes(c.name)); b.store.db.prepare(`INSERT INTO assignments(${need.map(c=>c.name)}) VALUES(${need.map(()=>'?')})`).run(...need.map(c=>c.name==='request_id'?id:c.name==='created_at'?created:c.type.includes('INT')?0:'x'));
    b.work.push({for:A,request_id:id,question_id:'',outcome:'completed',at:iso(0)}); };
  job('req_old',iso(-HOUR)); job('req_else',iso(0)); job('req_new',iso(0)); b.calls.elsewhere('req_else');
  await b.calls.tick(); assert.equal(await now(door),'still open'); b.pass(3*MIN); await b.calls.tick();
  const {bell}=await door; assert.match(bell.line_cli,/^Dalan: 1 waiting for you: req_new: completed \(dalan get req_new\)/);
});

test('a restart keeps what rang, and a door of an unknown form is refused',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const door=b.calls.door(at(A,'/work/shop',{can_ring:true})); b.say(); await b.calls.tick(); assert.ok((await door).bell);
  const after=b.make(), again=after.door(at(A,'/work/shop',{can_ring:true})); await after.tick(); assert.equal(await now(again),'still open'); assert.equal(after.isOn(),true);
  for(const bad of [{address:'session:claude:x/../y'},{folder:'a\nb'},{process:{pid:1,start:'1'}},{client:'codex'}]) assert.throws(()=>after.remember({...at(A,'/work/shop'),...bad}));
});
