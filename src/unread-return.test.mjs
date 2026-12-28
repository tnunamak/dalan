// A finished result that nobody has read comes back: once to its sender, then once to the person's thread, on a real Store with a clock that
// the test moves. In every order of steps: scripts/unread-return-model-test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {cpSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {createThreadMessages,THREAD_MESSAGE_RULES} from './thread-messages.mjs';
import {createUnreadReturn,notReadWords} from './unread-return.mjs';
import {createWorkOwner,recordSender} from './work-owner.mjs';
import {sealOwnerPolicy} from './w2-owner-policy.mjs';
import {W2_OWNER} from './w2-effects.mjs';

const MIN=60_000, HOUR=60*MIN, DAY=24*HOUR, A='thread-aaaaaaaa', B='thread-bbbbbbbb';
const blankRoot=mkdtempSync(join(tmpdir(),'unread-return-blank-'));
{ const store=new Store(join(blankRoot,'state.db')); store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); store.db.close(); }
test.after(()=>rmSync(blankRoot,{recursive:true,force:true}));

/** `person`: what the person's thread got. `route.fails`: null, 'stored' (it certainly did not arrive), or 'crash' (Dalan stopped before the send). */
function world(t,{on=true,wake=[A]}={}) {
  const root=mkdtempSync(join(tmpdir(),'unread-return-')); cpSync(blankRoot,root,{recursive:true});
  let now=Date.parse('2026-01-05T12:00:00Z'), jobs=0;
  const store=new Store(join(root,'state.db'),{now:()=>now}); t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  const threads=new Map([[A,{gone:false,texts:[]}],[B,{gone:false,texts:[]}]]), person=[], states=new Map(), route={ready:()=>true,fails:null}, wire={cut:false};
  const visit=async(id,work)=>{ const row=threads.get(id);
    return work({view:row&&!row.gone?{state:'open',reason:null,account:'account-one',model:null,parent:null}:{state:'gone',reason:'not_found'},has:()=>false,turn:()=>'started',
      send:async({allowed,text})=>{ if(!allowed()) throw Object.assign(new Error('closed'),{notSent:true}); if(wire.cut) throw new Error('no answer'); row.texts.push(text); return 'started'; }}); };
  const w={store,threads,person,route,wire,at:ms=>{now+=ms;},
    start() {
      w.messages=createThreadMessages({store,visit,list:async()=>[...threads].map(([id,row])=>({id,account:'account-one',model:null,parent:null,settled:row.gone}))});
      w.owner=store.workOwner=createWorkOwner({store,visit});
      store.unreadReturn=w.back=createUnreadReturn({store,workOwner:w.owner,may:w.messages.may,reaches:w.messages.reaches,
        route:{ready:()=>route.ready(),state:event=>states.get(event)??'stored',
          tell:async(event,text)=>{ if(route.fails) throw new Error('not sent'); states.set(event,'delivered'); person.push(text); return 'delivered'; }}});
    },
    finish({thread=null,consumer=thread?`t3:${thread}`:'session:claude:00000000-0000-4000-8000-000000000001'}={}) {
      const id=`fixture_job_${String(++jobs).padStart(4,'0')}`; w.messages.record(id,thread); recordSender(store,id,{session:null,thread});
      store.submit({schema_version:1,request_id:id,title:'Inert',brief:'One scoped fixture',inputs:[],execution_scope:'read-only',expected_output:'text'},{mode:'none',consumer},'','fixture-owner-token');
      store.db.prepare('UPDATE assignments SET consumer=? WHERE request_id=?').run(consumer,id);
      store.finish(id,store.claim(id,'fixture-run','local-principal',40,null,'dot',`acq-${id}`,60000).claim_id,'completed','WORKER WORDS','WORKER WORDS','local-principal'); return id;
    },
    read:id=>store.recordConsumed(id,'get',[`t3:${A}`,`t3:${B}`,'session:claude:00000000-0000-4000-8000-000000000001']),
    /** Moves the clock in steps of an hour, as the service looks. */
    async pass(ms) { for(let left=ms;left>0;left-=HOUR) { now+=Math.min(left,HOUR); await w.messages.tick(); await w.back.tick(); } },
  };
  store.transaction(()=>sealOwnerPolicy(store.db,{owner:W2_OWNER,timeZone:'UTC',quiet:[],presenceRequired:false,now}));
  w.start(); if(on) { w.messages.on(); for(const id of wake) w.messages.setRule({list:'only',kind:'thread',id}); now+=1000; }
  return w;
}
const count=(texts,id)=>texts.filter(text=>text.includes(id)).length;

