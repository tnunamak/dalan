import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {test} from 'node:test';
import {Store} from '../src/store.mjs';
import {checkAlerts} from '../src/alerts.mjs';
import {declareWorkerMode} from '../src/worker-mode.mjs';
import {parseWorkers} from '../src/workers.mjs';
import {formatStatusScreen} from '../src/status-summary.mjs';
import {recordPause,watchTick,workerRhythm} from '../src/worker-rhythm.mjs';
import {checkAdmissionSnapshot,checkRestore,historyState,writeWitness} from '../src/restore-witness.mjs';
import {createHash} from 'node:crypto';

const MIN=60_000, HOUR=60, conn={issuer:'inert',subject:'w_subject',client_id:'fixture'};
function fixture(t,worker='w') {
  const dir=mkdtempSync(join(tmpdir(),'dalan-rhythm-'));
  let now=Date.parse('2026-12-14T00:00:00.000Z');
  const store=new Store(join(dir,'bridge.db'),{workers:parseWorkers({workers:{[worker]:{connections:[conn]}},default_execution:'none'}),now:()=>now});
  t.after(()=>{store.db.close();rmSync(dir,{recursive:true,force:true});});
  const sent=[];
  const h={store,sent,file:join(dir,'bridge.db'),get now(){return now;},
    call:(tool='list_pending')=>store.recordWorkerCall(conn.subject,tool,worker),
    tick:()=>checkAlerts(store,()=>{},{alert:async(title,body)=>{if(/worker_(silent|cannot_work|break)/.test(body))sent.push([title,body]);return true;}}),
    // Dalan looks every minute. Here it is awake every five minutes, which is still "without a break", and looks at every one of them,
    // or only every half hour where nothing depends on the exact minute.
    pass:async(minutes,look=minutes<6*HOUR?5:30)=>{for(let i=5;i<=minutes;i+=5){now+=5*MIN;watchTick(store.db,now);if(i%look===0)await h.tick();}},
    // `visits` calls, each `every` minutes after the one before.
    visits:async(visits,every)=>{for(let i=0;i<visits;i++){await h.pass(every,Math.min(every,30));h.call();}},
    away:minutes=>{now+=minutes*MIN;},
    rhythm:()=>workerRhythm(store.db,worker,now),
    screen:()=>formatStatusScreen(store.status(),{home:'fixture',now})};
  return h;
}
const titles=h=>h.sent.map(([title])=>title);

test('a worker that comes once an hour is reported after two missed visits, once, and once when it is back',async t=>{
  const h=fixture(t); h.call();
  await h.visits(24,60);
  assert.deepEqual(h.rhythm(),{usual:60,limit:130});
  await h.pass(125);
  assert.deepEqual(h.sent,[]);
  await h.pass(15);
  assert.deepEqual(titles(h),['Dalan attention']);
  assert.match(h.sent[0][1],/^worker_silent: worker w asked Dalan for jobs regularly and stopped\. Its last call was 13\d min ago, at 2026-12-15T00:00:\d\d\.\d{3}Z\. Usually it is quiet for 60 min at most\. .*write "Take the next Dalan job\."/);
  // Three days: its calls are pruned after two. Still one message.
  await h.pass(3*24*HOUR);
  assert.equal(h.sent.length,1);
  h.call(); await h.pass(5);
  assert.deepEqual(h.sent.slice(1),[['Dalan recovered','worker_silent:w resolved']]);
});

test('one missed visit, a new worker and a worker without a rhythm cause no message',async t=>{
  const one=fixture(t); one.call(); await one.visits(24,60); await one.visits(1,120); await one.pass(60);
  assert.deepEqual(one.sent,[]);
  const young=fixture(t); young.call(); await young.visits(11,60); await young.pass(24*HOUR);
  assert.deepEqual([young.sent,young.rhythm()],[[],null]);
  const rare=fixture(t); rare.call(); await rare.visits(13,13*HOUR); await rare.pass(3*24*HOUR);
  assert.deepEqual([rare.sent,rare.rhythm()],[[],null]);
});

const wakeable=h=>h.store.subscribe('sub_fixture','http://127.0.0.1:1/hook','fixture-signing-value','2027-12-01T00:00:00.000Z',conn.subject,'w');
const submit=(h,id)=>{
  const job={schema_version:1,request_id:id,brief:'Inert alert input',inputs:[],execution_scope:'read-only',expected_output:'one observation'};
  h.store.submit(job,{mode:'none'},null,'fixture owner',false,null,'normal',null,job,null,'w');
};

