// The owner's agents and the one bell (docs/design/reach-my-agent.md), on a real store with pretended time and doors.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Store} from './store.mjs';
import {agentMessages} from './agent-messages.mjs';
import {createAgentCalls,isFolder,placeKey} from './agent-calls.mjs';
import {createWorkOwner,recordSender} from './work-owner.mjs';
import {createThreadMessages} from './thread-messages.mjs';
import {createUnreadReturn} from './unread-return.mjs';
import {submitAfter,dueFollowups,releaseBody,settle} from './held-followups.mjs';
import {RETURN_BINDING_OPTED_OUT} from './wake.mjs';
import {withConsumer} from './test-support/fixture-consumer.mjs';
import {readSentBy,SENT_BY_HEADER} from './consumer.mjs';
import {createRequesterWorkRoute,unreadMessages} from './mcp-stdio.mjs';
import {sealOwnerPolicy} from './w2-owner-policy.mjs';
import {W2_OWNER} from './w2-effects.mjs';

const MIN=60_000, HOUR=60*MIN, A='session:claude:11111111-1111-4111-8111-111111111111', B='session:claude:22222222-2222-4222-8222-222222222222', C='session:codex:33333333-3333-4333-8333-333333333333';
const at=(address,folder,more={})=>({address,client:address.split(':')[1],config:'/home/u/.config',folder,process:{pid:4242,start:'7'},environment:{HOME:'/home/u'},...more});

function bench(t,{wake=true,thread,threadClosed,limits={thread:20,total:100,threadKept:5,totalKept:20}}={}) {
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agent-calls-')); t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  let time=Date.parse('2026-01-05T12:00:00Z'), closed=[], folders=true, answer={accepted:true}, work=[];
  const store=new Store(path.join(home,'bridge.db'),{now:()=>time}); t.after(()=>store.db.close());
  const owner=createWorkOwner({store,visit:async()=>{}});
  store.inTransaction(()=>sealOwnerPolicy(store.db,{owner:W2_OWNER,timeZone:'UTC',now:time}));
  const workOwner={...owner,unreadFor:({consumer})=>work.filter(row=>row.for===consumer),isFor:(id,{consumer})=>work.some(row=>row.request_id===id&&row.for===consumer)};
  const make=()=>createAgentCalls({store,workOwner,thread,threadClosed,folderThere:()=>folders,starts:()=>({total:0,limits}),openClosed:async asked=>{ closed.push(asked); return typeof answer==='function'?answer():answer; }});
  const it={store,make,calls:make(),closed,answer:value=>{answer=value;}, folders:value=>{folders=value;},work,pass:ms=>{time+=ms;}, n:0,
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

/** A finished job that agent A sent, straight into the store. */
function jobs(b) {
  b.store.db.exec('PRAGMA foreign_keys=OFF'); const iso=ms=>new Date(b.store.nowMs()+ms).toISOString(), cols=b.store.db.prepare('PRAGMA table_info(assignments)').all();
  return (id,created)=>{ const need=cols.filter(c=>c.notnull&&c.dflt_value===null||['request_id','created_at','target_worker'].includes(c.name)); b.store.db.prepare('INSERT INTO '+`assignments(${need.map(c=>c.name)}) VALUES(${need.map(()=>'?')})`).run(...need.map(c=>c.name==='request_id'?id:c.name==='created_at'?created:c.type.includes('INT')?0:'x'));
    b.work.push({for:A,request_id:id,question_id:'',outcome:'completed',at:iso(0)}); };
}
test('results and questions ring the same way: after two minutes, never those from before the update or that another way tells',async t=>{
  const b=bench(t), iso=ms=>new Date(b.store.nowMs()+ms).toISOString(), door=b.calls.door(at(A,'/work/shop',{can_ring:true}));
  const job=jobs(b);
  job('req_old',iso(-HOUR)); job('req_else',iso(0)); job('req_new',iso(0)); b.calls.elsewhere('req_else');
  await b.calls.tick(); assert.equal(await now(door),'still open'); b.pass(3*MIN); await b.calls.tick();
  const {bell}=await door; assert.match(bell.line_cli,/^Dalan: 1 waiting for you: req_new: completed \(dalan get req_new\)/);
});

test('a restart keeps what rang, and a door of an unknown form is refused',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const door=b.calls.door(at(A,'/work/shop',{can_ring:true})); b.say(); await b.calls.tick(); assert.ok((await door).bell);
  const after=b.make(), again=after.door(at(A,'/work/shop',{can_ring:true})); await after.tick(); assert.equal(await now(again),'still open'); assert.equal(after.isOn(),true);
  for(const bad of [{address:'session:claude:x/../y'},{folder:'a\nb'},{process:{pid:1,start:'1'}},{client:'codex'}]) assert.throws(()=>after.remember({...at(A,'/work/shop'),...bad}));
});

test('closing a message hands nothing over, and the sender hears that; reading it does',t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const shut=b.say(), read=b.say();
  b.calls.close(shut); assert.deepEqual(b.calls.receipt(shut),{state:'waiting',reason:'closed_by_owner'}); assert.deepEqual(b.calls.messagesFor({address:A}).map(row=>row.message_id),[read]);
  b.calls.handed(read); b.calls.close(read); assert.equal(b.calls.receipt(read).state,'handed_over');
});