test('the sender hears of it when it is ready, once more after a day, and after two days the person does, once',async t=>{
  const w=world(t), id=w.finish({thread:A}), {texts}=w.threads.get(A);
  await w.pass(2*HOUR); assert.equal(count(texts,id),1); await w.pass(21*HOUR); assert.equal(count(texts,id),1);
  await w.pass(2*HOUR); assert.equal(count(texts,id),2); assert.match(texts[1],/no other message comes to this thread/); assert.equal(w.person.length,0);
  await w.pass(DAY); assert.equal(count(w.person,id),1); assert.match(w.person[0],/^\[dalan\] 1 finished result not read, the oldest 2 days/); assert.ok(!w.person[0].includes('WORKER WORDS'));
  await w.pass(5*DAY); assert.deepEqual([count(texts,id),count(w.person,id)],[2,1]); assert.equal(w.owner.forPerson().unread_results.count,1,'it stays in the number');
  w.read(id); assert.equal(w.owner.forPerson().unread_results.count,0);
});

test('all that a thread did not read comes back in one message; what was read does not',async t=>{
  const w=world(t), ids=Array.from({length:25},()=>w.finish({thread:A})), {texts}=w.threads.get(A); await w.pass(3*HOUR); w.read(ids[0]); const before=texts.length;
  await w.pass(2*DAY-4*HOUR); assert.equal(texts.length,before+1); assert.match(texts.at(-1),/and 4 more that nobody read for a day/); assert.equal(count(texts.slice(before),ids[0]),0);
  await w.pass(DAY); assert.equal(w.person.length,1); assert.match(w.person[0],/24 finished results not read/); assert.match(w.person[0],/and 4 more\. All of them/);
});

test('when no message can reach the sender, the person hears after one day',async t=>{
  const w=world(t), notListed=w.finish({thread:B}), session=w.finish(), gone=w.finish({thread:A}); w.threads.get(A).gone=true;
  await w.pass(23*HOUR); assert.equal(w.person.length,0); await w.pass(2*HOUR);
  assert.deepEqual([notListed,session,gone].map(id=>count(w.person,id)),[1,1,1]); assert.match(w.person[0],/sent by claude:0{8}-/); assert.equal(w.person.length,1); assert.equal(w.threads.get(B).texts.length,0,'a thread that is not on the list gets nothing');
});

test('one message a day at most, and none when nothing is new',async t=>{
  const w=world(t,{on:false}), first=w.finish(); await w.pass(25*HOUR); assert.equal(w.person.length,1);
  w.finish(); await w.pass(12*HOUR); w.finish(); await w.pass(DAY+11*HOUR); assert.ok(w.person.length<=3);
  const said=w.person.length; await w.pass(4*DAY); assert.ok(w.person.length<=said+1); assert.equal(count(w.person,first),1); const all=w.person.length; await w.pass(3*DAY); assert.equal(w.person.length,all);
});

test('a message that did not arrive takes its names back; one whose answer was lost is not sent again',async t=>{
  const w=world(t,{on:false}), id=w.finish(); w.route.fails='crash'; await w.pass(26*HOUR); assert.equal(w.person.length,0);
  w.route.fails=null; w.start(); await w.pass(2*HOUR); assert.equal(count(w.person,id),1,'after a restart it is named in the next message');
  await w.pass(3*DAY); assert.equal(count(w.person,id),1);
});

test('without a thread for the person nothing is lost: the number stands, and the message comes when there is one',async t=>{
  const w=world(t,{on:false}), id=w.finish(); w.route.ready=()=>false; await w.pass(5*DAY); assert.equal(w.person.length,0); assert.equal(w.owner.forPerson().unread_results.count,1);
  w.route.ready=()=>true; await w.pass(HOUR); assert.equal(count(w.person,id),1);
});

