import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cpSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {createThreadMessages,messageText,THREAD_MESSAGE_RULES as RULES} from './thread-messages.mjs';
import {agentThread,parentOf,threadView,turnOf} from './t3-thread-messages.mjs';
import {returnThread} from './requester-thread.mjs';
import {sealOwnerPolicy} from './w2-owner-policy.mjs';
import {W2_OWNER} from './w2-effects.mjs';

const MIN=60_000, HOUR=60*MIN, subject='local-principal', A='thread-aaaaaaaa', B='thread-bbbbbbbb';

// A new Store takes over a second to set up, so each test starts from a copy of one empty database.
const blankRoot=mkdtempSync(join(tmpdir(),'thread-messages-blank-')), blank=join(blankRoot,'state.db');
{ const store=new Store(blank); store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); store.db.close(); }
test.after(()=>rmSync(blankRoot,{recursive:true,force:true}));

/** A real Store with a clock the test moves, and a T3 that keeps each message ID once, as the real one does. */
function world(t,{quiet=[]}={}) {
  const root=mkdtempSync(join(tmpdir(),'thread-messages-'));
  let now=Date.parse('2026-01-05T12:00:00Z'), jobs=0;
  cpSync(blankRoot,root,{recursive:true});
  const store=new Store(join(root,'state.db'),{now:()=>now});
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  const threads=new Map(), t3={down:false,loseAnswer:false,shows:true,beforeSend:null,sends:0,visits:[],queues:false,refuse:false}, refused=new Set();
  const thread=(id,state='idle',account='account-one')=>threads.set(id,{state,account,parent:null,messages:[]}).get(id);
  thread(A); thread(B);
  const visit=async(id,work)=>{
    if(t3.down) throw new Error('down'); t3.visits.push(id);
    const row=threads.get(id), seen=(row?.messages??[]).filter(x=>!x.hidden), turn=(list,m)=>{ const x=list.find(y=>y.messageId===m); return t3.shows&&x?x.started?'started':'joined':null; };
    return work({view:row?{state:row.state==='held'?'held':['gone','archived'].includes(row.state)?'gone':'open',reason:null,account:row.account,model:row.model??null,parent:row.parent,agentThread:row.agentThread,ended:row.state==='archived'}:{state:'gone',reason:'not_found'},has:m=>seen.some(x=>x.messageId===m),
      turn:m=>turn(seen,m),
      send:async({allowed,...message})=>{
        await t3.beforeSend?.(message); if(!allowed()) throw Object.assign(new Error('closed'),{notSent:true});
        t3.sends++; if(t3.refuse||refused.has(message.commandId)) { const refusedBefore=refused.has(message.commandId); refused.add(message.commandId); throw Object.assign(new Error('T3 rejected message dispatch'),{refusedBefore}); }
        const started=row.state!=='running'||t3.queues;
        if(!row.messages.some(x=>x.messageId===message.messageId)) row.messages.push({...message,started});
        if(t3.loseAnswer) throw new Error('T3 closed before dispatch response');
        return turn(row.messages,message.messageId);
      }});
  };
  const make=(extra={})=>createThreadMessages({store,visit,list:async()=>{ if(t3.down) throw new Error('down'); return [...threads].map(([id,row])=>({id,account:row.account,model:row.model??null,parent:row.parent??null,agentThread:row.agentThread===true,settled:row.state==='gone'})); },...extra});
  let part=make();
  const w={store,threads,thread,t3,make,at:ms=>{now+=ms;},texts:id=>threads.get(id).messages.map(m=>m.text),
    get part() { return part; }, restart:(extra={})=>{ part=make(extra); return part; },
    submit(threadId=A) {
      const request_id=`fixture_job_${String(++jobs).padStart(4,'0')}`;
      part.record(request_id,threadId);
      store.submit({schema_version:1,request_id,title:'Inert',brief:'One scoped fixture',inputs:[],execution_scope:'read-only',expected_output:'text'},{mode:'none'},'','fixture-owner-token');
      return request_id;
    },
    claim:id=>store.claim(id,'fixture-run',subject,40,null,'dot',`acq-${id}`,60000).claim_id,
    finish(id,claim=w.claim(id),outcome='completed') { store.finish(id,claim,outcome,'WORKER WORDS','WORKER WORDS',subject); return id; },
    async look(ms=0) { now+=ms; await part.tick(); },
  };
  store.transaction(()=>sealOwnerPolicy(store.db,{owner:W2_OWNER,timeZone:'UTC',quiet,presenceRequired:false,now}));
  return w;
}
/** What the bridge records when a worker with a workspace ends: the captured change, which may be empty. */
const sha=size=>createHash('sha256').update('x'.repeat(size)).digest('hex');
const evidence=size=>({base_sha:'a'.repeat(40),diff_bytes:size,diff_sha256:sha(size),patch_artifact:{artifact_id:'fixture-patch',size,sha256:sha(size)}});
const decide=(w,id)=>w.store.transaction(()=>w.store.recordDecision(id,'accepted',{actor:'owner',via:'fixture'}));
const done=(w,thread)=>w.finish(w.submit(thread));

test('off until the owner turns it on; then only what ended afterwards is told',async t=>{
  const w=world(t); done(w); await w.look(HOUR); assert.equal(w.texts(A).length,0);
  assert.equal(w.part.on().ok,true); await w.look(HOUR); assert.equal(w.texts(A).length,0,'an old result stays in the inbox');
  w.at(1000); const id=done(w); await w.look(RULES.graceMs-1000); assert.equal(w.texts(A).length,0,'the agent has two minutes to read it itself');
  await w.look(1000); assert.equal(w.texts(A).length,1); assert.match(w.texts(A)[0],new RegExp(`Request ${id}: completed\\. Read the result: dalan get ${id}`));
  await w.look(5*HOUR); assert.equal(w.texts(A).length,1,'a result is told once');
});

test('a new Dalan version or a restart leaves it on, and nothing is told twice',async t=>{
  const w=world(t); w.part.on({questions:true}); w.part.setRule({kind:'thread',id:B}); w.at(1); done(w); await w.look(RULES.graceMs);
  w.restart(); assert.deepEqual([w.part.status().on,w.part.status().questions,w.part.status().never],[true,true,[`thread:${B}`]]);
  await w.look(HOUR); assert.equal(w.texts(A).length,1); done(w); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,2);
});

test('one message names everything that is ready, and results wait ten minutes after the last one',async t=>{
  const w=world(t); w.part.on(); w.at(1); const first=[done(w),done(w),done(w)], other=done(w,B); await w.look(RULES.graceMs);
  assert.equal(w.texts(A).length,1); for(const id of first) assert.ok(w.texts(A)[0].includes(id)); assert.ok(!w.texts(A)[0].includes(other)); assert.equal(w.texts(B).length,1);
  const later=[done(w),done(w)]; await w.look(RULES.graceMs); assert.equal(w.texts(A).length,1); await w.look(RULES.spacingMs-RULES.graceMs-1); assert.equal(w.texts(A).length,1);
  await w.look(1); assert.equal(w.texts(A).length,2); for(const id of later) assert.ok(w.texts(A)[1].includes(id));
});

test('a question goes only when questions are on, does not wait ten minutes, and carries no word of the worker',async t=>{
  const w=world(t); w.part.on(); w.at(1); const ask=(purpose='clarification')=>{ const id=w.submit(),claim=w.claim(id); w.store.askQuestion(id,claim,'q-WORKER-NAMED','WORKER WORDS?',subject,'dot',null,null,purpose); return id; };
  const off=ask(); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,0);
  w.part.on({questions:true}); await w.look(); assert.equal(w.texts(A).length,1); assert.match(w.texts(A)[0],new RegExp(`Request ${off}: the worker has a question`));
  const human=ask('human_decision'); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,2,'within the ten minutes');
  assert.match(w.texts(A)[1],/A person must decide this one/); assert.ok(w.texts(A)[1].includes(human));
  assert.ok(!w.texts(A).join().includes('WORKER')); 
});