test('one remote agent calls six times a day; the rest waits on the list, and another agent has places of its own',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const ring=async()=>{ const door=b.calls.door(at(A,'/work/shop',{can_ring:true})); await b.calls.tick(); return now(door); };
  for(let i=0;i<6;i++) { b.say(); assert.ok((await ring()).bell,`message ${i+1}`); b.pass(MIN); }
  const seventh=b.say(); assert.equal(await ring(),'still open'); assert.deepEqual(b.calls.receipt(seventh),{state:'waiting',reason:'limit'}); assert.equal(b.calls.messagesFor({address:A}).length,7);
  b.say('moss'); assert.match((await ring()).bell.line_cli,/^Dalan: 1 waiting for you: a message from moss /); b.pass(25*HOUR); assert.ok((await ring()).bell);
});

test('what an older version may have sent is said, and rings no more; what it saved has a place after the way forward',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const perhaps=b.say();
  b.store.db.prepare("UPDATE agent_messages SET state='uncertain' WHERE message_id=?").run(perhaps); // 0.9.151 sent it and lost the answer
  const {row}=b.store.inTransaction(()=>agentMessages(b.store.db).store('fern','written in between','between',b.store.stamp()));
  b.calls=b.make(); assert.equal(b.calls.receipt(row.message_id).state,'waiting'); assert.equal(b.calls.messagesFor({address:A}).length,2);
  const door=b.calls.door(at(A,'/work/shop',{can_ring:true})); await b.calls.tick(); const {bell}=await door; assert.match(bell.line_cli,new RegExp(row.message_id)); assert.doesNotMatch(bell.line_cli,new RegExp(perhaps));
});

test('a closed session does not start when the person said no while Dalan looked for its client',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); b.say(); b.pass(2*MIN);
  b.answer(()=>{ const [asked]=b.closed; assert.equal(asked.still(),true); b.calls.wake(false); assert.equal(asked.still(),false); return {accepted:false,reason:'switched_off'}; });
  await b.calls.tick(); assert.equal(b.closed.length,1); assert.equal(b.calls.receipt(b.calls.openMessages()[0].message_id).reason,'off');
});

test('a T3 thread: chosen needs the yes, excluded gets nothing, and a message that waits for one goes to no other',t=>{
  const never=new Map(), one='00000000-0000-4000-8000-0000000000b1', two='00000000-0000-4000-8000-0000000000b2', b=bench(t,{wake:false,thread:one,threadClosed:id=>never.get(id)??null}), box=agentMessages(b.store.db);
  const waiting=id=>box.waiting('fern',placeKey({client:'t3',thread:id})).length; assert.equal(b.calls.threadShut(one),null,'limits.json named it: the yes from before');
  const id=b.say(); assert.equal(waiting(one),1); assert.equal(waiting(two),0);
  b.calls.choose({to:'place',place:{client:'t3',thread:two}}); assert.equal(waiting(two),0); assert.equal(b.calls.receipt(id).reason,'gone'); assert.equal(b.calls.forPerson()[0].message_id,id,'on the list of the person at once');
  assert.equal(b.calls.threadShut(two),'off'); b.calls.wake(true); assert.equal(b.calls.threadShut(two),null); never.set(two,'off'); assert.equal(b.calls.threadShut(two),'off');
  never.set(two,'gone'); const late=b.say(); assert.deepEqual(b.calls.receipt(late),{state:'waiting',reason:'gone'}); assert.ok(b.calls.forPerson().some(row=>row.message_id===late),'a deleted thread: on the list of the person at once');
});