test('a worker that Dalan wakes is quiet without jobs for a day, and reported when it leaves one waiting',async t=>{
  const h=fixture(t); h.call();
  wakeable(h);
  await h.visits(60,15);
  assert.equal(h.store.workerMode('w').evidenced_mode,'push');
  await h.pass(24*HOUR);
  assert.deepEqual(h.sent,[],'nobody asked it');
  submit(h,'job_waits');
  assert.equal(h.store.waitingSince('w'),new Date(h.now).toISOString());
  await h.pass(70);
  assert.deepEqual(h.sent,[]);
  await h.pass(10);
  assert.deepEqual(titles(h),['Dalan attention']);
  assert.match(h.sent[0][1],/Dalan wakes this worker, and it no longer answers\. Open the app where it runs, refresh its connection/);
  assert.match(h.screen(),/^Dalan is running, but w asked for jobs regularly and stopped\./);
});

test('a wake that a worker did not answer counts, also when its job is gone',async t=>{
  const h=fixture(t); h.call(); wakeable(h); await h.visits(60,15); await h.pass(5*HOUR);
  const at=new Date(h.now).toISOString();
  h.store.db.prepare("INSERT INTO notifications(id,kind,subscription_id,state,wake_kind,created_at,attempt_started_at) VALUES('evt_fixture','event','sub_fixture','delivered','submit',?,?)").run(at,at);
  await h.pass(70);
  assert.deepEqual(h.sent,[]);
  await h.pass(10);
  assert.deepEqual(titles(h),['Dalan attention']);
});

test('the longest pause of the record never counts as usual, and a new rhythm is learned after a few messages',async t=>{
  const h=fixture(t); h.call(); await h.visits(24,60); await h.visits(1,20*HOUR); h.sent.length=0;
  assert.deepEqual(h.rhythm(),{usual:60,limit:130});
  await h.visits(40,6*HOUR);
  const said=titles(h).filter(x=>x==='Dalan attention').length;
  assert.ok(said<=3,`${said} messages while the new rhythm was learned`);
  assert.equal(h.rhythm().usual,6*HOUR);
});

test('time in which Dalan was away is neither silence nor a pause',async t=>{
  const h=fixture(t); h.call(); await h.visits(24,60);
  const pauses=()=>h.store.db.prepare('SELECT count(*) n FROM worker_pauses').get().n, before=pauses();
  h.away(10*HOUR); await h.pass(5);
  assert.deepEqual(h.sent,[],'the computer slept: the worker gets its whole usual time to call');
  h.call();
  assert.equal(pauses(),before);
  h.away(3*HOUR); h.call(); await h.pass(5);
  assert.equal(pauses(),before,'the call came before the first look after the start');
  h.away(10*HOUR); await h.pass(145);
  assert.deepEqual(titles(h),['Dalan attention'],'after that time the silence is real');
});

test('no message for a worker that was switched off, is paused, on a break, declared manual, removed or at work',async t=>{
  const quiet=async(name,after)=>{const h=fixture(t); h.call(); await h.visits(24,60); await after(h); await h.pass(8*HOUR); assert.deepEqual(h.sent,[],name);};
  await quiet('no places',h=>h.store.setPoolCap('w',0,h.store.pools().pools.find(p=>p.pool==='w').generation,'operator'));
  await quiet('pause',h=>h.store.setPause('fixture',24*60*MIN));
  await quiet('break',h=>h.store.setBreak('fixture',null,undefined,'w'));
  await quiet('manual',h=>declareWorkerMode(h.store.db,'w','manual',h.now));
  await quiet('removed',h=>h.store.workers.workers.delete('w'));
  await quiet('a job in its hands',h=>{
    submit(h,'job_in_hand');
    h.store.claim('job_in_hand','claimer',conn.subject,8,undefined,'w');});
});

test('tool lists and thread reads by another program with the same login are no sign of the worker',async t=>{
  const h=fixture(t); h.call(); await h.visits(24,60);
  for(let i=0;i<30;i++){await h.pass(5);h.call(i%2?'list_tools':'t3_thread_list');}
  assert.deepEqual(titles(h),['Dalan attention']);
});