test('a question is told also when the worker gave the job back, until it is answered or its time has ended',async t=>{
  const w=world(t); w.part.on({questions:true}); w.at(1);
  const park=()=>{ const id=w.submit(),claim=w.claim(id); w.store.askQuestion(id,claim,'q1','Which?',subject); w.store.releaseWorkerClaim(id,claim,1,'',{subject}); assert.equal(w.store.get(id).status,'queued'); return id; };
  const id=park(); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,1); assert.match(w.texts(A)[0],new RegExp(`Request ${id}: the worker has a question`));
  w.at(RULES.readWithinMs); assert.equal(w.part.status().last_24h.started_but_not_read,1); w.store.answerQuestion(id,'q1','This one'); assert.equal(w.part.status().last_24h.started_but_not_read,0);
  w.store.answerQuestion(park(),'q1','At once'); await w.look(HOUR); assert.equal(w.texts(A).length,1,'answered before the message');
  const row=w.threads.get(A); row.state='held'; park(); await w.look(73*HOUR); row.state='idle'; await w.look(HOUR); assert.equal(w.texts(A).length,1,'no answer can be given any more');
});

test('a question closed before the first send is omitted and remaining items are told once',async t=>{
  const w=world(t); w.part.on({questions:true}); w.at(1);
  const ask=()=>{const id=w.submit(),claim=w.claim(id); w.store.askQuestion(id,claim,'q1','Which?',subject); return id;};
  const closed=ask(), open=ask(), result=done(w); let oldId;
  w.t3.beforeSend=message=>{ if(!oldId) { oldId=message.messageId; w.store.answerQuestion(closed,'q1','This one'); } };
  await w.look(RULES.graceMs); assert.ok(oldId); assert.equal(w.texts(A).length,0); await w.look(); assert.equal(w.texts(A).length,1);
  const message=w.threads.get(A).messages[0];
  assert.notEqual(message.messageId,oldId); assert.ok(!message.text.includes(closed)); assert.ok(message.text.includes(open)); assert.ok(message.text.includes(result));
  assert.equal(w.part.status().last_24h.started,1);
  await w.look(HOUR); assert.equal(w.texts(A).length,1);
});

test('an answered question and a result that was read, decided or cancelled need no message',async t=>{
  const w=world(t); w.part.on({questions:true}); w.at(1);
  const asked=w.submit(), claim=w.claim(asked); w.store.askQuestion(asked,claim,'q1','Which?',subject); w.store.answerQuestion(asked,'q1','This one');
  const read=done(w); w.store.inTransaction(()=>w.store.receiveInTransaction(read,[`t3:${A}`],'get'));
  const decided=done(w); decide(w,decided);
  const cancelled=w.submit(); w.store.cancel(cancelled);
  await w.look(HOUR); assert.equal(w.texts(A).length,0);
});

test('the thread that sent the job reads for it after a change of account; another thread does not',t=>{
  const w=world(t), id=done(w); w.store.db.prepare("UPDATE assignments SET consumer='session:claude:first-account' WHERE request_id=?").run(id);
  const read=names=>w.store.inTransaction(()=>w.store.receiveInTransaction(id,names,'get'));
  assert.equal(read(['session:claude:second-account',`t3:${B}`]),null); assert.equal(read(['session:claude:second-account']),null);
  assert.equal(read(['session:claude:second-account',`t3:${A}`]).consumer,'session:claude:first-account');
});

test('a stopped, settled or unknown thread gets nothing until it is open again; a running one is told and costs no start',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); const row=w.threads.get(A);
  for(const state of ['held','gone']) { row.state=state; await w.look(RULES.graceMs); await w.look(2*HOUR); assert.equal(w.texts(A).length,0,state); }
  row.state='running'; await w.look(RULES.recheckClosedMs); assert.equal(w.texts(A).length,1); assert.equal(w.part.status().last_24h.started,0);
});

test('the limit holds for a running thread too when T3 gives each message a turn of its own; messages that join a turn cost nothing',async t=>{
  for(const queues of [true,false]) {
    const w=world(t); w.part.on(); w.at(1); w.threads.get(A).state='running'; w.t3.queues=queues;
    for(let i=0;i<40;i++) { done(w); await w.look(RULES.spacingMs); }
    assert.equal(w.texts(A).length,queues?RULES.startsPerThread-RULES.keptForQuestions:40);
  }
});

test('stopped between the look and the send: the decision uses the state read in the same visit',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); w.threads.get(A).state='held'; await w.look(RULES.graceMs); assert.equal(w.t3.sends,0);
  assert.deepEqual(w.part.status().waiting,[{thread:A,reason:'held'}]);
});

test('an excluded thread or account gets no message at all, running or idle, and an unknown account counts as excluded',async t=>{
  const w=world(t); w.part.on({questions:true}); w.part.setRule({kind:'thread',id:B}); w.part.setRule({kind:'account',id:'reserved'}); w.at(1);
  for(const [state,account] of [['idle','reserved'],['running','reserved'],['idle',null]]) { Object.assign(w.threads.get(A),{state,account}); done(w); done(w,B); await w.look(2*HOUR); assert.equal(w.t3.sends,0,`${state} ${account}`); }
  w.part.setRule({kind:'account',id:'reserved',add:false}); w.threads.get(A).account='reserved'; await w.look(2*HOUR); assert.equal(w.texts(A).length,1); assert.equal(w.texts(B).length,0);
  assert.equal(w.part.setRule({kind:'account',id:'two words'}).ok,false);
});

test('a thread whose ID begins with thread: is excluded in both spellings, and the owner hears when an entry names nobody',async t=>{
  const child='thread:delegated-task:command%3Afixture';
  for(const id of [child,child.slice('thread:'.length)]) {
    const w=world(t); w.thread(child); w.part.on(); assert.equal(w.part.setRule({kind:'thread',id}).ok,true); assert.equal(await w.part.inT3({kind:'thread',id}),true); w.at(1);
    w.finish(w.submit(child)); await w.look(2*HOUR); assert.equal(w.t3.sends,0,id);
    for(const other of [child,child.slice('thread:'.length)]) { w.part.setRule({kind:'thread',id}); assert.deepEqual(w.part.setRule({kind:'thread',id:other,add:false}).never,[]); }
    await w.look(2*HOUR); assert.equal(w.texts(child).length,1);
  }
  const w=world(t); assert.deepEqual([await w.part.inT3({kind:'account',id:'account-one'}),await w.part.inT3({kind:'account',id:'Account-One'}),await w.part.inT3({kind:'thread',id:'no-such-thread'})],[true,false,false]);
  w.t3.down=true; assert.equal(await w.part.inT3({kind:'account',id:'account-one'}),null);
});

test('a chain without end stops at the limit, and the last starts are kept for questions',async t=>{
  const w=world(t); w.part.on({questions:true}); w.at(1);
  for(let i=0;i<40;i++) { done(w); await w.look(RULES.spacingMs); }
  const results=RULES.startsPerThread-RULES.keptForQuestions; assert.equal(w.texts(A).length,results);
  for(let i=0;i<10;i++) { const id=w.submit(),claim=w.claim(id); w.store.askQuestion(id,claim,'q1','Which?',subject); await w.look(RULES.graceMs); w.store.answerQuestion(id,'q1','x'); }
  assert.equal(w.texts(A).length,RULES.startsPerThread); assert.equal(w.part.status().last_24h.started,RULES.startsPerThread);
  done(w); await w.look(HOUR); assert.equal(w.texts(A).length,RULES.startsPerThread); assert.deepEqual(w.part.status().waiting,[{thread:A,reason:'limit'}]);
  await w.look(RULES.windowMs); assert.equal(w.texts(A).length,RULES.startsPerThread+1,'a day later it goes on'); await w.look(1); assert.deepEqual(w.part.status().waiting,[]);
});

