#!/usr/bin/env node
import strict from 'node:assert/strict';
import { assertWakePlan } from './wake-plan-assertions.mjs';
import { randomBytes } from 'node:crypto';
import { w1Live } from '../src/w1-chooser.mjs';
import { Store, RECENT_NAMED_WAKES_SQL } from '../src/store.mjs';

const assert=(ok,message)=>{if(!ok) throw new Error(message);};
const log=message=>console.log(`PASS ${message}`);
const SEC=1000,MIN=60000,HOUR=3600000,key=`whsec_${randomBytes(32).toString('base64')}`;
const payload=(id,brief=`wake test ${id}`)=>({schema_version:1,request_id:id,brief,inputs:[],expected_output:'one result',execution_scope:'read-only'});
const limits={intervalMs:10*MIN,maxCount:3,silenceMs:20*MIN,leaseMs:1000*HOUR,laneCapacity:6,rewakeMs:90*SEC,rewakeWindowMs:2*HOUR,rewakeStaleMs:20*MIN};
const latency = process.argv.length === 3 && process.argv[2] === '--isolated-resource';
const profile = process.argv.length === 2;
strict(latency || profile, 'usage: wake-resource-test.mjs [--isolated-resource]');
let now=Date.parse('2026-10-09T00:00:00.000Z');
// Settles every open event the way drain would: started now, delivered.
const deliverAll=s=>s.db.prepare("UPDATE notifications SET state='delivered',attempt_started_at=COALESCE(attempt_started_at,?) WHERE kind='event' AND state IN ('pending','sending','failed')").run(s.stamp());
const tick=s=>s.reannounceQueued(limits).announced;
// 100 queued items. Measure 100k old rows only in the isolated resource lane.
{
  const s=new Store(':memory:',{now:()=>now,capacity:6,limits});
  s.subscribe('sub_a','http://127.0.0.1/hook',key,new Date(now+480*HOUR).toISOString());
  const old=new Date(now-24*HOUR).toISOString();
  for(let i=0;i<100;i++) s.submit(payload(`perf${i}`),'t','e','owner');
  s.db.exec('BEGIN');
  const a=s.db.prepare("INSERT INTO assignments(request_id,payload,payload_hash,thread_id,environment_id,status,created_at) VALUES(?,?,'h','t','e','finished',?)");
  const n=s.db.prepare("INSERT INTO notifications(id,kind,request_id,subscription_id,body,state,created_at,attempt_started_at,wake_kind) VALUES(?,?,?,?,'{}','delivered',?,?,?)");
  // history: half on finished items, half on the queued items themselves, nearly all on the one subscription
  for(let i=0;i<1000;i++) a.run(`old${i}`,JSON.stringify(payload(`old${i}`)),old);
  for(let i=0;i<(latency ? 100000 : 1000);i++) n.run(`evt_old${i}`,i%5?'event':'t3',i%4===3?null:i%2?`perf${i%100}`:`old${i%1000}`,i%5?'sub_a':null,old,old,i%5?['submit','rewake','owner_note','message'][i%4]:null);
  s.db.exec('COMMIT');
  deliverAll(s);
  s.recordWorkerCall('fixture','progress','dot'); // a worker that never calls gets a slower repeat
  const prepare=s.db.prepare.bind(s.db), statements=[], candidates=[];
  const originalCandidates=s.rewakeCandidates.bind(s);
  if(profile) {
    s.db.prepare=sql=>{statements.push(sql);return prepare(sql);};
    s.rewakeCandidates=(...args)=>{const rows=originalCandidates(...args);candidates.push(rows.length);return rows;};
  }
  const timed=fn=>{
    const cpuStart=process.threadCpuUsage(), start=performance.now();
    const value=fn(), ms=performance.now()-start;
    const cpu=process.threadCpuUsage(cpuStart);
    return {ms,cpuMs:(cpu.user+cpu.system)/1000,value};
  };
  now+=30*SEC;const notDue=[0,1,2].map(()=>timed(()=>tick(s)));
  now+=90*SEC;const due=timed(()=>tick(s));
  assert(notDue.every(t=>t.value===0)&&due.value===1,'perf ticks: '+JSON.stringify({notDue,due}));
  const worst=Math.max(...notDue.map(t=>t.ms));
  const row=prepare("SELECT id FROM notifications WHERE wake_kind='rewake' AND state='pending'").get();
  assert(row,'one due wake must have been queued');
  const send=timed(()=>s.startAttempt(row.id,null));
  assert(send.value?.id===row.id,'the exact due wake must start sending');
  if(latency) {
    const details=`not-due ${worst.toFixed(1)} ms, due ${due.ms.toFixed(1)} ms, send ${send.ms.toFixed(1)} ms`;
    // These calls are synchronous; the executing thread's CPU is the work, not time descheduled by the host.
    const worstCpu=Math.max(...notDue.map(t=>t.cpuMs));
    const cpuLabel=` [not-due CPU ${worstCpu.toFixed(1)} ms, due CPU ${due.cpuMs.toFixed(1)} ms, send CPU ${send.cpuMs.toFixed(1)} ms]`;
    // With W1 live a due tick also judges the queued rows in claim order (about 80 ms here); history size still must not matter.
    const cap=w1Live()?200:50;
    assert(worstCpu<50&&due.cpuMs<cap&&send.cpuMs<cap,`${cap} ms wake budget exceeded: `+details+cpuLabel);
    // A tick that waits instead of computing (a slow write) blocks the bridge as well. Ten times the budget leaves room for a busy computer.
    assert(worst<500&&due.ms<10*cap&&send.ms<10*cap,`a wake tick waits: `+details+cpuLabel);
    log('isolated wake latency, 100 queued/100k history: '+details+cpuLabel);
  } else {
    assertWakePlan(prepare,statements,RECENT_NAMED_WAKES_SQL);
    strict.deepEqual(candidates,[100,100],'only the due tick and send may enumerate the 100 queued candidates');
    // W1 live adds a fixed set of statements per queued row it judges in claim order; the count is still independent of history size.
    strict(statements.length<=(w1Live()?6000:900),`too many prepared statements: ${statements.length}`);
    const mutants=[
      ['predicate', statements, RECENT_NAMED_WAKES_SQL.replace(/\n\s*AND n\.wake_kind IN \('submit','rewake','owner_note'\)/,''),
        /recent named wakes/],
      ['limit', statements.map(q=>q.startsWith('SELECT state,last_error FROM notifications')?q.replace(' LIMIT 1',''):q),
        RECENT_NAMED_WAKES_SQL,/latest item wake: missing LIMIT 1/],
      ['sort', statements.map(q=>q.startsWith('SELECT id,state FROM notifications')?q.replace('created_at DESC','created_at+0 DESC'):q),
        RECENT_NAMED_WAKES_SQL,/latest candidate notification: unexpected sort/],
    ];
    for(const [name, sqls, named, error] of mutants) strict.throws(()=>assertWakePlan(prepare,sqls,named),error,name);
    log(`wake structure: ${statements.length} prepared statements, ${candidates.join('/')} candidates; predicate, limit and sort controls rejected`);
  }
  const named=prepare(RECENT_NAMED_WAKES_SQL);
  strict.equal(named.get('sub_a',new Date(now-90*SEC).toISOString()).n,0,'old deliveries are outside the named cadence window');
  const since=new Date(now-48*HOUR).toISOString(),recent=named.get('sub_a',since).n;
  const expected=prepare(`SELECT count(DISTINCT n.request_id) n FROM notifications n JOIN assignments a USING(request_id) WHERE n.subscription_id='sub_a'
    AND n.state='delivered' AND n.wake_kind IN ('submit','rewake') AND a.status='queued' AND COALESCE(n.attempt_started_at,n.created_at)>?`).get(since).n;
  assert(recent===expected&&recent>0,`recent named wakes count ${recent}, expected ${expected}`);
  s.db.close();
}
