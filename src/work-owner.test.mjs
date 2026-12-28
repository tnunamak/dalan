// Who hears of a result, on a real Store with a clock that the test moves (docs/design/result-owner.md). The same rules through the real
// bridge, command and hook: scripts/result-owner-e2e.mjs. In every order of steps: scripts/result-owner-model-test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {noAgentTookLine} from './status-summary.mjs';
import {createHash} from 'node:crypto';
import {cpSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';
import {fileAsStale} from './test-support/filed-as-stale.mjs';
import {createThreadMessages} from './thread-messages.mjs';
import {createWorkOwner,HAND_ON_MS as STEP,recordSender} from './work-owner.mjs';

const MIN=60_000, DAY=24*60*MIN, subject='local-principal', CHILD='thread-cccccccc', PARENT='thread-pppppppp', OTHER='thread-oooooooo';
const S='session:claude:00000000-0000-4000-8000-000000000001', T='session:claude:00000000-0000-4000-8000-000000000002';

// A new Store takes over a second to set up, so each test starts from a copy of one empty database.
const blankRoot=mkdtempSync(join(tmpdir(),'work-owner-blank-'));
{ const store=new Store(join(blankRoot,'state.db')); store.db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); store.db.close(); }
test.after(()=>rmSync(blankRoot,{recursive:true,force:true}));
const sha=createHash('sha256').update('x').digest('hex');
const patch={base_sha:'a'.repeat(40),diff_bytes:1,diff_sha256:sha,patch_artifact:{artifact_id:'fixture-patch',size:1,sha256:sha}};

function world(t) {
  const root=mkdtempSync(join(tmpdir(),'work-owner-')); cpSync(blankRoot,root,{recursive:true});
  let now=Date.parse('2026-01-05T12:00:00Z'), jobs=0;
  const store=new Store(join(root,'state.db'),{now:()=>now}), t3={down:false,asked:0,parents:{[CHILD]:PARENT,[PARENT]:null,[OTHER]:null}};
  t.after(()=>{store.db.close();rmSync(root,{recursive:true,force:true});});
  const messages=createThreadMessages({store,visit:async()=>{},list:async()=>[]});
  const visit=async(id,work)=>{ if(t3.down) throw new Error('down'); t3.asked++; return work({view:{parent:t3.parents[id]}}); };
  const make=()=>{ const part=createWorkOwner({store,visit}); store.workOwner=part; return part; };
  let owner=make();
  const w={store,t3,messages,at:ms=>{now+=ms;},restart:()=>{ owner=make(); },get owner() { return owner; },
    submit({consumer=S,session=null,thread=null}={}) {
      const request_id=`fixture_job_${String(++jobs).padStart(4,'0')}`;
      recordSender(store,request_id,{session,thread});
      store.submit({schema_version:1,request_id,title:'Inert',brief:'One scoped fixture',inputs:[],execution_scope:'read-only',expected_output:'text'},{mode:'none',consumer},'','fixture-owner-token');
      store.db.prepare('UPDATE assignments SET consumer=? WHERE request_id=?').run(consumer,request_id);
      return request_id;
    },
    finish(options,evidence=null) { const id=w.submit(options); store.finish(id,store.claim(id,'fixture-run',subject,40,null,'dot',`acq-${id}`,60000).claim_id,'completed','WORKER WORDS','WORKER WORDS',subject);
      if(evidence) store.db.prepare('UPDATE reports SET workspace_evidence=? WHERE request_id=?').run(JSON.stringify(evidence),id); return id; },
    read:(id,...names)=>store.recordConsumed(id,'get',names),
    hears:(who,id)=>!!owner.turnLine(who)?.includes(id), person:id=>owner.forPerson().items.some(item=>item.request_id===id),
  };
  return w;
}
const session=name=>({consumer:name}), thread=id=>({thread:id});