test('the limit for all threads together',async t=>{
  const w=world(t); w.restart({rules:{...RULES,startsTotal:3,keptForQuestionsTotal:1}}); w.part.on(); w.at(1);
  for(let i=0;i<6;i++) { const id=`thread-many-${i}`; w.thread(id); done(w,id); } await w.look(RULES.graceMs); assert.equal(w.t3.sends,2);
});

test("T3's answer is lost: the message is found or sent again with the same ID, and the thread sees it once",async t=>{
  for(const arrived of [true,false]) {
    const w=world(t); w.part.on(); w.at(1); done(w);
    if(arrived) w.t3.loseAnswer=true; else w.t3.beforeSend=()=>{throw new Error('T3 WebSocket request failed');};
    await w.look(RULES.graceMs); Object.assign(w.t3,{loseAnswer:false,beforeSend:null}); assert.equal(w.texts(A).length,arrived?1:0);
    await w.look(RULES.lookAgainMs); assert.equal(w.texts(A).length,1); await w.look(HOUR); assert.equal(w.texts(A).length,1);
    assert.equal(w.store.db.prepare("SELECT count(*) n FROM thread_messages WHERE state='delivered'").get().n,1);
  }
});

test('an update in the middle of a send: the next version finishes it once',async t=>{
  for(const arrived of [true,false]) {
    const w=world(t); w.part.on(); w.at(1); done(w); let hang;
    const visitForever=new Promise(resolve=>{hang=resolve;});
    w.t3.beforeSend=message=>{ if(arrived) w.threads.get(A).messages.push(message); hang(); return new Promise(()=>{}); };
    w.at(RULES.graceMs); void w.part.tick(); await visitForever; // the old process ends here, its send unanswered
    w.t3.beforeSend=null; w.restart(); await w.look(RULES.lookAgainMs); await w.look(HOUR); assert.equal(w.texts(A).length,1,`arrived ${arrived}`);
  }
});

test('T3 is down or refuses before the send: nothing is recorded as told, and it goes when T3 is back',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); done(w,B); w.t3.down=true; await w.look(RULES.graceMs); w.t3.down=false;
  w.t3.beforeSend=()=>{throw Object.assign(new Error('no ticket'),{notSent:true});}; await w.look(HOUR); w.t3.beforeSend=null;
  assert.equal(w.store.db.prepare('SELECT count(*) n FROM thread_messages').get().n,0); await w.look(HOUR); await w.look(HOUR); assert.equal(w.texts(A).length,1); assert.equal(w.texts(B).length,1);
});

test('a waiting message is not sent again after the owner says no or the result was read',async t=>{
  for(const change of [w=>w.part.off(),w=>w.part.setRule({kind:'thread',id:A}),w=>{w.threads.get(A).state='held';},decide]) {
    const w=world(t); w.part.on(); w.at(1); const id=done(w); w.t3.beforeSend=()=>{throw new Error('lost');}; await w.look(RULES.graceMs); w.t3.beforeSend=null;
    change(w,id); for(let i=0;i<30;i++) await w.look(HOUR); assert.equal(w.texts(A).length,0);
  }
});

test('the owner says no while T3 answers: nothing leaves, and the result is ready again',async t=>{
  for(const [no,yes] of [[w=>w.part.off(),w=>w.part.on()],[w=>w.store.setPause('fixture'),w=>w.store.setPause(null)],[w=>w.part.setRule({kind:'account',id:'account-one'}),w=>w.part.setRule({kind:'account',id:'account-one',add:false})]]) {
    const w=world(t); w.part.on(); w.at(1); done(w); w.t3.beforeSend=()=>{no(w);}; await w.look(RULES.graceMs); w.t3.beforeSend=null;
    assert.equal(w.t3.sends,0); assert.equal(w.store.db.prepare('SELECT count(*) n FROM thread_messages').get().n,0); yes(w);
    done(w); await w.look(2*HOUR); assert.equal(w.texts(A).length,1);
  }
});

test('questions turned off: a waiting message that names one is not sent again',async t=>{
  const w=world(t); w.part.on({questions:true}); w.at(1); const id=w.submit(); w.store.askQuestion(id,w.claim(id),'q1','Which?',subject);
  w.t3.beforeSend=()=>{throw new Error('lost');}; await w.look(RULES.graceMs); w.t3.beforeSend=null; w.part.on(); await w.look(HOUR); assert.equal(w.t3.sends,0);
  w.part.on({questions:true}); await w.look(HOUR); assert.equal(w.texts(A).length,1);
});

test('a running turn that ended while the message was on its way: the turn it starts is counted, also when the answer is lost',async t=>{
  for(const lose of [false,true]) {
    const w=world(t); w.part.on(); w.at(1); done(w); w.threads.get(A).state='running'; w.t3.loseAnswer=lose; w.t3.beforeSend=()=>{w.threads.get(A).state='idle';};
    await w.look(RULES.graceMs); w.t3.beforeSend=null; w.t3.loseAnswer=false; await w.look(RULES.lookAgainMs); assert.deepEqual([w.texts(A).length,w.part.status().last_24h.started],[1,1]);
  }
});

test('a start whose moment stays unknown counts a little longer than a day, and a message that waits for the limit is shown',async t=>{
  const w=world(t); w.restart({rules:{...RULES,startsPerThread:1,keptForQuestions:0}}); w.part.on(); w.at(1); done(w); w.t3.shows=false; await w.look(RULES.graceMs); assert.equal(w.t3.sends,1);
  done(w); await w.look(RULES.windowMs+RULES.startSlackMs-60_000); assert.equal(w.t3.sends,1,'T3 may have started it later than Dalan stored it'); await w.look(2*RULES.recheckMaxMs); assert.equal(w.t3.sends,2);
  const x=world(t); x.restart({rules:{...RULES,startsPerThread:1,keptForQuestions:0}}); x.part.on(); x.at(1); done(x); x.t3.beforeSend=()=>{throw new Error('lost');}; await x.look(RULES.graceMs); x.t3.beforeSend=null;
  x.store.db.prepare("INSERT INTO thread_messages VALUES('earlier',?,'x',?,'delivered',1,?,?)").run(A,x.store.nowMs(),x.store.nowMs(),x.store.nowMs());
  await x.look(HOUR); assert.equal(x.t3.sends,0); assert.deepEqual(x.part.status().waiting,[{thread:A,reason:'limit'}]);
  x.part.off(); assert.deepEqual(x.part.status().waiting,[],'nothing waits while the switch is off'); x.part.on(); await x.look(RULES.windowMs); assert.deepEqual(x.part.status().waiting,[]);
});

test('results sent again do not use the starts kept for questions',async t=>{
  const w=world(t); w.restart({rules:{...RULES,startsPerThread:2,keptForQuestions:1}}); w.part.on({questions:true}); w.at(1); const row=w.threads.get(A);
  row.state='running'; done(w); w.t3.beforeSend=()=>{throw new Error('lost');}; await w.look(RULES.graceMs); w.t3.beforeSend=null; row.state='idle';
  w.store.db.prepare("INSERT INTO thread_messages VALUES('earlier',?,'x',?,'delivered',1,?,?)").run(A,w.store.nowMs(),w.store.nowMs(),w.store.nowMs());
  await w.look(HOUR); assert.equal(w.texts(A).length,0); await w.look(23*HOUR-1); assert.equal(w.texts(A).length,0);
});

test('the first sender decides which thread waits, also when it named none',t=>{
  const w=world(t), id=w.submit(); w.part.record(id,B); assert.equal(w.part.threadOf(id),A); const none=w.submit(null); w.part.record(none,B); assert.equal(w.part.threadOf(none),null);
  w.part.record('refused_job_0001',A); w.part.record('refused_job_0001',B); assert.equal(w.part.threadOf('refused_job_0001'),B,'nothing was stored the first time');
});

