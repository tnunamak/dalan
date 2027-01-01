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
import {fileAsStale} from './test-support/filed-as-stale.mjs';
import {sealOwnerPolicy} from './w2-owner-policy.mjs';
import {W2_OWNER} from './w2-effects.mjs';

const MIN=60_000, HOUR=60*MIN, DAY=24*HOUR, A='thread-aaaaaaaa', B='thread-bbbbbbbb';
const blankRoot=mkdtempSync(join(tmpdir(),'unread-return-blank-'));
{ const store=new Store(join(blankRoot,'state.db')); store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); store.db.close(); }
test.after(()=>rmSync(blankRoot,{recursive:true,force:true}));

/** The wires belong to this fixture. A lost answer may follow a delivered message; a refusal is a definite non-send. */
function world(t,{on=true,wake=[A],firstAt=Date.parse('2026-01-05T12:00:00Z')}={}) {
  const root=mkdtempSync(join(tmpdir(),'unread-return-')); cpSync(blankRoot,root,{recursive:true});
  let now=firstAt, jobs=0;
  const store=new Store(join(root,'state.db'),{now:()=>now}); t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  const threads=new Map([A,B].map(id=>[id,{gone:false,texts:[],received:new Set()}])), person=[], personAt=[], states=new Map(), route={ready:()=>true,fails:null}, wire={cut:false,lost:false,refused:false};
  const visit=async(id,work)=>{ const row=threads.get(id);
    return work({view:row&&!row.gone?{state:'open',reason:null,account:'account-one',model:null,parent:null}:{state:'gone',reason:'not_found'},has:id=>row?.received.has(id)??false,turn:()=>'started',
      send:async({allowed,text,messageId})=>{
        if(!allowed()) throw Object.assign(new Error('closed'),{notSent:true});
        if(wire.refused) throw Object.assign(new Error('refused'),{refusedBefore:true});
        if(wire.cut) throw new Error('no answer');
        if(!row.received.has(messageId)) { row.received.add(messageId); row.texts.push(text); }
        if(wire.lost) throw new Error('answer lost after arrival');
        return 'started';
      }}); };
  const w={store,threads,person,personAt,route,wire,at:ms=>{now+=ms;},
    start() {
      w.messages=createThreadMessages({store,visit,list:async()=>[...threads].map(([id,row])=>({id,account:'account-one',model:null,parent:null,settled:row.gone}))});
      w.owner=store.workOwner=createWorkOwner({store,visit});
      store.unreadReturn=w.back=createUnreadReturn({store,workOwner:w.owner,may:w.messages.may,reaches:w.messages.reaches,
        route:{ready:()=>route.ready(),state:event=>states.get(event)??'stored',
          tell:async(event,text)=>{
            if(route.fails&&route.fails!=='uncertain') throw new Error('not sent');
            states.set(event,route.fails==='uncertain'?'uncertain':'delivered'); person.push(text); personAt.push(now);
            if(route.fails==='uncertain') throw new Error('answer lost after arrival');
            return 'delivered';
          }}});
    },
    finish({thread=null,returnThread=thread,consumer=thread?`t3:${thread}`:'session:claude:00000000-0000-4000-8000-000000000001'}={}) {
      const id=`fixture_job_${String(++jobs).padStart(4,'0')}`; w.messages.record(id,returnThread); recordSender(store,id,{session:null,thread});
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
  await w.pass(2*HOUR); assert.equal(count(texts,id),2); assert.match(texts[1],/Each that has waited a day is named here only once\./); assert.equal(w.person.length,0);
  await w.pass(DAY); assert.equal(count(w.person,id),1); assert.match(w.person[0],/^\[dalan\] 1 finished result not read, the oldest 2 days/); assert.ok(!w.person[0].includes('WORKER WORDS'));
  await w.pass(5*DAY); assert.deepEqual([count(texts,id),count(w.person,id)],[2,1]); assert.equal(w.owner.forPerson().unread_results.count,1,'it stays in the number');
  w.read(id); assert.equal(w.owner.forPerson().unread_results.count,0);
});

test('a job whose sender wants no call is not said again to its thread; the person hears of it after a day',async t=>{
  const w=world(t), id=w.finish({thread:A,returnThread:null}), other=w.finish({thread:A}); w.store.agentCalls={isQuiet:asked=>asked===id,aboutJobs:()=>[],rung:()=>0,callTime:()=>0};
  await w.pass(25*HOUR);
  assert.equal(count(w.person,id),1); assert.equal(count(w.person,other),0); assert.equal(w.owner.forPerson().unread_results.count,2);
  await w.pass(DAY);
  assert.equal(count(w.threads.get(A).texts,other),2);
  assert.equal(count(w.threads.get(A).texts,id),0);
  assert.equal(count(w.person,other),1); assert.equal(count(w.person,id),1);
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

test('a thread that can be reached again still gets its one message after the person heard, but not for a result a week old',async t=>{
  for(const [days,times] of [[3,1],[8,0]]) {
    const w=world(t,{wake:[B]}), id=w.finish({thread:A}), {texts}=w.threads.get(A);
    await w.pass(days*DAY); assert.deepEqual([count(w.person,id),count(texts,id)],[1,0]);
    w.messages.setRule({list:'only',kind:'thread',id:A}); await w.pass(2*DAY);
    assert.deepEqual([count(w.person,id),count(texts,id)],[1,times],`after ${days} days`);
  }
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

// Count this fixture's plain finished results directly, without using the work-owner
// query or its scan cursor. It has no questions, helper threads, patches or revisions.
function databaseUnread(w) {
  const now=w.store.stamp(), before=new Date(w.store.nowMs()-30*MIN).toISOString();
  return w.store.db.prepare(`SELECT count(*) n FROM reports r JOIN assignments a USING(request_id)
    LEFT JOIN job_senders s USING(request_id)
    WHERE a.status='finished' AND (s.thread IS NULL OR r.created_at<=?)
    AND NOT EXISTS(SELECT 1 FROM work_reads x WHERE x.request_id=r.request_id AND (x.closed=1 OR x.at<=?))
    AND NOT EXISTS(SELECT 1 FROM consumption_receipts x WHERE x.request_id=r.request_id AND x.at<=?)
    AND NOT EXISTS(SELECT 1 FROM decisions x WHERE x.request_id=r.request_id AND NOT (x.decision='stale' AND x.via='sweep'))`).get(before,now,now).n;
}

function order(seed) {
  let x=seed;
  const pick=n=>{x=(Math.imul(x,1664525)+1013904223)>>>0;return x%n;};
  return Array.from({length:40},()=>[pick(13),pick(19),pick(23)]);
}

// The small oracle knows jobs, whether they were read, and their finish times.
// There is no replay of the production SQL in this model.
const modelUnread=(jobs,now)=>jobs.filter(j=>!j.closed&&(!j.thread||now-j.done>=30*MIN)).length;
const personDue=(job,now,reachable)=>!job.closed&&!job.heard&&now-job.done>=(reachable?2*DAY:DAY);

test('20,000 short seeded orders of the small reminder model keep a once-only history',()=>{
  for(let seed=1;seed<=20000;seed++) {
    let now=0, enabled=true, reachable=true, last=-Infinity;
    const jobs=[];
    for(const [op,a,b] of order(seed)) {
      const job=jobs[a%(jobs.length||1)];
      if(op<2)jobs.push({done:now,thread:b%2===0,closed:false,heard:false});
      else if(op<5&&job)job.closed=true;
      else if(op===6)now+=[MIN,HOUR,DAY,7*DAY,-MIN,-2*DAY][a%6];
      else if(op===9)enabled=!enabled;
      else if(op===10)reachable=!reachable;
      if(!enabled||now-last<DAY)continue;
      const due=jobs.filter(j=>personDue(j,now,j.thread&&reachable));
      if(!due.length)continue;
      for(const j of due) {
        if(j.closed||j.heard||now-j.done<DAY)throw new Error('model broke, seed '+seed);
        j.heard=true;
      }
      last=now;
    }
  }
});

async function replay(t,seed,steps=order(seed)) {
  const w=world(t,{wake:[A]});
  const jobs=[];
  let seenPerson=0, seenThreads=new Map([[A,0],[B,0]]);
  w.route.ready=()=>!w.store.paused();
  for(const [i,[op,a,b]] of steps.entries()) {
    const j=jobs[a%(jobs.length||1)];
    switch(op) {
      case 0: case 1:
        if(!w.store.paused()&&jobs.length<12) {
          const thread=[A,B,null][b%3];
          const id=w.finish(thread?{thread}:{consumer:'owner-digest'});
          jobs.push({id,thread,done:w.store.nowMs(),closed:false,heard:false});
        } break;
      case 2:
        if(j&&!j.closed) {
          if(j.thread)w.read(j.id);else w.store.recordConsumed(j.id,'get',['owner-digest']);
          j.closed=true;j.closedAt=w.store.nowMs();
        } break;
      case 3:
        if(j&&!j.closed){w.store.markInboxRead(j.id,'inbox-mark-read');j.closed=true;j.closedAt=w.store.nowMs();} break;
      case 4:
        if(j&&!j.closed){w.store.transaction(()=>w.store.recordDecision(j.id,'accepted',{actor:'owner',via:'fixture'}));j.closed=true;j.closedAt=w.store.nowMs();} break;
      case 5: fileAsStale(w.store); break;
      case 6: w.at([MIN,HOUR,DAY,3*DAY][a%4]); break;
      case 7: w.start(); break;
      case 8:
        w.wire.cut=a%4===1;w.wire.lost=a%4===2;w.wire.refused=a%4===3;
        w.route.fails=[null,'stored','uncertain'][b%3]; break;
      case 9: if(w.store.paused())w.store.setPause(null);else w.store.setPause('fixture',DAY); break;
      case 10: if(w.messages.isOn())w.messages.off();else w.messages.on(); break;
      case 11: w.threads.get(A).gone=!w.threads.get(A).gone; break;
      default: w.at(HOUR);
    }
    // Avoid repeatedly ticking the minute gate at the same timestamp.
    w.at(MIN);
    await w.messages.tick(); await w.back.tick();
    const now=w.store.nowMs(), context=`seed ${seed}, step ${i}: ${JSON.stringify(steps.slice(0,i+1))}`;
    assert.equal(databaseUnread(w),modelUnread(jobs,now),context+' raw count');
    assert.equal(w.owner.forPerson().unread_results.count,databaseUnread(w),context+' status projection');
    for(const message of w.person.slice(seenPerson)) for(const job of jobs.filter(j=>message.includes(j.id))) {
      assert.ok(!job.closed&&!job.heard&&now-job.done>=DAY,context+' person reminder too early, repeated, or after read');
      job.heard=true;
    }
    seenPerson=w.person.length;
    for(let n=1;n<w.personAt.length;n++)assert.ok(w.personAt[n]-w.personAt[n-1]>=DAY,context+' person daily limit');
    for(const [thread,row] of w.threads) {
      for(const message of row.texts.slice(seenThreads.get(thread))) for(const job of jobs.filter(j=>message.includes(j.id))) {
        // A send with an uncertain outcome keeps its text, so that nothing arrives twice: it may name a job that was closed after it was written.
        const written=w.store.db.prepare('SELECT created_ms FROM thread_messages WHERE text=?').get(message)?.created_ms;
        assert.ok((!job.closed||written<=job.closedAt)&&job.thread===thread,context+' sender got a closed or different job');
        assert.ok(count(row.texts,job.id)<=2,context+' sender reminder repeated');
      }
      seenThreads.set(thread,row.texts.length);
    }
  }
  // Once the route is healthy and old enough, named results cannot disappear from the count.
  w.store.setPause(null);w.route.fails=null;w.wire.cut=w.wire.lost=w.wire.refused=false;w.start();
  w.at(4*DAY);await w.messages.tick();await w.back.tick();
  assert.equal(w.owner.forPerson().unread_results.count,modelUnread(jobs,w.store.nowMs()),`seed ${seed}, final count`);
  for(const j of jobs)assert.equal(count(w.person,j.id),j.closed?Number(j.heard):1,`seed ${seed}, ${j.id}: final reminders`);
}

async function ownReplay(seed,steps) {
  const cleanup=[];
  try { await replay({after:fn=>cleanup.push(fn)},seed,steps); }
  finally { for(const fn of cleanup.reverse()) await fn(); }
}

async function minimise(seed,steps) {
  // Each reduction is a fresh Store. Stop when dropping any one step no longer fails.
  let kept=steps;
  for(let i=0;i<kept.length;) {
    const candidate=kept.filter((_,n)=>n!==i);
    try { await ownReplay(seed,candidate);i++; }
    catch { kept=candidate;i=0; }
  }
  return kept;
}

// DALAN_UNREAD_FULL_RANDOM=1 runs all 20,000; 1/4, 2/4, 3/4 and 4/4 split them over four processes.
const fullRandom=process.env.DALAN_UNREAD_FULL_RANDOM, [part,parts]=(fullRandom??'1').split('/').map((n,i,all)=>all.length===2?(i?+n:+n%+all[1]):0).concat(1).slice(0,2);
test('fixed random orders agree with the real Store and the reminder wire',async()=>{
  // Full replay is explicit because making 20,000 complete Store fixtures in the
  // normal suite would measure setup and disk rather than the notification rules.
  const seeds=fullRandom?Array.from({length:20000},(_,i)=>i+1).filter(n=>n%parts===part):[1,7,41,137,3016];
  for(const seed of seeds) {
    const steps=order(seed);
    try { await ownReplay(seed,steps); }
    catch(error) { throw new Error('seed '+seed+', reduced steps '+JSON.stringify(await minimise(seed,steps)),{cause:error}); }
  }
});

test('results included when a clock days behind at first start is put right',async t=>{
  const initial=Date.parse('2026-01-05T12:00:00Z');
  const w=world(t,{on:false,firstAt:initial-12*DAY});
  for(let n=0;n<5;n++)w.finish({consumer:'owner-digest'});
  w.at(12*DAY);w.start();await w.back.tick();
  assert.equal(w.owner.forPerson().unread_results.count,5);
  assert.equal(w.person.length,1);
});

test('a result finished while the first clock was far ahead keeps that first start date',t=>{
  const initial=Date.parse('2026-01-05T12:00:00Z'), w=world(t,{on:false,firstAt:initial+21*DAY});
  w.finish({consumer:'owner-digest'});
  const since=()=>w.store.db.prepare('SELECT at FROM work_owner_since WHERE one=1').get().at;
  const first=since();w.at(-21*DAY);w.start();
  assert.equal(since(),first,'today the future report prevents correction of the first start');
});

test('a read stays a read when the clock is put back to before it',async t=>{
  const w=world(t,{on:false}), id=w.finish();
  w.route.ready=()=>false;w.at(5*DAY);w.read(id);
  assert.equal(w.owner.forPerson().unread_results.count,0);
  w.at(-2*DAY);w.start();w.route.ready=()=>true;await w.back.tick();
  assert.equal(w.owner.forPerson().unread_results.count,0);
  assert.equal(count(w.person,id),0);
});