test('a message for an agent that is gone is on the list of the person at once',t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop')); b.calls.choose({to:'place',place:{client:'claude',config:'/home/u/.config',folder:'/work/shop'}}); b.pass(8*24*HOUR);
  const id=b.say(); assert.equal(b.calls.receipt(id).reason,'gone'); assert.equal(b.calls.forPerson()[0].message_id,id);
});
test('a call names all that waits from a remote agent and counts once; what nobody can hear takes no call away',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const ids=Array.from({length:20},()=>{ b.pass(1); return b.say(); }), more=[0,0,0].map(()=>{ b.pass(1); return b.say(); });
  for(let i=0;i<6;i++) b.say('fern',{requestId:`req_nobody_${i}`});
  const ring=async()=>{ const door=b.calls.door(at(A,'/work/shop',{can_ring:true})); await b.calls.tick(); return now(door); };
  const {bell}=await ring(); for(const id of ids) { assert.match(bell.line_cli,new RegExp(id)); assert.equal(b.calls.receipt(id).state,'called'); }
  assert.match(bell.line_cli,/^Dalan: 23 waiting .*; and 3 more messages \(dalan messages\)\. /); for(const id of more) assert.equal(b.calls.receipt(id).state,'called');
  for(let i=0;i<5;i++) { b.say(); assert.ok((await ring()).bell,'also in one millisecond, each is a call'); }
  const last=b.say(); assert.equal(await ring(),'still open'); assert.deepEqual(b.calls.receipt(last),{state:'waiting',reason:'limit'});
});
test('a no of the person closes also the thread that limits.json names',t=>{
  const one='00000000-0000-4000-8000-0000000000b1', b=bench(t,{wake:false,thread:one}); assert.equal(b.calls.threadShut(one),null);
  b.calls.wake(false); assert.equal(b.calls.threadShut(one),'off'); assert.equal(b.calls.receipt(b.say()).reason,'off'); b.calls.wake(true); assert.equal(b.calls.threadShut(one),null);
});
test('a note about a job whose sender wants no call calls nobody, on every client, and stays on the list',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); b.work.push({request_id:'req_quiet',for:A,at:b.store.stamp()}); b.calls.elsewhere('req_quiet');
  const id=b.say('fern',{requestId:'req_quiet'}), door=b.calls.door(at(A,'/work/shop',{can_ring:true})); await b.calls.tick();
  assert.equal(await now(door),'still open'); assert.deepEqual(b.calls.aboutJobs(),[]); assert.deepEqual(b.calls.receipt(id),{state:'waiting',reason:'with_the_job'}); assert.equal(b.calls.messagesFor({address:A})[0].message_id,id);
});
test('a closed agent whose folder is gone cannot come, so its message is on the list of the person at once',t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const id=b.say(); assert.notEqual(b.calls.receipt(id).reason,'gone'); assert.deepEqual(b.calls.forPerson(),[]);
  b.folders(false); assert.equal(b.calls.receipt(id).reason,'gone'); assert.equal(b.calls.forPerson()[0].message_id,id);
});
test('a result waits for the last call about a result, not for one about a message',async t=>{
  const b=bench(t); b.calls.remember(at(A,'/work/shop',{typed:true})); const ring=async()=>{ const door=b.calls.door(at(A,'/work/shop',{can_ring:true})); await b.calls.tick(); return now(door); };
  const job=jobs(b), done=id=>{ job(id,b.store.stamp()); b.pass(3*MIN); };
  b.say(); assert.ok((await ring()).bell); done('req_one'); assert.match((await ring()).bell.line_cli,/req_one: completed/);
  done('req_two'); assert.equal(await ring(),'still open'); b.pass(8*MIN); assert.match((await ring()).bell.line_cli,/req_two: completed/);
});

test('many messages keep no question and no result out: these come first by name, and a question may use the starts kept for it',async t=>{
  const b=bench(t,{limits:{thread:2,total:100,threadKept:1,totalKept:0}}), ring=async()=>{ const door=b.calls.door(at(A,'/work/shop',{can_ring:true})); await b.calls.tick(); return now(door); };
  b.calls.remember(at(A,'/work/shop',{typed:true})); b.say(); assert.ok((await ring()).bell);
  const mail=Array.from({length:21},(_,i)=>b.say(`agent${i%7}`)); assert.equal(await ring(),'still open','only a question may use the last start');
  const job=jobs(b), when=b.store.stamp(); job('job_done',when); job('job_asks',when); Object.assign(b.work.find(row=>row.request_id==='job_asks'),{question_id:'q1',human:false}); b.pass(2*MIN);
  const {bell}=await ring(); assert.match(bell.line_cli,/^Dalan: 23 waiting for you: job_asks: the worker asks something .*job_done: completed .*and 3 more messages/);
  assert.ok(mail.every(id=>b.calls.receipt(id).state==='called'));
});