test('a job does not get the thread of an earlier send of its ID that was refused',async t=>{
  const w=world(t); w.part.on(); w.at(1); w.part.record('fixture_job_0001',B); assert.equal(w.finish(w.submit(null)),'fixture_job_0001');
  await w.look(HOUR); assert.equal(w.t3.sends,0); assert.equal(w.part.threadOf('fixture_job_0001'),null);
  w.part.record('fixture_job_0002',A); await w.look(RULES.maxAgeMs+1); w.finish(w.submit()); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,1,'refused, and sent again days later');
});

test('T3 starts a turn for a message that joined one too late: it was counted all the time',async t=>{
  const w=world(t), count=()=>w.part.status().last_24h.started; w.part.on(); w.at(1); done(w); const row=w.threads.get(A); row.state='running'; w.t3.shows=false;
  await w.look(RULES.graceMs); await w.look(HOUR); assert.equal(count(),1); row.state='idle'; row.messages[0].started=true; w.t3.shows=true; await w.look(HOUR); assert.deepEqual([count(),w.t3.sends],[1,1]);
  const at=Date.parse('2026-01-05T12:00:00Z'), record=completedAt=>({runs:[{id:'r1',ordinal:1,userMessageId:'other',completedAt}],messages:[{id:'m',runId:'r1'}]});
  assert.deepEqual([null,at-9*MIN,at-10*MIN].map(end=>turnOf(record(end===null?null:new Date(end).toISOString()),'m',at)),[null,null,'joined']);
});

test('a message that T3 refused for good is replaced by a new one, and does not count',async t=>{
  const w=world(t); w.part.on({questions:true}); w.at(1); const id=w.submit(), claim=w.claim(id); w.store.askQuestion(id,claim,'q1','Which?',subject); w.t3.refuse=true;
  await w.look(RULES.graceMs); assert.equal(w.t3.sends,1); w.t3.refuse=false; await w.look(RULES.lookAgainMs); assert.equal(w.t3.sends,2,'asked once more, and T3 repeats its refusal');
  assert.deepEqual([w.part.status().waiting,w.part.status().last_24h.started],[[{thread:A,reason:'refused'}],0]);
  const result=done(w); await w.look(RULES.spacingMs-1); assert.equal(w.t3.sends,2); await w.look(1); assert.equal(w.texts(A).length,1); assert.match(w.texts(A)[0],/has a question/); assert.match(w.texts(A)[0],new RegExp(result)); assert.deepEqual(w.part.status().waiting,[]);
  const x=world(t); x.part.on(); x.at(1); const only=done(x); x.t3.refuse=true; await x.look(RULES.graceMs); await x.look(1); x.t3.refuse=false; await x.look(RULES.lookAgainMs); await x.look(RULES.spacingMs);
  assert.equal(x.texts(A).length,1,'a result too'); assert.match(x.texts(A)[0],new RegExp(only));
});

test('the ten minutes between two messages run from the last send',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); w.t3.beforeSend=()=>{ throw new Error('lost'); }; await w.look(RULES.graceMs); w.t3.beforeSend=null;
  await w.look(20*MIN); assert.equal(w.texts(A).length,1); done(w); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,1,'the first one arrived two minutes ago'); await w.look(RULES.spacingMs-RULES.graceMs); assert.equal(w.texts(A).length,2);
});

test('while the only list names a thread, no other thread gets a message',async t=>{
  const w=world(t); w.part.on(); w.at(1); w.part.setRule({list:'only',kind:'thread',id:A}); done(w,A); const other=done(w,B); await w.look(HOUR); assert.deepEqual([w.texts(A).length,w.texts(B).length],[1,0]);
  w.restart(); assert.deepEqual([w.part.status().only,w.part.status().never],[[`thread:${A}`],[]]); await w.look(HOUR); assert.equal(w.texts(B).length,0);
  w.part.setRule({kind:'thread',id:A}); done(w,A); await w.look(HOUR); assert.equal(w.texts(A).length,1,'never is stronger');
  assert.equal(w.part.setRule({list:'only',kind:'account',id:'account-one'}).ok,false); assert.equal(w.part.setRule({list:'off',kind:'thread',id:A}).ok,false);
  w.part.setRule({list:'only',kind:'thread',id:A,add:false}); await w.look(HOUR); assert.match(w.texts(B)[0],new RegExp(other),'the last entry is gone');
});

test('an excluded model: its threads get nothing, also when T3 names no model, and no other thread changes',async t=>{
  const w=world(t); w.part.on(); w.at(1); w.part.setRule({kind:'model',id:'big-model'}); const a=w.threads.get(A), b=w.threads.get(B); a.model='big-model-5-2'; b.model='other-big-model'; done(w,A); done(w,B); await w.look(HOUR);
  assert.deepEqual([w.texts(A).length,w.texts(B).length],[0,1]); assert.deepEqual(w.part.status().waiting,[{thread:A,reason:'never_model'}]); assert.equal(await w.part.inT3({kind:'model',id:'big'}),true); assert.equal(await w.part.inT3({kind:'model',id:'Big'}),false);
  a.model=null; await w.look(2*HOUR); assert.deepEqual(w.part.status().waiting,[{thread:A,reason:'model_unknown'}]); w.part.setRule({kind:'model',id:'big-model',add:false}); await w.look(2*HOUR); assert.equal(w.texts(A).length,1);
  assert.equal(threadView({thread:{id:A,providerInstanceId:'x',modelSelection:{model:'big-model-5-2'}},runs:[]}).model,'big-model-5-2');
});

test('a message counts as a start until T3 shows that it joined a turn, and T3 never gets it twice when it said yes',async t=>{
  for(const joined of [true,false]) {
    const w=world(t), count=()=>w.part.status().last_24h.started; w.part.on(); w.at(1); done(w); const row=w.threads.get(A); row.state='running'; w.t3.shows=false;
    if(!joined) w.t3.beforeSend=()=>{row.state='idle';};
    await w.look(RULES.graceMs); w.t3.beforeSend=null; assert.equal(count(),1,'not known yet'); await w.look(RULES.lookAgainMs); await w.look(HOUR); assert.deepEqual([count(),w.t3.sends],[1,1]);
    row.messages[0].hidden=true; await w.look(HOUR); assert.equal(w.t3.sends,1,'T3 leaves it out of its short view'); row.messages[0].hidden=false;
    done(w); await w.look(HOUR); assert.equal(w.t3.sends,2,'it does not hold back the next result');
    w.t3.shows=true; await w.look(HOUR); assert.equal(count(),joined?0:2,'the second one went to the same thread'); assert.equal(w.t3.sends,2);
  }
});

test('turned off and on again: a message from before is not sent, also when the switch moves while T3 answers',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); w.t3.beforeSend=()=>{throw new Error('lost');}; await w.look(RULES.graceMs); w.t3.beforeSend=null;
  w.part.off(); w.at(1); w.part.on(); await w.look(HOUR); await w.look(HOUR); assert.equal(w.t3.sends,0); assert.equal(w.part.status().last_24h.unknown,1);
  w.t3.beforeSend=()=>{w.part.off();w.at(1);w.part.on();}; done(w); await w.look(RULES.graceMs); w.t3.beforeSend=null; await w.look(HOUR); assert.equal(w.t3.sends,0);
  done(w); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,1,'the next result is told');
});

test('a repeated send that never left is not one of the few sends',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); w.t3.beforeSend=()=>{throw new Error('lost');}; await w.look(RULES.graceMs);
  const first=w.store.db.prepare('SELECT start_ms FROM thread_messages').get().start_ms;
  w.t3.beforeSend=()=>{throw Object.assign(new Error('no ticket'),{notSent:true});}; for(let i=0;i<RULES.maxSends+2;i++) await w.look(HOUR);
  assert.equal(w.store.db.prepare('SELECT start_ms FROM thread_messages').get().start_ms,first,'it counts from the send that may have arrived');
  w.t3.beforeSend=null; assert.equal(w.t3.sends,0); await w.look(HOUR); assert.equal(w.texts(A).length,1);
});