test('a stop that Dalan also wrote down as a break gives one message, not two',async t=>{
  const h=fixture(t,'dot'); h.call(); await h.visits(60,15);
  const last=new Date(h.now).toISOString();
  await h.pass(25);
  h.store.startBreak({since:last,reason:'inferred: fixture',source:'inferred'});
  await h.pass(60);
  assert.deepEqual(h.sent.map(([,b])=>b.split(':')[0]),['worker_silent']);
  h.store.hasQueuedFor=()=>true;
  await h.pass(2*HOUR);
  assert.equal(h.sent.length,1);
});

const report=(h,id,outcome,summary,ran=false)=>{
  const at=new Date(h.now).toISOString();
  h.store.db.exec('PRAGMA foreign_keys=OFF');
  h.store.db.prepare("INSERT INTO reports(request_id,claim_id,outcome,summary,result,receipt_id,created_at,worker) VALUES(?,?,?,?,'',?,?,'w')").run(id,'claim_'+id,outcome,summary,'receipt_'+id,at);
  if(ran) h.store.db.prepare("INSERT INTO worker_runs(request_id,claim_id,seq,command,exit_code,output_tail,created_at) VALUES(?,?,1,'true',0,'',?)").run(id,'claim_'+id,at);
};
const FULL='reason: other, the shell does not start: No space left on device';

test('a worker that asks but cannot work is reported once, after a second report, and once when a command ran again',async t=>{
  const h=fixture(t); h.call();
  report(h,'full_one','blocked',FULL); await h.pass(5); report(h,'full_two','blocked',FULL); await h.pass(5);
  assert.deepEqual(h.sent,[],'two reports of the same few minutes');
  await h.pass(5); report(h,'full_three','blocked',FULL); await h.pass(20);
  assert.deepEqual(titles(h),['Dalan attention']);
  assert.match(h.sent[0][1],/^worker_cannot_work: worker w asks for jobs, but its computer has no space left/);
  // It works once, is full again, works again: one state, one message.
  report(h,'ran_one','completed','done',true); await h.pass(30);
  report(h,'full_four','blocked',FULL); await h.pass(15); report(h,'full_five','blocked',FULL); await h.pass(15);
  report(h,'ran_two','completed','done',true); await h.pass(40);
  assert.equal(h.sent.length,1);
  await h.pass(20);
  assert.deepEqual(h.sent.slice(1),[['Dalan recovered','worker_cannot_work:w resolved']]);
});

test('time alone does not end that state: only a command that ran does',async t=>{
  const h=fixture(t); h.call();
  report(h,'full_one','blocked',FULL); await h.pass(15); report(h,'full_two','blocked',FULL); await h.pass(6*HOUR);
  report(h,'read_one','completed','a review, no command'); await h.pass(6*HOUR);
  report(h,'full_three','blocked',FULL); await h.pass(15); report(h,'full_four','blocked',FULL); await h.pass(2*HOUR);
  assert.deepEqual(titles(h),['Dalan attention']);
  report(h,'ran_one','completed','done',true); await h.pass(5);
  assert.deepEqual(titles(h),['Dalan attention','Dalan recovered']);
});

test('a worker that stopped after it said that its computer is full gets that step',async t=>{
  const h=fixture(t); h.call(); await h.visits(24,60);
  report(h,'full_one','blocked',FULL); await h.pass(3*HOUR);
  assert.match(h.sent[0][1],/^worker_silent: .*Its last report said that its computer has no space left: free space there, or start that computer again\.$/);
});

test('an older version finds its own facts unchanged beside the new tables',t=>{
  const h=fixture(t), db=h.store.db;
  // What an older version, and a copy that it made, knows: every table but the new ones.
  const {fact_shape:shape,fact_digest:before}=historyState(h.file);
  assert.deepEqual(['worker_pauses','worker_watch'].filter(name=>Object.hasOwn(shape,name)),[]);
  h.call(); watchTick(db,h.now); h.away(4); watchTick(db,h.now); h.away(4); watchTick(db,h.now); recordPause(db,'w','list_pending',h.now);
  assert.deepEqual(['worker_pauses','worker_watch'].map(name=>db.prepare(`SELECT count(*) n FROM ${name}`).get().n),[1,1]);
  assert.equal(historyState(h.file,{shape}).fact_digest,before);
  db.exec('DROP TABLE worker_pauses; DROP TABLE worker_watch;');
  assert.equal(historyState(h.file,{shape}).fact_digest,before);
});