test('exactly one answers at each moment: the sender, then the agent above it, then the person',async t=>{
  const w=world(t), id=w.finish({consumer:`t3:${CHILD}`,thread:CHILD});
  const heard=()=>[w.hears(thread(CHILD),id),w.hears(thread(PARENT),id),w.person(id)];
  assert.deepEqual(heard(),[true,false,false]);
  w.at(STEP); assert.deepEqual(heard(),[true,false,true],'nobody above is known yet, so the person');
  await w.owner.learnParents(); assert.deepEqual(heard(),[true,true,false]);
  w.restart(); assert.deepEqual(heard(),[true,true,false],'a restart changes nothing');
  w.at(STEP); assert.deepEqual(heard(),[true,true,true],'the two before go on hearing of it');
  assert.equal(w.hears(thread(OTHER),id),false); w.read(id,`t3:${PARENT}`); assert.deepEqual(heard(),[false,false,false],'the read of one closes it for all');
});

test('T3 is asked once for each thread, and an answer that does not come leaves the result before the person',async t=>{
  const w=world(t), id=w.finish({consumer:`t3:${CHILD}`,thread:CHILD}); w.at(STEP); w.t3.down=true;
  await w.owner.learnParents(); assert.equal(w.person(id),true); w.t3.down=false; await w.owner.learnParents(); assert.equal(w.t3.asked,0,'asked again only after a minute');
  w.at(MIN); await w.owner.learnParents(); await w.owner.learnParents(); assert.equal(w.t3.asked,1); assert.equal(w.hears(thread(PARENT),id),true);
});

test('a sender without an agent above it: the person comes after one step',async t=>{
  const w=world(t), plain=w.finish({consumer:S,session:S}), top=w.finish({consumer:`t3:${PARENT}`,thread:PARENT}); w.at(STEP); await w.owner.learnParents();
  assert.equal(w.person(plain),true); assert.equal(w.person(top),true); assert.equal(w.hears(session(S),plain),true);
});

test('a thread that the owner excluded hears of its own jobs and never of those of its helper',async t=>{
  const w=world(t); assert.equal(w.messages.setRule({list:'never',kind:'thread',id:PARENT}).ok,true);
  const own=w.finish({consumer:`t3:${PARENT}`,thread:PARENT}), helpers=w.finish({consumer:`t3:${CHILD}`,thread:CHILD}); w.at(STEP); await w.owner.learnParents();
  assert.equal(w.hears(thread(PARENT),own),true); assert.equal(w.hears(thread(PARENT),helpers),false); assert.equal(w.person(helpers),true);
});

test('a job for the digest: its sender hears of it, and only a job without a sender goes to the person at once',t=>{
  const w=world(t), sent=w.finish({consumer:'owner-digest',session:S}), bare=w.finish({consumer:'owner-digest'});
  assert.equal(w.hears(session(S),sent),true); assert.equal(w.person(sent),false); assert.equal(w.person(bare),true); assert.equal(w.hears(session(T),sent),false);
  w.read(sent,S); assert.equal(w.hears(session(S),sent),false);
});

test('a patch is listed until it is decided, an answer until it is read',t=>{
  const w=world(t), answer=w.finish({session:S}), change=w.finish({session:S},patch); w.read(answer,S); w.read(change,S);
  assert.equal(w.hears(session(S),answer),false); assert.match(w.owner.turnLine(session(S)),new RegExp(`${change} \\(completed, read but not decided: dalan decide ${change}\\)`));
  const undecided=()=>w.owner.forPerson().undecided;
  w.at(STEP); assert.equal(undecided(),0,'the decision may take a day'); w.at(DAY); assert.equal(undecided(),1);
  w.store.transaction(()=>w.store.recordDecision(change,'accepted',{actor:'owner',via:'fixture'})); assert.equal(undecided(),0);
});

test('threads that T3 cannot tell about hold up no other one',async t=>{
  const w=world(t); for(let n=0;n<5;n++) w.finish({consumer:`t3:thread-unknown${n}`,thread:`thread-unknown${n}`});
  const id=w.finish({consumer:`t3:${CHILD}`,thread:CHILD}); w.at(STEP); await w.owner.learnParents(); assert.equal(w.person(id),true); await w.owner.learnParents(); assert.equal(w.hears(thread(PARENT),id),true);
});