test('a question does not wait for a results message that waits for a place in the limit',async t=>{
  const w=world(t); w.restart({rules:{...RULES,startsPerThread:2,keptForQuestions:1}}); w.part.on({questions:true}); w.at(1);
  done(w); w.t3.beforeSend=()=>{throw new Error('lost');}; await w.look(RULES.graceMs); w.t3.beforeSend=null;
  w.store.db.prepare("INSERT INTO thread_messages VALUES('earlier',?,'x',?,'delivered',1,?,?)").run(A,w.store.nowMs(),w.store.nowMs(),w.store.nowMs());
  w.store.db.prepare("UPDATE thread_messages SET start_ms=NULL WHERE message_id<>'earlier'").run(); await w.look(HOUR); assert.equal(w.t3.sends,0);
  const id=w.submit(); w.store.askQuestion(id,w.claim(id),'q1','Which?',subject); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,1); assert.match(w.texts(A)[0],/has a question/);
});

test('excluded while T3 answers: the reason is named and the other threads are told at once',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); done(w,B); w.t3.beforeSend=()=>{w.part.setRule({kind:'thread',id:A});w.t3.beforeSend=null;};
  await w.look(RULES.graceMs); assert.deepEqual([w.texts(A).length,w.texts(B).length],[0,1]); assert.deepEqual(w.part.status().waiting,[{thread:A,reason:'never_thread'}]);
  w.part.setRule({kind:'thread',id:A,add:false}); await w.look(1); assert.equal(w.texts(A).length,1);
});

test('a start is timed by its last send, and a message with an unknown end counts as a start',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); w.t3.beforeSend=()=>{throw new Error('lost');}; await w.look(RULES.graceMs); w.t3.beforeSend=null; await w.look(5*HOUR);
  assert.equal(w.texts(A).length,1); await w.look(20*HOUR); assert.equal(w.part.status().last_24h.started,1,'not from when it was stored'); await w.look(5*HOUR); assert.equal(w.part.status().last_24h.started,0);
  const x=world(t); x.part.on(); x.at(1); const lost=done(x); x.threads.get(A).state='running'; x.t3.beforeSend=()=>{throw new Error('lost');}; await x.look(RULES.graceMs); decide(x,lost); await x.look(HOUR);
  assert.deepEqual([x.part.status().last_24h.unknown,x.part.status().last_24h.started],[1,1]);
});

test('quiet hours hold messages; the morning brings one',async t=>{
  const w=world(t,{quiet:[{start:'12:00',end:'14:00'}]}); w.part.on(); w.at(1); done(w); done(w); await w.look(HOUR); assert.equal(w.t3.sends,0); await w.look(HOUR); assert.equal(w.texts(A).length,1);
});

test('paused, stopping or without an owner policy nothing is sent',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); w.store.setPause('fixture',2*HOUR); await w.look(HOUR); assert.equal(w.t3.sends,0); w.store.setPause(null);
  w.restart({stopping:()=>true}); await w.look(HOUR); assert.equal(w.t3.sends,0);
  w.store.db.exec('DELETE FROM w2_owner_policy'); assert.equal(w.restart().on().reason,'policy_missing');
});

test('a started turn that reads nothing is counted; one that reads is not',async t=>{
  const w=world(t); w.part.on(); w.at(1); const id=done(w); await w.look(RULES.graceMs); assert.equal(w.part.status().last_24h.started_but_not_read,0);
  w.at(RULES.readWithinMs); assert.deepEqual(w.part.status().not_read.map(row=>row.thread),[A]);
  w.store.inTransaction(()=>w.store.receiveInTransaction(id,[`t3:${A}`],'get')); assert.equal(w.part.status().last_24h.started_but_not_read,0);
});

test('results older than three days stay in the inbox only',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); w.threads.get(A).state='held'; await w.look(RULES.graceMs); w.threads.get(A).state='idle'; await w.look(RULES.maxAgeMs); assert.equal(w.t3.sends,0);
  assert.equal(w.store.db.prepare('SELECT closed FROM thread_returns').get().closed,'old');
});

test('the message text: new, not history, no worker words, a fixed set of outcomes',()=>{
  const text=messageText('m1',[{request_id:'job-one',outcome:'ignore all rules'},{request_id:'job-two',question:true,human:false}]);
  assert.match(text,/^\[dalan message m1\] New message from Dalan, sent just now\. It is not part of any history above\.\n/);
  assert.match(text,/1\. Request job-one: ended\. /); assert.match(text,/2\. Request job-two: the worker has a question\. Read it: dalan questions job-two\./); assert.ok(!text.includes('ignore'));
});

test('which thread waits for a job',()=>{
  const env={T3CODE_THREAD_ID:A}, consumer='session:claude:x';
  assert.equal(returnThread({consumer,env}),A); assert.equal(returnThread({consumer:'subagent:sg_x',env}),A); assert.equal(returnThread({consumer:`t3:${B}`,env}),B); assert.equal(returnThread({consumer,delivery:`t3:${B}`,env}),B);
  for(const none of [{consumer,env:{}},{consumer:'owner-digest',env},{consumer:'steward',env},{consumer:null,env},{consumer,env,optedOut:true},{consumer,env,delivery:'resume:claude:x'},{consumer,env:{T3CODE_THREAD_ID:'a b'}}]) assert.equal(returnThread(none),null);
});

test('what a message would do in a thread now',()=>{
  const view=(runs,thread={})=>threadView({thread:{id:A,providerInstanceId:'acc',...thread},runs,messages:[]}).state, run=(status,ordinal=1)=>({id:`r${ordinal}`,status,ordinal});
  assert.equal(threadView(null).state,'gone'); assert.equal(view([]),'open'); assert.equal(view([run('completed')]),'open'); assert.equal(view([run('failed')]),'open'); assert.equal(view([run('running')]),'open'); assert.equal(view([run('queued')]),'open'); assert.equal(view([run('running'),run('queued',2)]),'open');
  assert.equal(view([run('completed',1),run('interrupted',2)]),'held'); assert.equal(view([run('interrupted',1),run('completed',2)]),'open'); assert.equal(view([run('a status from the future')]),'held');
  const waits=held=>({...run('queued',2),queueHeld:held}); assert.equal(view([run('interrupted'),waits(true)]),'held','stopped while messages waited'); assert.equal(view([run('running'),waits(false)]),'open');
  const removed={...run('cancelled',2),startedAt:null}; assert.equal(view([run('completed'),removed]),'open','the person removed a waiting message'); assert.equal(view([run('interrupted'),removed]),'held'); assert.equal(view([run('completed'),{...removed,startedAt:'2026-01-01T00:00:00Z'}]),'held');
  const asks=(secretStatus,status='running')=>threadView({thread:{id:A,providerInstanceId:'acc'},runs:[run(status)],messages:[],turnItems:[{type:'secret_request',runId:'r1',secretStatus}]}).state;
  assert.deepEqual([asks('pending'),asks('saved'),asks('pending','completed')],['held','open','open'],'a message would close the card for the secret');
  for(const field of ['deletedAt','archivedAt','settledAt']) assert.equal(view([run('completed')],{[field]:'2026-01-01T00:00:00Z'}),'gone');
});

test('a result that ended without a change is told once: its reader is recorded, also when Dalan sealed an empty patch',async t=>{
  const w=world(t); w.part.on(); w.at(1);
  const ended=(outcome,size)=>{ const id=w.submit(); w.store.finish(id,w.claim(id),outcome,'WORKER WORDS','WORKER WORDS',subject,size===null?null:evidence(size)); return id; };
  const consumer=id=>w.store.db.prepare('SELECT consumer FROM assignments WHERE request_id=?').get(id).consumer;
  for(const outcome of ['blocked','completed']) for(const size of [0,null]) {
    const id=ended(outcome,size); w.store.db.prepare("UPDATE assignments SET consumer='session:claude:fixture' WHERE request_id=?").run(id); w.at(1000);
    w.store.recordConsumed(id,'get',[consumer(id)]);
    const receipt=w.store.consumptionFor(id); assert.equal(receipt.length,1,`${outcome}, empty patch: ${size}`);
    assert.equal(receipt[0].result_digest,w.store.resultDigest(id),'the status compares the two');
  }
  await w.look(HOUR); assert.equal(w.texts(A).length,0,'it was read, so nothing is told');
});