test('a session can be called only through an open door that may ring, or with a command that opens it again',async t=>{
  const b=bench(t); assert.equal(b.calls.callable(A),false); assert.equal(b.calls.callable(undefined),false);
  b.calls.remember(at(A,'/work/shop')); assert.equal(b.calls.callable(A),true); b.calls.remember(at(C,'/work/shop',{process:null})); assert.equal(b.calls.callable(C),false);
  b.folders(false); assert.equal(b.calls.callable(A),false,'its folder is gone'); b.folders(true);
  void b.calls.door(at(A,'/work/shop',{can_ring:false})); assert.equal(b.calls.callable(A),false,'it is open and cannot be started from outside');
});

test('only a folder that can be read is one: not a file, a loop of links or nothing, and none of them is an error',t=>{
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'agent-folder-')), at=name=>path.join(home,name); t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  fs.writeFileSync(at('file'),''); fs.symlinkSync(at('loop'),at('loop'));
  assert.deepEqual([home,at('file'),at('loop'),at('none'),at('file/below')].map(isFolder),[true,false,false,false,false]);
});

// Exercise the real lists together. The only clients are a recording command and a pretend thread.
const THREAD='thread-aaaaaaaa', SUBJECT='local-principal', TOKEN='fixture-owner-token';
const task=request_id=>({schema_version:1,request_id,title:'Check this',brief:'Read the file and summarize it.',inputs:[],execution_scope:'read-only',expected_output:'text'});
function scenario(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'carry-on-')), file=path.join(root,'bridge.db');
  let time=Date.parse('2026-01-05T12:00:00Z'), store, messages, calls;
  const sent=[], person=[], session=[], errors=[], view={state:'open',account:'one',model:'small',parent:null};
  const visit=async(thread,work)=>work({view,send:async({text,allowed})=>{
    assert.ok(allowed()); sent.push({thread,text}); return 'started';
  }});
  function start() {
    store=new Store(file,{now:()=>time});
    messages=createThreadMessages({store,visit,log:event=>{if(event.kind!=='thread_message')errors.push(event);}});
    const workOwner=store.workOwner=createWorkOwner({store,visit});
    calls=store.agentCalls=createAgentCalls({store,workOwner,starts:messages.startsNow,log:event=>errors.push(event),
      openClosed:async({address,line})=>{session.push({address,line});return {accepted:true};}});
    store.unreadReturn=createUnreadReturn({store,workOwner,may:messages.may,reaches:messages.reaches,log:event=>{if(event.kind!=='unread_results_message')errors.push(event);},
      route:{ready:()=>true,state:()=>'delivered',tell:async(_,text)=>{person.push(text);return 'delivered';}}});
  }
  start();
  t.after(()=>{store.db.close();fs.rmSync(root,{recursive:true,force:true});});
  store.transaction(()=>sealOwnerPolicy(store.db,{owner:W2_OWNER,timeZone:'UTC',now:time}));
  calls.wake(true); messages.on({questions:true,helpers:true});
  const submit=(id,{consumer=A,thread=null,session=A}={})=>{
    messages.record(id,thread); recordSender(store,id,{session,thread});
    store.submit(...withConsumer(Store,[task(id),{mode:'none'},'',TOKEN],consumer));
    return id;
  };
  const claim=id=>store.claim(id,'fixture-run',SUBJECT,40,null,'dot','acq-'+id,60000);
  const finish=id=>store.finish(id,claim(id).claim_id,'completed','REMOTE WORDS','REMOTE WORDS',SUBJECT);
  return {get store(){return store;},get owner(){return store.workOwner;},get calls(){return calls;},get messages(){return messages;},
    sent,session,person,view,submit,claim,finish,restart(ms){store.db.close();time+=ms;start();},
    async pass(ms){ time+=ms; await messages.tick(); await calls.tick(); await store.unreadReturn.tick(); assert.deepEqual(errors,[]); }};
}