test('the look of an agent outside the line closes nothing, now or later',t=>{
  const w=world(t), id=w.finish({session:S}); w.read(id,T); assert.equal(w.hears(session(S),id),true);
  w.at(STEP); w.read(id,T); assert.equal(w.hears(session(S),id),true); assert.equal(w.person(id),true);
  w.read(id,'owner-digest'); assert.equal(w.person(id),false,'the person read it'); assert.equal(w.hears(session(S),id),false);
});

test('an early look by the agent above, or by the person, takes nothing from the sender, and counts from their turn on',async t=>{
  const w=world(t), old=w.finish({consumer:`t3:${CHILD}`,thread:CHILD}); w.at(STEP); await w.owner.learnParents(); w.read(old,`t3:${PARENT}`);
  const id=w.finish({consumer:`t3:${CHILD}`,thread:CHILD}), own=w.finish({session:S}); w.read(id,`t3:${PARENT}`); w.read(own,'owner-digest');
  assert.equal(w.hears(thread(CHILD),id),true); assert.equal(w.store.workOwner.taken(id),false,'the sender is still started'); assert.equal(w.hears(session(S),own),true);
  w.at(STEP); assert.equal(w.hears(thread(PARENT),id),false,'it is not told of what it read'); assert.equal(w.person(id),false); assert.equal(w.person(own),false);
});

test('a mark on a job that still works hides nothing that comes later',t=>{
  const w=world(t), id=w.submit({session:S}), claim=w.store.claim(id,'fixture-run',subject,40,null,'dot',`acq-${id}`,60000);
  assert.equal(w.store.markInboxRead(id,'inbox-mark-read'),false); w.store.finish(id,claim.claim_id,'completed','WORKER WORDS','WORKER WORDS',subject); assert.equal(w.hears(session(S),id),true);
});

test('a caller that names nobody closes nothing',t=>{
  const w=world(t), id=w.finish({session:S}); w.at(STEP); w.read(id); assert.equal(w.person(id),true);
});

test('an inspection leaves an answer and patch open; named read closes only the answer',t=>{
  const w=world(t), answer=w.finish({consumer:'owner-digest'}), change=w.finish({consumer:'owner-digest'},patch);
  w.store.get(answer); w.store.get(change); // the peek routes do not call consumeOnce
  assert.equal(w.person(answer),true); assert.equal(w.person(change),true);
  w.read(answer,'owner-digest'); w.read(change,'owner-digest');
  assert.equal(w.person(answer),false);
  assert.equal(w.owner.forPerson().undecided,1);
});

test('an original stands again when its correction is cancelled, also after days',t=>{
  const w=world(t), id=w.finish({session:S}), next=w.submit({session:S}), db=w.store.db;
  db.prepare('INSERT INTO job_revisions(request_id,prior_id,input_revision,at) VALUES(?,?,1,?)').run(next,id,w.store.stamp());
  db.prepare("INSERT INTO decisions(request_id,decision,actor,via,at,actor_kind) VALUES(?,'stale','system','revises',?,'policy')").run(id,w.store.stamp());
  assert.equal(w.hears(session(S),id),false); w.at(3*DAY); assert.equal(w.hears(session(S),id),false);
  db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=?,cancelled_reason='x' WHERE request_id=?").run(w.store.stamp(),next); assert.equal(w.hears(session(S),id),true);
});

test('the first look after a start begins later as time passes, and still finds an old open result',t=>{
  const w=world(t), db=w.store.db;
  const original=db.prepare('SELECT at FROM work_owner_since WHERE one=1').get().at;
  for(let day=0;day<90;day++) {
    const id=w.finish({consumer:'owner-digest'});
    w.store.markInboxRead(id,'inbox-mark-read');
    w.at(DAY);
    if(day===30) w.finish({consumer:'owner-digest'}); // open for sixty days
  }
  const before=w.owner.forPerson();
  assert.equal(before.count,1);
  const scan=db.prepare('SELECT at FROM work_owner_scan WHERE one=1').get().at;
  assert.ok(scan>original);
  assert.equal(db.prepare('SELECT at FROM work_owner_since WHERE one=1').get().at,original);
  w.restart(); assert.deepEqual(w.owner.forPerson(),before);
});