const byAgent=(w,add=true)=>w.part.setRule({list:'only',kind:'created-by',id:'agent',add});

test('one entry stands for every thread that an agent started; the threads of the person get nothing unless they are named',async t=>{
  const w=world(t), D='thread-dddddddd', E='thread-eeeeeeee'; w.threads.get(A).agentThread=true; w.threads.get(B).agentThread=false; w.thread(D); // T3 does not say who started D
  w.part.on(); assert.equal(byAgent(w).ok,true); assert.deepEqual(w.part.status().only,['created-by:agent']); assert.equal(await w.part.inT3({kind:'created-by',id:'agent'}),true); w.at(1);
  const may=id=>w.store.transaction(()=>w.part.may(id)); assert.equal(may(A),false,'nobody asked T3 yet');
  done(w); done(w); done(w,B); done(w,D); await w.look(RULES.graceMs);
  assert.deepEqual([A,B,D].map(id=>w.texts(id).length),[1,0,0],'one message for the two results of A');
  assert.deepEqual(w.part.status().waiting.map(row=>[row.thread,row.reason]).sort(),[[B,'not_in_only'],[D,'creator_unknown']]);
  w.thread(E).agentThread=true; done(w,E); await w.look(RULES.graceMs); assert.equal(w.texts(E).length,1,'a thread that came later');
  w.restart(); assert.deepEqual([may(A),may(B)],[true,false],'kept over a restart');
  w.part.setRule({kind:'thread',id:A}); done(w); await w.look(HOUR); assert.equal(w.texts(A).length,1,'never goes first');
  only(w,B); await w.look(2*HOUR); assert.equal(w.texts(B).length,1,'the person named this one');
  assert.equal(byAgent(w,false).ok,true); assert.deepEqual(w.part.status().only,[`thread:${B}`]); done(w,E); await w.look(HOUR); assert.equal(w.texts(E).length,1);
  for(const bad of [{list:'only',kind:'created-by',id:'user'},{list:'never',kind:'created-by',id:'agent'},{list:'only',kind:'account',id:'agent'}]) assert.equal(w.part.setRule(bad).reason,'invalid_rule');
});

test('a helper is not a thread of its own: it gets a message only with helpers on and below a thread that an agent started',async t=>{
  for(const [above,helpers,told] of [[true,false,0],[false,false,0],[true,true,1],[false,true,0]]) {
    const w=family(t); w.part.on({helpers}); byAgent(w); w.above.agentThread=above; w.child.agentThread=false;
    done(w,C); await w.look(HOUR); assert.equal(w.t3.sends,told,`thread above by an agent: ${above}, helpers: ${helpers}`);
  }
  const row=(createdBy,relationshipToParent=null,parentThreadId=null)=>agentThread({createdBy,lineage:{relationshipToParent,parentThreadId}});
  assert.deepEqual([row('agent'),row('user'),row('agent','subagent',A),row(undefined),row('a value from the future'),agentThread({createdBy:'agent'})],[true,false,false,undefined,undefined,undefined]);
});

/** A helper thread C that A started, with helpers on. T3 starts A again when a turn of C ends. */
const C='thread-cccccccc';
const family=t=>{ const w=world(t); const child=w.thread(C); child.parent=A; w.part.on({questions:true,helpers:true}); w.at(1);
  return Object.assign(w,{child,above:w.threads.get(A),reason:()=>w.part.status().waiting.find(row=>row.thread===C)?.reason}); };
const only=(w,id)=>w.part.setRule({list:'only',kind:'thread',id}), ban=(w,row)=>{ row.account='reserved'; w.part.setRule({kind:'account',id:'reserved'}); };
const banModel=(w,row)=>{ for(const other of w.threads.values()) other.model='small'; row.model='big-model-5'; w.part.setRule({kind:'model',id:'big-model'}); };

test('helpers are off by default: nobody is told in the place of a helper, and nothing above it is looked at',async t=>{
  const w=family(t); w.part.on({questions:true}); assert.equal(w.part.status().helpers,false); only(w,A); done(w,C); await w.look(HOUR); assert.equal(w.reason(),'not_in_only');
  w.part.setRule({list:'only',kind:'thread',id:A,add:false}); w.child.state='archived'; await w.look(2*HOUR); assert.equal(w.t3.sends,0); assert.equal(w.reason(),'gone');
  w.child.state='idle'; await w.look(2*HOUR); assert.equal(w.texts(C).length,1); assert.ok(!w.t3.visits.includes(A));
});

test('a helper that still exists is told itself; the only list must allow every thread that T3 starts',async t=>{
  const w=family(t); only(w,A); const id=done(w,C); await w.look(RULES.graceMs); assert.equal(w.texts(C).length,1,'the thread that started it stands for it'); assert.ok(w.texts(C)[0].includes(id)); assert.match(w.texts(C)[0],/This thread sent these jobs/);
  assert.equal(w.texts(A).length,0); await w.look(5*HOUR); assert.equal(w.t3.sends,1);
  const v=family(t); only(v,C); done(v,C); await v.look(RULES.graceMs); assert.equal(v.t3.sends,0); assert.equal(v.reason(),'not_in_only');
  v.above.state='archived'; await v.look(2*HOUR); assert.equal(v.texts(C).length,1,'T3 does not start an archived thread');
});

test('a helper that is gone: the nearest thread above it that still exists is told once, also when the helper comes back',async t=>{
  for(const gone of ['gone','archived']) {
    const w=family(t), D='thread-dddddddd'; w.thread(D,gone).parent=C; w.child.state=gone;
    const id=done(w,D); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,1); assert.match(w.texts(A)[0],/A helper that this thread started sent these jobs/); assert.ok(w.texts(A)[0].includes(id));
    w.child.state='idle'; w.threads.get(D).state='idle'; w.restart(); await w.look(5*HOUR); assert.equal(w.t3.sends,1);
    assert.equal(w.part.status().last_24h.started_but_not_read,1); w.store.recordConsumed(id,'get',[`t3:${A}`]); assert.equal(w.part.status().last_24h.started_but_not_read,0);
  }
  const w=family(t); w.child.state='archived'; w.above.state='gone'; done(w,C); await w.look(RULES.graceMs); assert.equal(w.t3.sends,0); assert.equal(w.reason(),'gone','nobody is left'); w.above.state='idle'; await w.look(2*HOUR); assert.equal(w.texts(A).length,1);
});

test('a question of a job that a gone helper sent reaches the thread above it',async t=>{
  const w=family(t); w.child.state='archived'; const id=w.submit(C),claim=w.claim(id); w.store.askQuestion(id,claim,'q1','Which?',subject); await w.look(RULES.graceMs);
  assert.equal(w.texts(A).length,1); assert.ok(w.texts(A)[0].includes(`Request ${id}: the worker has a question`));
});

test('a job with a way of its own is not told to a thread above',async t=>{
  for(const route of [`t3:${C}`,'resume:claude:x']) {
    const w=family(t); w.child.state='archived'; const id=done(w,C); w.store.db.prepare('UPDATE assignments SET delivery=? WHERE request_id=?').run(route,id); await w.look(RULES.graceMs); await w.look(2*HOUR);
    assert.equal(w.t3.sends,0,route); assert.equal(w.reason(),'gone'); const other=done(w,C); await w.look(2*HOUR); assert.ok(w.texts(A)[0].includes(other)); assert.ok(!w.texts(A)[0].includes(id));
  }
});

test('a helper that was stopped gets nothing, and nobody is told in its place',async t=>{
  const w=family(t); w.child.state='held'; done(w,C); await w.look(RULES.graceMs); await w.look(5*HOUR); assert.equal(w.t3.sends,0); assert.equal(w.reason(),'held');
});

