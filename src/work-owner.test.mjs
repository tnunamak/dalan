// Who hears of a result, on a real Store with a clock that the test moves (docs/design/result-owner.md). The same rules through the real
// bridge, command and hook: scripts/result-owner-e2e.mjs. In every order of steps: scripts/result-owner-model-test.mjs.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {cpSync,mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from './store.mjs';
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
  const make=()=>{ const part=createWorkOwner({store,visit}); store.readsFor=part.readsFor; return part; };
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
    read:(id,...names)=>store.transaction(()=>store.receiveInTransaction(id,names,'get')),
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
  await assert.rejects(w.owner.learnParents()); assert.equal(w.person(id),true); w.t3.down=false;
  await w.owner.learnParents(); await w.owner.learnParents(); assert.equal(w.t3.asked,1);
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
  w.at(STEP); assert.equal(w.person(change),false,'the decision may take a day'); w.at(DAY); assert.equal(w.person(change),true);
  w.store.transaction(()=>w.store.recordDecision(change,'accepted',{actor:'owner',via:'fixture'})); assert.equal(w.person(change),false);
});

test('a read leaves a record, also when the report names no patch although the job left one',t=>{
  const w=world(t), id=w.finish({session:S},patch);
  w.store.exactResultDigest=()=>null; // what the Store says for such a report
  w.read(id,S); assert.equal(w.store.consumptionFor(id).length,1);
});

test('what Dalan files by itself closes nothing',t=>{
  const w=world(t), id=w.finish({session:S}); w.at(8*DAY); w.store.sweepStaleDecisions(7,{now:w.store.nowMs()});
  assert.equal(w.store.latestDecision(id)?.decision,'stale','the filing itself still happens'); assert.equal(w.person(id),true,'the person sees it, without a limit in days');
});

test('the line of words is short, names no word of a worker, and says how to end it',t=>{
  const w=world(t); for(let n=0;n<5;n++) { w.finish({session:S}); w.at(MIN); }
  const line=w.owner.turnLine(session(S)); assert.equal(line.split('\n').length,1); assert.ok(!line.includes('WORKER WORDS')); assert.match(line,/^Dalan: 5 waiting for you/); assert.match(line,/and 2 more/); assert.match(line,/--mark-read/);
  assert.equal(w.owner.replyLine(session(S)),null,'a reply waits ten minutes: the agent may be on its way'); w.at(10*MIN); assert.ok(w.owner.replyLine(session(S)));
});