test('a progress blocker tells the worker how to ask, without turning its words into a question',async t=>{
  const w=scenario(t), id=w.submit('note_only'), claim=w.claim(id);
  w.calls.remember(at(A,'/work'));
  const replies=['QUESTION: choose one','BLOCKED: cannot proceed'].map(note=>w.store.progress(id,claim.claim_id,note));
  await w.pass(3*MIN);
  assert.deepEqual(w.session,[]); assert.deepEqual(w.store.waitingOnOwnerAnswers(id),[]);
  for(const reply of replies) { assert.equal(reply.terminal,false); assert.match(reply.request_action,/ask_question/); }
});

test('a held opt-out survives release and never calls a session or a thread; unread after a day, the person hears of it once',async t=>{
  const w=scenario(t), prior=w.submit('first_job'), id='after_job';
  w.calls.remember(at(A,'/work'));
  recordSender(w.store,id,{session:A,thread:THREAD});
  assert.equal(submitAfter(w.store,{assignment:task(id),consumer:A,owner_token:TOKEN,delivery:'none',
    return_binding_reason:RETURN_BINDING_OPTED_OUT,after:{prior_id:prior,prior_token:TOKEN}}).status,'held');
  w.finish(prior); w.store.recordConsumed(prior,'get',[A]);
  const [held]=dueFollowups(w.store.db,1,w.store.nowMs()), replay=releaseBody(w.store,held,'completed');
  assert.equal(replay.return_binding_reason,RETURN_BINDING_OPTED_OUT);
  w.submit(id,{consumer:replay.consumer,session:null}); w.calls.elsewhere(id); settle(w.store,id,'released');
  w.finish(id); await w.pass(3*MIN);
  assert.match(w.owner.turnLine({consumer:A}),/after_job/);
  await w.pass(25*HOUR); await w.pass(25*HOUR); assert.deepEqual(w.session,[]); assert.deepEqual(w.sent,[]);
  assert.equal(w.person.length,1); assert.match(w.person[0],/after_job/);
});

test('a continuing offer reaches the session above its helper after half an hour, once',async t=>{
  const w=scenario(t); w.calls.remember(at(A,'/work'));
  const handle='sg_aaaaaaaaaaaaaaaaaaaaaaaa', id='helper_job';
  const offer=createRequesterWorkRoute({credential:()=>TOKEN,call:async(route,{payload,headers})=>{
    if(route.startsWith('/subagent')) return {subagent_id:handle,work:[]};
    assert.equal(route,'/submit'); assert.equal(payload.consumer,'subagent:'+handle);
    assert.notEqual(payload.return_binding_reason,RETURN_BINDING_OPTED_OUT);
    w.submit(id,{consumer:payload.consumer,...readSentBy(headers[SENT_BY_HEADER])});
    return {request_id:id,subagent_id:handle,status:'queued'};
  }});
  const before=process.env.CLAUDE_CODE_SESSION_ID;
  try {
    process.env.CLAUDE_CODE_SESSION_ID=A.split(':')[2];
    const reply=await offer('dalan_work_offer',{assignment:task(id),subagent_id:handle});
    assert.equal(reply.structuredContent.status,'queued',JSON.stringify(reply.structuredContent));
  } finally { if(before===undefined) delete process.env.CLAUDE_CODE_SESSION_ID; else process.env.CLAUDE_CODE_SESSION_ID=before; }
  w.finish(id);
  await w.pass(3*MIN); assert.deepEqual(w.session,[]);
  await w.pass(27*MIN); await w.pass(HOUR);
  assert.deepEqual(w.session.map(row=>row.address),[A]); assert.match(w.session[0].line,/helper_job/);
});

test('a new session in the same folder is not proof of a job sender, but a thread survives an account change',async t=>{
  const w=scenario(t);
  w.calls.remember(at(B,'/work',{process:null})); w.finish(w.submit('folder_job',{consumer:B,session:B}));
  w.finish(w.submit('thread_job',{thread:THREAD,consumer:B,session:B}));
  w.calls.remember(at(A,'/work')); w.view.account='two'; await w.pass(3*MIN);
  assert.equal(w.owner.turnLine({consumer:A}),null); assert.deepEqual(w.session,[]);
  assert.match(w.owner.turnLine({consumer:A,thread:THREAD}),/thread_job/);
  assert.deepEqual(w.sent.map(row=>row.thread),[THREAD]); assert.match(w.sent[0].text,/thread_job/);
});