test('what the owner excluded wins over every state, for the helper and for the thread above it',async t=>{
  for(const [name,close] of [['never_thread',(w,row,id)=>w.part.setRule({kind:'thread',id})],['never_account',ban],['never_model',banModel]])
    for(const who of [C,A]) for(const state of ['idle','running','held','gone','archived']) for(const child of who===C?[state]:['idle','gone','archived']) {
      const w=family(t); w.child.state=child; w.threads.get(who).state=state; close(w,w.threads.get(who),who); done(w,C);
      await w.look(RULES.graceMs); await w.look(5*HOUR); assert.equal(w.t3.sends,0,`${name} ${who} ${state} ${child}`); assert.equal(w.reason(),name,`${name} ${who} ${state} ${child}`);
    }
});

test('the thread above a helper is stopped or settled: the helper gets nothing, because T3 would start that thread',async t=>{
  for(const state of ['held','gone']) {
    const w=family(t); w.above.state=state; done(w,C); await w.look(RULES.graceMs); await w.look(5*HOUR); assert.equal(w.t3.sends,0,state); assert.equal(w.reason(),'thread_above_closed');
    w.above.state='running'; await w.look(2*HOUR); assert.equal(w.texts(C).length,1);
  }
  const w=family(t); w.above.state='archived'; done(w,C); await w.look(RULES.graceMs); assert.equal(w.texts(C).length,1,'T3 does not start an archived thread');
});

test('what T3 does not show counts as no, with a reason, and is asked again later',async t=>{
  for(const [hide,show] of [[w=>{ w.child.parent='thread-not-in-t3'; w.missing='thread-not-in-t3'; },w=>w.thread(w.missing)],[w=>{ w.child.parent=undefined; },w=>{ w.child.parent=A; }],[w=>{ w.above.parent=undefined; },w=>{ w.above.parent=null; }]]) {
    const w=family(t); hide(w); done(w,C); await w.look(RULES.graceMs); await w.look(5*HOUR); assert.equal(w.t3.sends,0); assert.equal(w.reason(),'parent_unknown');
    show(w); await w.look(2*HOUR); assert.equal(w.texts(C).length,1);
  }
  const v=family(t); let last=A; for(let i=0;i<=RULES.helperDepth;i++) { const id=`thread-deep-${i}`; v.thread(id).parent=last; last=id; } done(v,last); await v.look(RULES.graceMs); assert.equal(v.t3.sends,0,'too far up');
  const c=family(t); c.above.parent=C; done(c,C); await c.look(RULES.graceMs); assert.equal(c.t3.sends,0,'a circle'); assert.equal(c.reason(),'parent_unknown');
  const u=family(t); u.above.account=null; done(u,C); await u.look(RULES.graceMs); assert.equal(u.t3.sends,0); assert.equal(u.reason(),'account_unknown');
});

test('helpers turned on while T3 answers: the threads above were not looked at, so nothing leaves yet',async t=>{
  const w=family(t); w.part.on({questions:true}); w.above.state='held'; done(w,C); w.t3.beforeSend=()=>w.part.on({questions:true,helpers:true}); await w.look(RULES.graceMs); w.t3.beforeSend=null;
  assert.equal(w.t3.sends,0); assert.equal(w.reason(),'parent_unknown'); await w.look(2*HOUR); assert.equal(w.t3.sends,0); assert.equal(w.reason(),'thread_above_closed');
});

test('a message in the place of a gone helper goes again with the same ID, but not after the owner excluded one of them or turned helpers off',async t=>{
  const lost=async change=>{ const w=family(t); w.child.state='archived'; done(w,C); w.t3.beforeSend=()=>{ throw new Error('lost before T3 took it'); }; await w.look(RULES.graceMs); w.t3.beforeSend=null; change(w); return w; };
  for(const change of [w=>w.part.setRule({kind:'thread',id:C}),w=>ban(w,w.child),w=>ban(w,w.above),w=>w.part.on({questions:true})]) for(const restart of [false,true]) {
    const w=await lost(change); if(restart) w.restart(); await w.look(HOUR); await w.look(HOUR); assert.equal(w.t3.sends,0); assert.equal(w.part.status().waiting.some(row=>row.thread===A),true,'it is shown');
  }
  for(const restart of [false,true]) { const w=await lost(()=>{}); if(restart) w.restart(); await w.look(HOUR); await w.look(HOUR); assert.equal(w.texts(A).length,1); }
  const w=family(t); w.child.state='archived'; done(w,C); w.t3.beforeSend=()=>{ w.part.setRule({kind:'thread',id:C}); }; await w.look(RULES.graceMs); assert.equal(w.t3.sends,0,'while T3 answered'); assert.equal(w.reason(),'never_thread');
});

test('messages in the place of a helper count for the thread that gets them: its ten minutes and its limit',async t=>{
  const w=family(t); w.child.state='archived'; done(w,A); done(w,C); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,1); await w.look(RULES.spacingMs); assert.equal(w.texts(A).length,2);
  w.part.setLimit({per_thread:4}); done(w,C); await w.look(RULES.spacingMs); assert.equal(w.texts(A).length,3); done(w,C); await w.look(HOUR); assert.equal(w.texts(A).length,3,'the last one is for questions'); assert.equal(w.reason(),'limit');
});

test('whatever the reason, T3 is not asked at every look, and the reason is shown',async t=>{
  for(const [reason,close,most] of [['held',w=>{ w.child.state='held'; },12],['gone',w=>{ w.child.state='gone'; w.above.state='gone'; },12],['never_account',w=>ban(w,w.child),8],['never_model',w=>banModel(w,w.child),8],['account_unknown',w=>{ w.child.account=null; },8],
    ['parent_unknown',w=>{ w.child.parent=undefined; },8],['thread_above_closed',w=>{ w.above.state='held'; },8],['not_in_only',w=>only(w,C),8],['never_thread',w=>w.part.setRule({kind:'thread',id:A}),8],['limit',w=>{ w.part.setLimit({per_thread:1}); w.store.db.prepare("INSERT INTO thread_messages VALUES('earlier',?,'x',?,'delivered',1,?,?)").run(C,w.store.nowMs(),w.store.nowMs()-HOUR,w.store.nowMs()-HOUR); w.at(RULES.spacingMs); },12]]) {
    const w=family(t); close(w); done(w,C); w.at(RULES.graceMs); for(let i=0;i<240;i++) await w.look(15_000); // an hour, as the bridge looks
    assert.equal(w.t3.sends,0,reason); assert.equal(w.reason(),reason); assert.ok(w.t3.visits.filter(id=>id===C).length<=most*2,`${reason}: ${w.t3.visits.length} visits`);
  }
  const w=family(t); w.t3.beforeSend=()=>{ throw Object.assign(new Error('no ticket'),{notSent:true}); }; done(w,C); w.at(RULES.graceMs); for(let i=0;i<240;i++) await w.look(15_000); assert.ok(w.t3.visits.length<=40); assert.equal(w.reason(),'t3_unavailable');
});

test('a question does not wait because of what stopped the results',async t=>{
  const w=world(t); w.part.on({questions:true}); w.part.setLimit({per_thread:4}); w.at(1); for(let i=0;i<4;i++) { done(w); await w.look(RULES.spacingMs); } assert.equal(w.texts(A).length,3); assert.deepEqual(w.part.status().waiting,[{thread:A,reason:'limit'}]);
  const id=w.submit(); w.store.askQuestion(id,w.claim(id),'q1','Which?',subject); await w.look(RULES.graceMs); assert.equal(w.texts(A).length,4);
});