// The digest of a release from before some of these tables, which counts them as facts: worked out here, not taken from the code under test.
const sha=text=>createHash('sha256').update(text).digest('hex');
const digestWithTables=(db,tables,names)=>{
  const all={...tables};
  for(const name of names) {
    const columns=db.prepare(`PRAGMA table_info(${name})`).all().map(c=>c.name);
    const rows=db.prepare(`SELECT * FROM ${name} ORDER BY ${columns.map((_,i)=>i+1).join(',')}`).all();
    all[name]=sha(`${name}\x1e${columns.join('\x1f')}\x1e`+rows.map(row=>columns.map(c=>row[c]===null?'N;':typeof row[c]==='string'?`s${row[c].length}:${row[c]}`:`n${row[c]};`).join('')+'\n').join(''));
  }
  return sha(Object.keys(all).sort().map(name=>`${name}:${all[name]}\n`).join(''));
};

// 0.9.127 knows none of the four tables. 0.9.141 knows the first two as caches and counts only the unread ones.
for(const [version,names] of [['0.9.127',['worker_pauses','worker_watch','unread_counts','unread_turns']],['0.9.141',['unread_counts','unread_turns']]])
test(`a backup that ${version} made after a step back is accepted, and one changed fact is still refused`,t=>{
  const h=fixture(t), db=h.store.db, root=mkdtempSync(join(tmpdir(),'dalan-rhythm-witness-')), homeId='0123456789abcdef';
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  h.call(); watchTick(db,h.now); h.away(4); watchTick(db,h.now); h.away(4); watchTick(db,h.now); recordPause(db,'w','list_pending',h.now);
  db.exec("CREATE TABLE IF NOT EXISTS unread_counts(hour INTEGER PRIMARY KEY, n INTEGER NOT NULL); CREATE TABLE IF NOT EXISTS unread_turns(agent TEXT PRIMARY KEY, at_ms INTEGER NOT NULL) WITHOUT ROWID; INSERT INTO unread_counts VALUES(1,2); INSERT INTO unread_turns VALUES('fixture-agent',3)");
  const copy=historyState(h.file), older=digestWithTables(db,copy.fact_tables,names);
  assert.notEqual(older,copy.fact_digest);
  writeWitness(root,homeId,{kind:'backup',state:{...copy,fact_digest:older},issuer:null,copy:'bridge.db.fixture.bak'});
  const restore=candidate=>checkRestore({witnessRoot:root,homeId,candidate,issuer:null,live:candidate});
  const admit=candidate=>checkAdmissionSnapshot({witnessRoot:root,homeId,candidate,issuer:null,live:candidate,now:Date.now()+1000,createdAt:new Date().toISOString()});
  assert.equal(restore(copy).fact_digest,older);
  assert.equal(admit(copy).fact_digest,older);
  const refused=state=>{assert.throws(()=>restore(state),/restore_witness_mismatch/);assert.throws(()=>admit(state),/admission_snapshot_unverified/);};
  db.prepare("INSERT INTO bridge_state(key,value) VALUES('fixture_fact','1')").run();
  refused(historyState(h.file));
  db.prepare("DELETE FROM bridge_state WHERE key='fixture_fact'").run();
  assert.equal(restore(historyState(h.file)).fact_digest,older);
  db.prepare(names.includes('worker_pauses')?'UPDATE worker_pauses SET minutes=minutes+1':'UPDATE unread_counts SET n=n+1').run();
  refused(historyState(h.file));
});

test('a worker that asks and gets no job is a line in the status, never a message',()=>{
  const now=Date.parse('2026-12-25T12:00:00.000Z'), ago=hours=>new Date(now-hours*3600_000).toISOString();
  const screen=(ask,job)=>formatStatusScreen({by_worker:{w:{counts:[],last_call_at:ask,last_list_pending_at:ask,stall:{last_claim_at:job}}}},{home:'fixture',now});
  assert.match(screen(ago(1),ago(24*6)),/\nw asks for jobs and gets none: its last one was 6 days ago\.\n/);
  assert.doesNotMatch(screen(ago(1),ago(3)),/gets none/);
  assert.doesNotMatch(screen(ago(30),ago(24*6)),/gets none/);
});