test('the sender hears of a queue expiry or final refusal, never of its own cancel',async t=>{
  const w=scenario(t); w.calls.remember(at(A,'/work'));
  for(const [prefix,who] of [['session',{}],['thread',{thread:THREAD,consumer:B,session:B}]]) {
    w.store.cancel(w.submit(prefix+'_cancel',who));
    const late=w.submit(prefix+'_expiry',who);
    w.store.db.prepare('UPDATE assignments SET valid_until=? WHERE request_id=?').run(w.store.stamp(),late);
    assert.ok(w.store.sweepExpired().includes(late));
    const refused=w.submit(prefix+'_refused',who), claim=w.claim(refused);
    w.store.releaseWorkerClaim(refused,claim.claim_id,claim.epoch,'REMOTE WORDS',{subject:SUBJECT,worker:'dot',endContext:{end_kind:'handed_back',detail:'refused'}});
  }
  await w.pass(MIN); assert.deepEqual(w.sent,[]); assert.deepEqual(w.session,[]);
  await w.pass(2*MIN);
  for(const [prefix,text] of [['session',w.session[0]?.line],['thread',w.sent[0]?.text]]) {
    assert.match(text,new RegExp(prefix+'_refused')); assert.match(text,new RegExp(prefix+'_expiry'));
    assert.doesNotMatch(text,/cancel|REMOTE WORDS/);
  }
  w.restart(HOUR); await w.pass(0);
  assert.equal(w.sent.length,1); assert.equal(w.session.length,1);
  await w.pass(24*HOUR);
  assert.equal(w.sent.filter(row=>row.text.includes('thread_expiry')).length,1,'an older sender reminder must not repeat the end');
  const recorded=w.store.db.prepare("SELECT i.message_id,u.sender_message FROM thread_message_items i JOIN unread_returns u USING(request_id) WHERE i.request_id='thread_expiry' AND i.question_id=''").get();
  assert.ok(recorded?.message_id); assert.equal(recorded.sender_message,recorded.message_id);
});

test('a queue expiry respects the owner switch, thread, account and model exclusions, and a read',async t=>{
  const w=scenario(t), id=w.submit('held_expiry',{thread:THREAD,consumer:B,session:B});
  w.store.db.prepare('UPDATE assignments SET valid_until=? WHERE request_id=?').run(w.store.stamp(),id);
  assert.ok(w.store.sweepExpired().includes(id));
  for(const [kind,value] of [['thread',THREAD],['account',w.view.account],['model',w.view.model]]) {
    assert.equal(w.messages.setRule({kind,id:value}).ok,true);
    await w.pass(3*MIN); assert.deepEqual(w.sent,[]);
    w.messages.setRule({kind,id:value,add:false});
  }
  w.store.recordConsumed(id,'get',[B]); await w.pass(3*MIN);
  assert.deepEqual(w.sent,[]);
  w.messages.off();
  const off=w.submit('off_expiry',{thread:THREAD,consumer:B,session:B});
  w.store.db.prepare('UPDATE assignments SET valid_until=? WHERE request_id=?').run(w.store.stamp(),off);
  assert.ok(w.store.sweepExpired().includes(off)); await w.pass(3*MIN);
  w.messages.on(); await w.pass(3*MIN);
  assert.deepEqual(w.sent,[]); assert.match(w.owner.turnLine({thread:THREAD}),/off_expiry/);
});

test('during a long turn each tool reply can name waiting jobs, including with the plugin',async t=>{
  const w=scenario(t); w.finish(w.submit('long_turn')); w.finish(w.submit('long_task',{consumer:C,session:C})); await w.pass(11*MIN);
  for(const [consumer,env,expected] of [[C,{CODEX_THREAD_ID:C.split(':')[2]},/long_task/],[A,{CLAUDE_PLUGIN_ROOT:'/plugin',CLAUDE_CODE_SESSION_ID:A.split(':')[2]},/long_turn/]]) {
    const say=unreadMessages({env,look:()=>w.owner.replyLine({consumer})});
    for(let i=0;i<2;i++) {
      const reply=await say('tools/call')({result:{content:[]}});
      assert.match(reply.result.content.at(-1)?.text??'',expected);
    }
  }
});

test('a job finished before shutdown calls once on restart an hour later',async t=>{
  const w=scenario(t); w.calls.remember(at(A,'/work')); w.finish(w.submit('late_job'));
  w.restart(HOUR); await w.pass(0); w.restart(HOUR); await w.pass(0);
  assert.deepEqual(w.session.map(row=>row.address),[A]); assert.match(w.session[0].line,/late_job/);
  assert.equal(w.store.db.prepare('PRAGMA user_version').get().user_version,92);
});