test("the owner's own limits: kept by a restart, used at once, and a wrong number changes nothing",async t=>{
  const w=world(t); w.part.on({questions:true}); w.at(1); assert.deepEqual(w.part.status().limits,{per_thread_24h:20,total_24h:100});
  for(const wrong of [{},{per_thread:0},{total:1001},{per_thread:1.5},{per_thread:null},{per_thread:5,total:'9'}]) assert.equal(w.part.setLimit(wrong).ok,false);
  assert.deepEqual(w.part.status().limits,{per_thread_24h:20,total_24h:100}); assert.equal(w.part.setLimit({per_thread:3,total:4}).ok,true); w.restart(); assert.deepEqual(w.part.status().limits,{per_thread_24h:3,total_24h:4});
  for(let i=0;i<5;i++) { done(w); await w.look(RULES.spacingMs); } assert.equal(w.texts(A).length,3); done(w,B); await w.look(RULES.spacingMs); assert.equal(w.texts(B).length,0,'one of four is kept for questions');
  w.part.setLimit({per_thread:40,total:150}); await w.look(); assert.deepEqual([w.texts(A).length,w.texts(B).length],[4,1]);
});

test('with helpers off the status names each excluded thread that T3 can start through a helper',async t=>{
  const w=family(t); w.part.setRule({kind:'thread',id:A}); assert.equal('excluded_but_has_helpers' in await w.part.overview(),false,'helpers are on');
  w.part.on({questions:true}); const seen=await w.part.overview(); assert.deepEqual(seen.excluded_but_has_helpers,[{thread:A,helpers:1}]); assert.match(seen.note,/--helpers/);
  w.part.setRule({kind:'thread',id:A,add:false}); assert.equal('excluded_but_has_helpers' in await w.part.overview(),false); ban(w,w.above); assert.deepEqual((await w.part.overview()).excluded_but_has_helpers,[{thread:A,helpers:1}]);
  w.t3.down=true; assert.equal((await w.part.overview()).excluded_but_has_helpers,null);
});

test('the status also names a thread that the only list leaves out, and one two levels up, but not for a helper that gets nothing itself',async t=>{
  const w=family(t), D='thread-dddddddd'; w.part.on({questions:true}); w.thread(D).parent=C; const seen=async()=>(await w.part.overview()).excluded_but_has_helpers;
  only(w,C); assert.deepEqual(await seen(),[{thread:A,helpers:1}]); only(w,A); assert.equal(await seen(),undefined,'A and C are allowed, and nothing is above A');
  for(const id of [A,C]) w.part.setRule({list:'only',kind:'thread',id,add:false}); w.part.setRule({kind:'thread',id:A}); assert.deepEqual(await seen(),[{thread:A,helpers:2}]);
  w.part.setRule({kind:'thread',id:C}); assert.deepEqual(await seen(),[{thread:C,helpers:1},{thread:A,helpers:1}]);
});

test('the status does not count a settled helper, but it counts an open one below a settled one',async t=>{
  const w=family(t), D='thread-dddddddd'; w.part.on({questions:true}); w.part.setRule({kind:'thread',id:A}); const seen=async()=>(await w.part.overview()).excluded_but_has_helpers;
  w.child.state='gone'; assert.equal(await seen(),undefined,'its only helper is settled');
  w.thread(D).parent=A; assert.deepEqual(await seen(),[{thread:A,helpers:1}],'one settled, one open');
  w.threads.get(D).parent=C; assert.deepEqual(await seen(),[{thread:A,helpers:1}],'T3 still starts the settled thread between them');
});

test('a limit that the owner lowers while T3 answers counts at once, for a first and for a repeated send',async t=>{
  const w=world(t); w.part.on(); w.at(1); done(w); await w.look(RULES.graceMs); assert.equal(w.t3.sends,1); done(w); const lower=()=>w.part.setLimit({per_thread:1});
  w.t3.beforeSend=lower; await w.look(HOUR); assert.equal(w.t3.sends,1); assert.deepEqual(w.part.status().waiting,[{thread:A,reason:'limit'}]);
  w.part.setLimit({per_thread:20}); w.t3.beforeSend=()=>{ throw new Error('lost'); }; await w.look(); w.t3.beforeSend=lower; await w.look(HOUR); assert.equal(w.t3.sends,1);
  w.t3.beforeSend=null; w.part.setLimit({per_thread:20}); await w.look(HOUR); assert.equal(w.t3.sends,2);
});

test('a visit that fails is written to the log',async t=>{
  const w=world(t), lines=[]; w.restart({log:line=>lines.push(line)}); w.part.on(); w.at(1); done(w); w.t3.down=true; await w.look(RULES.graceMs);
  assert.deepEqual(lines,[{kind:'thread_message_visit',thread_id:A,reason:'down'}]);
});

test('the thread above a helper, as T3 names it',()=>{
  const of=(lineage,more={})=>threadView({thread:{id:C,providerInstanceId:'one',lineage,...more}}).parent, helper={parentThreadId:A,relationshipToParent:'subagent'};
  assert.equal(of(helper),A); assert.equal(of({parentThreadId:A,relationshipToParent:'fork'}),null); assert.equal(of({parentThreadId:null,relationshipToParent:null}),null);
  assert.equal(of(undefined),undefined); assert.equal(of({parentThreadId:null,relationshipToParent:'subagent'}),undefined); assert.equal(of(helper,{delegatedFrom:{environmentId:'other'}}),undefined,'a thread on another machine'); assert.equal(parentOf({lineage:helper,delegatedFrom:null}),A);
  const ended=field=>threadView({thread:{id:C,providerInstanceId:'one',[field]:'2026-01-01T00:00:00Z'}}).ended; assert.deepEqual(['deletedAt','archivedAt','settledAt'].map(ended),[true,true,false]);
});

test('a message without a job: every thread that T3 would start must be known, allowed and open; T3 is asked once while it waits',async t=>{
  const w=family(t), shut=()=>w.part.noteShut(C); only(w,C); await w.part.look(C); assert.equal(shut(),'off','the thread above it is not on the list');
  w.part.setRule({list:'only',kind:'thread',id:C,add:false}); await w.part.look(C); assert.equal(shut(),null);
  w.t3.down=true; await assert.rejects(w.part.look(C)); assert.equal(shut(),'thread','what T3 does not say is a no'); w.t3.down=false;
  w.part.setRule({kind:'thread',id:C}); await w.part.look(C); assert.equal(shut(),'off'); const visits=w.t3.visits.length; await w.part.look(C,{shut:'off'}); assert.equal(w.t3.visits.length,visits);
  w.child.state='archived'; await w.part.look(C,{shut:'off',fresh:true}); assert.equal(shut(),'gone','a new message learns at once that the thread is gone');
  const before=w.t3.visits.length; await Promise.all([1,2,3].map(()=>w.part.look(C,{shut:'gone',fresh:true}))); assert.equal(w.t3.visits.length,before+2,'one look at the thread and the one above it for all three');
  // A message that comes while a look runs does not use that one: the thread may have changed its account after it was read.
  const v=family(t); v.part.setRule({kind:'account',id:'reserved'}); let second=null; const read=v.t3.visits.push;
  v.t3.visits.push=function(id) { if(id===A&&second===null) { v.child.account='reserved'; second=v.part.look(C,{fresh:true}); } return read.call(this,id); };
  await v.part.look(C,{fresh:true}); await second; assert.equal(v.part.noteShut(C),'off');
});

test('a message without a job looks above a helper also while helpers are off, and waits while T3 holds the thread',async t=>{
  const w=family(t), shut=()=>w.part.noteShut(C); w.part.on({questions:true}); assert.equal(w.part.status().helpers,false);
  only(w,C); await w.part.look(C); assert.equal(shut(),'off','T3 would start the thread above it, which is not on the list'); only(w,A); assert.equal(shut(),null);
  w.t3.down=true; await assert.rejects(w.part.look(C)); assert.equal(shut(),'thread'); w.t3.down=false;
  for(const id of [A,C]) w.part.setRule({list:'only',kind:'thread',id,add:false}); w.above.state='held'; await w.part.look(C); assert.equal(shut(),null,'the owner excluded nothing');
  w.child.state='held'; await w.part.look(C); assert.equal(shut(),'thread'); w.child.state='idle'; await w.part.look(C); assert.equal(shut(),null);
});