test('a cancelled correction reopens an old result before the first look after a start',t=>{
  const w=world(t), db=w.store.db, id=w.finish({consumer:'owner-digest'}), next=w.submit({consumer:'owner-digest'});
  db.prepare('INSERT INTO job_revisions(request_id,prior_id,input_revision,at) VALUES(?,?,1,?)').run(next,id,w.store.stamp());
  db.prepare("INSERT INTO decisions(request_id,decision,actor,via,at,actor_kind) VALUES(?,'stale','system','revises',?,'policy')").run(id,w.store.stamp());
  w.at(90*DAY); assert.equal(w.owner.forPerson().count,0);
  const moved=db.prepare('SELECT at FROM work_owner_scan WHERE one=1').get().at;
  w.at(DAY); db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=?,cancelled_reason='x' WHERE request_id=?").run(w.store.stamp(),next);
  w.restart(); assert.equal(w.person(id),true);
  const reopened=db.prepare('SELECT at FROM work_owner_scan WHERE one=1').get().at;
  assert.ok(reopened<moved);
  w.restart(); assert.equal(w.person(id),true);
});

test('a clock that was far ahead hides nothing after it is set right',t=>{
  const w=world(t); w.at(400*DAY); assert.equal(w.owner.forPerson().count,0);
  w.at(-400*DAY); const id=w.finish({consumer:'owner-digest'});
  w.restart(); assert.equal(w.person(id),true);
  w.restart(); assert.equal(w.person(id),true);
});

test('what a look remembers is what a fresh look finds, after any steps',t=>{
  const w=world(t), ids=[], corrections=[], db=w.store.db; let seed=7;
  w.store.w2CancellationActor=()=>'bridge';
  const end=id=>db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=?,cancelled_reason='x' WHERE request_id=? AND status='queued'").run(w.store.stamp(),id); const pick=n=>{ seed=(seed*1103515245+12345)%2147483648; return seed%n; };
  const names=[S,T,`t3:${CHILD}`,`t3:${PARENT}`,'owner-digest'], seen=()=>JSON.stringify([w.owner.forPerson(),w.owner.turnLine(session(S),{all:true}),w.owner.turnLine(thread(CHILD),{all:true})]);
  for(let step=0;step<240;step++) {
    const id=ids[pick(ids.length||1)];
    switch(pick(9)) {
      case 0: case 1: ids.push(w.finish(pick(2)?{session:S}:{consumer:`t3:${CHILD}`,thread:CHILD},pick(3)?null:patch)); break;
      case 2: if(id) w.read(id,names[pick(names.length)]); break;
      case 3: if(id&&!pick(3)) w.store.markInboxRead(id,'inbox-mark-read'); break;
      case 4: if(id&&!pick(3)) w.store.transaction(()=>w.store.recordDecision(id,'accepted',{actor:'owner',via:'fixture'})); break;
      case 5: if(id) { const next=w.submit({session:S}); corrections.push(next); db.prepare('INSERT INTO job_revisions(request_id,prior_id,input_revision,at) VALUES(?,?,1,?)').run(next,id,w.store.stamp()); } break;
      case 6: if(corrections.length) { w.at(2*DAY); seen(); end(corrections.pop()); } break; // the original is older than a look goes back
      case 7: end(w.submit({session:S})); break;
      default: w.at([MIN,STEP,DAY/2,3*DAY][pick(4)]);
    }
    if(!pick(4)) { const kept=seen(); w.restart(); assert.equal(seen(),kept,`step ${step}`);
      db.prepare('DELETE FROM work_owner_scan').run(); w.restart(); assert.equal(seen(),kept,`full scan step ${step}`); }
  }
});

test('a mark closes it, whoever looked before, and also a patch that was read',t=>{
  const w=world(t), change=w.finish({session:S},patch), answer=w.finish({session:S}); w.read(change,S); w.read(answer,T);
  for(const id of [change,answer]) { assert.equal(w.hears(session(S),id),true); w.store.markInboxRead(id,'inbox-mark-read'); assert.equal(w.hears(session(S),id),false); }
});