test('the number says what changed since yesterday, and the same words everywhere',async t=>{
  const w=world(t,{on:false}); w.finish(); await w.pass(26*HOUR); w.finish(); w.finish(); await w.pass(2*HOUR);
  const unread=w.owner.forPerson().unread_results; assert.deepEqual([unread.count,unread.more_than_yesterday],[3,2]);
  assert.equal(notReadWords(unread,w.store.nowMs()),'3 finished results not read, the oldest 1 day, 2 more than yesterday'); assert.equal(notReadWords({count:0}),null);
});

test('an agent hears of an old result once a day at the start of its turn, and of a new one each time',async t=>{
  const w=world(t,{on:false}), who={thread:A}, old=w.finish({thread:A}); assert.ok(w.owner.turnLine(who).includes(old)); assert.ok(w.owner.turnLine(who).includes(old));
  w.at(DAY); assert.ok(w.owner.turnLine(who).includes(old)); assert.equal(w.owner.turnLine(who),null); assert.ok(w.owner.turnLine(who,{all:true}).includes(old));
  const fresh=w.finish({thread:A}); assert.ok(w.owner.turnLine(who).includes(fresh)); assert.ok(!w.owner.turnLine(who).includes(old)); w.at(DAY); assert.ok(w.owner.turnLine(who).includes(old));
});

test('10,000 unread results refuse and slow down nothing: a new job is stored as fast as without them',async t=>{
  const w=world(t,{on:false}), {store}=w, {db}=store, at=new Date(store.nowMs()-3*DAY).toISOString();
  const time=()=>{ const started=performance.now(); for(let n=0;n<20;n++) w.finish(); return performance.now()-started; };
  time(); const empty=time();
  db.prepare('UPDATE work_owner_since SET at=?').run(new Date(store.nowMs()-9*DAY).toISOString());
  store.transaction(()=>{ for(let n=0;n<10_000;n++) { const id=`old_job_${n}`;
    db.prepare("INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at,source,task_kind,target_worker,consumer) VALUES(?,'{}','h','','','finished',?,'agent','review','dot','agent:mine')").run(id,at);
    db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at) VALUES(?,?,'completed','s','r',?,?)").run(id,`claim_${n}`,`report_00000000-0000-0000-0000-${String(n).padStart(12,'0')}`,at); } });
  w.start(); await w.pass(2*HOUR); assert.ok(w.owner.forPerson().unread_results.count>=10_000); assert.equal(w.person.length,1); assert.ok(w.person[0].length<4000,'the message stays short');
  const full=time(); assert.ok(full<empty*3+250,`20 jobs: ${empty.toFixed(0)} ms without, ${full.toFixed(0)} ms with 10,000 unread results`);
});

test('a message with only results that come back is sent again when it never arrived, but not once they are read',async t=>{
  const w=world(t), id=w.finish({thread:A}), {texts}=w.threads.get(A);
  await w.pass(23*HOUR); assert.equal(count(texts,id),1);
  w.wire.cut=true; await w.pass(2*HOUR); assert.equal(count(texts,id),1,'the second message was lost on its way');
  w.wire.cut=false; await w.pass(2*HOUR); assert.equal(count(texts,id),2,'and goes again'); await w.pass(6*HOUR); assert.equal(count(texts,id),2,'once');
  const other=w.finish({thread:A}); await w.pass(23*HOUR); w.wire.cut=true; await w.pass(2*HOUR); w.read(other); w.wire.cut=false;
  await w.pass(3*HOUR); assert.equal(count(texts,other),1,'it was read meanwhile');
});

test('both sender and daily reminder name a complete list when they omit names',async t=>{
  const w=world(t), ids=Array.from({length:25},()=>w.finish({thread:A}));
  await w.pass(HOUR);
  assert.match(w.threads.get(A).texts[0],/and 5 more still waiting: dalan inbox --turn --all/);
  const all=w.owner.turnLine({thread:A},{all:true});
  assert.ok(ids.every(id=>all.includes(id)));
  await w.pass(3*DAY);
  const text=w.person.at(-1);
  assert.match(text,/and 5 more\. All of them: dalan status --all --json/);
});