test('a mark or a read that an older version recorded counts, and its record of a look by anybody does not',t=>{
  const w=world(t), marked=w.finish({session:S}), taken=w.finish({session:S}), looked=w.finish({session:S}); w.store.workOwner=undefined;
  w.store.markInboxRead(marked,'inbox-mark-read'); w.read(taken,S); w.read(looked,T); w.restart();
  assert.deepEqual([marked,taken,looked].map(id=>w.hears(session(S),id)),[false,false,true]);
});

test('a read never takes a patch back from the one it had reached',t=>{
  const w=world(t), id=w.finish({consumer:'subagent:sg_aaaaaaaaaaaaaaaaaaaaaaaa',session:S},patch); assert.equal(w.hears(session(S),id),false); w.at(STEP); assert.equal(w.hears(session(S),id),true);
  w.at(STEP); assert.equal(w.person(id),true); w.read(id,S); assert.equal(w.hears(session(S),id),true); assert.equal(w.person(id),false); assert.equal(w.owner.forPerson().undecided,1,'a number of its own');
});

test('what was unread at the update is in it, and what was open stays known for longer than the look back',t=>{
  const w=world(t), before=w.finish({session:S}); w.store.db.exec('DELETE FROM work_owner_since'); w.at(6*DAY); w.restart(); assert.equal(w.hears(session(S),before),true); assert.equal(w.person(before),true);
  for(let day=0;day<4;day++) { w.at(3*DAY); assert.equal(w.person(before),true); } w.restart(); assert.equal(w.person(before),true,'a restart finds it again');
});

test('a job that no worker began in time is told like a result, and a cancel by its owner is not',t=>{
  const w=world(t), late=w.submit({session:S}), own=w.submit({session:S}), at=w.store.stamp();
  for(const id of [late,own]) w.store.db.prepare("UPDATE assignments SET status='cancelled',cancelled_at=?,cancelled_reason='expired' WHERE request_id=?").run(at,id);
  w.store.w2CancellationActor=id=>id===own?'owner':'bridge';
  assert.match(w.owner.turnLine(session(S)),new RegExp(`1 waiting.*${late} \\(no worker finished it`)); w.at(STEP); assert.equal(w.person(late),true); assert.equal(w.person(own),false);
  w.read(late,S); assert.equal(w.hears(session(S),late),false); assert.equal(w.person(late),false);
});

test('a read leaves a record, also when the report names no patch although the job left one',t=>{
  const w=world(t), id=w.finish({session:S},patch);
  w.store.exactResultDigest=()=>null; // what the Store says for such a report
  w.read(id,S); assert.equal(w.store.consumptionFor(id).length,1);
});

test('what an older version filed by itself closes nothing',t=>{
  const w=world(t), id=w.finish({session:S}); w.at(8*DAY); fileAsStale(w.store);
  assert.equal(w.store.latestDecision(id)?.decision,'stale','it is filed'); assert.equal(w.person(id),true,'the person sees it, without a limit in days');
});

test('the line of words is short, names no word of a worker, and says how to end it',t=>{
  const w=world(t); for(let n=0;n<5;n++) { w.finish({session:S}); w.at(MIN); }
  const line=w.owner.turnLine(session(S)); assert.equal(line.split('\n').length,1); assert.ok(!line.includes('WORKER WORDS')); assert.match(line,/^Dalan: 5 waiting for you/); assert.match(line,/and 2 more/); assert.match(line,/--mark-read/);
  assert.equal(w.owner.replyLine(session(S)),null,'a reply waits ten minutes: the agent may be on its way'); w.at(10*MIN); assert.ok(w.owner.replyLine(session(S)));
});

test('person status gives only useful action instructions',()=>{
  const q={request_id:'req_question123',question_id:'q',since:'2026-01-05T00:00:00Z'};
  const r={request_id:'req_result123',outcome:'completed',since:q.since};
  const onlyQuestions=noAgentTookLine({count:1,items:[q]});
  assert.match(onlyQuestions,/dalan questions ID/); assert.doesNotMatch(onlyQuestions,/dalan get|--mark-read/);
  const onlyResults=noAgentTookLine({count:1,items:[r]});
  assert.match(onlyResults,/dalan get ID/); assert.match(onlyResults,/--mark-read/); assert.doesNotMatch(onlyResults,/dalan questions/);
  const long=noAgentTookLine({count:6,items:Array.from({length:6},(_,i)=>({...q,request_id:'q'+i}))});
  assert.doesNotMatch(long,/--mark-read|dalan get/); assert.match(long,/dalan questions ID/);
  const truncated=noAgentTookLine({count:60,items:Array.from({length:50},(_,i)=>({...q,request_id:'q'+i}))});
  assert.match(truncated,/All of them: dalan status --all --json/); assert.doesNotMatch(truncated,/--mark-read/);
  const counted=noAgentTookLine({count:60,items:Array.from({length:50},(_,i)=>({...q,request_id:'q'+i})),unread_results:{count:3,oldest_at:q.since,more_than_yesterday:null}});
  assert.match(counted,/--mark-read/,'results that are counted but not shown');
});

test('a few are named, many are one line, and what only a person may decide keeps its name',async t=>{
  const w=world(t), first=w.finish({session:S}); w.at(STEP); assert.match(noAgentTookLine(w.owner.forPerson()),new RegExp(`^No agent took: ${first} \\(completed\\)`));
  for(let n=0;n<6;n++) w.finish({session:S}); w.at(STEP); const many=w.owner.forPerson(); assert.equal(many.count,7);
  assert.deepEqual(many.unread_results,{count:7,oldest_at:'2026-01-05T12:00:00.000Z',more_than_yesterday:null});
  const now=w.store.nowMs();
  assert.equal(noAgentTookLine(many,'dalan',{now}),'No agent took these: 7 finished results not read, the oldest 1 h. 7 not named here. All of them: dalan status --all --json. Read a result: dalan get ID. Done with one: dalan inbox --mark-read ID');
  assert.equal(noAgentTookLine(many,'dalan',{steps:false,now}),'7 not named here. All of them: dalan status --all --json.');
  const mine={request_id:'fixture_question',question_id:'q',only_a_person:true,since:'2026-01-05T12:00:00.000Z'}, line=noAgentTookLine({...many,count:8,items:[mine,...many.items]},'dalan',{now});
  assert.equal(line,'Only you may decide: dalan questions fixture_question. No agent took these: 7 finished results not read, the oldest 1 h. 7 not named here. All of them: dalan status --all --json. Read a result: dalan get ID. Done with one: dalan inbox --mark-read ID');
  assert.equal(noAgentTookLine({count:0,items:[]}),null);
});

test('a clock that was weeks ahead at the very first start hides nothing after a restart, and one that is behind opens nothing old',t=>{
  const w=world(t), {db}=w.store, since=()=>db.prepare('SELECT at FROM work_owner_since WHERE one=1').get().at, right=since();
  const id=w.finish({session:S});
  db.prepare("UPDATE work_owner_since SET at='2027-01-05T12:00:00.000Z'").run(); w.restart(); assert.equal(since(),right); assert.equal(w.hears(session(S),id),true);
  w.at(-300*DAY); w.restart(); assert.equal(since(),right);
});

test('person status counts every unread item and has a complete list of 120',t=>{
  const w=world(t), ids=Array.from({length:120},()=>w.finish({consumer:'owner-digest'}));
  const limited=w.owner.forPerson(), full=w.owner.forPerson({all:true});
  assert.equal(limited.count,120); assert.equal(limited.items.length,50);
  assert.equal(limited.items_omitted,70);
  assert.equal(limited.items_next,'dalan status --all --json');
  assert.equal(full.items_omitted,0);
  assert.deepEqual(full.items.map(item=>item.request_id),ids);
  assert.match(noAgentTookLine(limited),/120 .*not read.*120 .*not named.*status --all --json/);
  console.log('120-result fixture: '+full.items.length+' listed, '+full.items_omitted+' omitted; '+full.items[0].request_id+' to '+full.items.at(-1).request_id);
});

test('the full sender list includes an unread result older than seven days',t=>{
  const w=world(t), id=w.finish({session:S});
  w.at(8*DAY);
  assert.equal(w.owner.turnLine(session(S)),null);
  assert.ok(w.owner.turnLine(session(S),{all:true})?.includes(id));
  assert.ok(!w.owner.turnLine(session(T),{all:true})?.includes(id));
});
