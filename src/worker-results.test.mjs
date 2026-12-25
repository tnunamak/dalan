import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { historyState } from './restore-witness.mjs';
import { Store } from './store.mjs';
import { parseWorkers } from './workers.mjs';
import { compareWorkerResults, workerResultRows, workerResultsAlerts } from './worker-results.mjs';

const HOUR=3600000, START=Date.parse('2030-01-01T00:00:00Z');
// Newest first; `whole(i)` for job i, counted from the newest; `every` ms between two jobs.
const line=(n,whole,every=HOUR)=>Array.from({length:n},(_,i)=>({worker:'w',request_id:`job-${i}`,at:START-1-i*every,whole:whole(i)}));

test('a fall counts only when it is large, clear, and seen in enough jobs',()=>{
  const at=(rows)=>compareWorkerResults(rows,START), few=(recent,prior,n=120)=>at(line(n,i=>i<20?i<recent:i-20<prior,6*HOUR));
  const seen=few(7,81);
  assert.deepEqual([seen.recent,seen.prior,seen.drop,seen.examples],[[7,20],[81,100],true,['job-7','job-8']]);
  assert.equal(few(7,81,119),null);
  assert.equal(compareWorkerResults(line(120,i=>i<20?i<7:i<101,6*HOUR),START+48*HOUR),null,'no job for two days');
  assert.equal(few(14,81).drop,false,'11 points');
  assert.equal(few(10,75).drop,false,'25 points in 20 jobs can be chance');
  // A busy worker: a day has 240 jobs. One bad hour is no fall, a bad day is.
  const busy=bad=>at(line(2000,i=>i>=bad&&i%5!==0,HOUR/10));
  assert.deepEqual([busy(20).recent[1],busy(20).drop,busy(200).drop],[240,false,true]);
});

test('a steady worker is almost never reported',()=>{
  let s=1; const random=()=>{s^=s<<13;s^=s>>>17;s^=s<<5;return (s>>>0)/2**32;};
  for(const share of [.8,.6]) {
    let told=0,open=false; const rows=[];
    for(let i=0;i<4000;i++) {
      rows.unshift({worker:'w',request_id:String(i),at:START+i*6*HOUR,whole:random()<share}); rows.length=Math.min(rows.length,120);
      const seen=compareWorkerResults(rows,START+i*6*HOUR); if(!seen) continue;
      if(seen.over) open=false; else if(seen.drop&&!open) { open=true; told++; }
    }
    assert.ok(told<=2,`${told} in 4,000 jobs at ${share}`);
  }
});

function bridge(t) {
  let now=START, seq=0; const sent=[], workers=parseWorkers({workers:Object.fromEntries(['local','lent'].map(name=>[name,{unmediated_effects:false,repos:[]}]))},{builtin:true,builtinConnectionIds:()=>[]});
  workers.lenders=()=>new Set(['lent']);
  const store=new Store(':memory:',{capacity:8,now:()=>now,workers,destinationProfile:()=>workers}); t.after(()=>store.db.close());
  const add=(outcome,{worker='local',scope='implementation',summary='Done',decision,patch=outcome==='completed'}={})=>{
    const id=`made-up-${++seq}`; now+=6*HOUR;
    store.submit({schema_version:scope==='implementation'?1:2,request_id:id,execution_scope:scope,brief:'Made up',inputs:[],expected_output:'Made up'},{mode:'none'},null,'owner',false,null,'normal',null,undefined,null,worker);
    const {claim_id}=store.claim(id,'fixture','local-principal',8,null,worker,`run-${seq}`,3_600_000);
    store.finish(id,claim_id,outcome,summary,'Made up','local-principal',null,worker);
    // What a sealed patch leaves in the record; without one a finished code job has none.
    if(patch&&scope==='implementation') store.db.prepare("UPDATE delegated_results SET fields=json_set(fields,'$.result_outcome','completed') WHERE report_id=(SELECT receipt_id FROM reports WHERE request_id=?)").run(id);
    if(decision) store.decide(id,decision,{via:'cli'});
    return id;
  };
  const look=async(accept=true,wait=3*HOUR)=>{now+=wait;await workerResultsAlerts(store,async(_title,message,key)=>{if(accept)sent.push({message,key});return accept;});};
  return {store,add,look,sent};
}

test('only finished code jobs count, and one that is partial, useless or without a patch is not whole',t=>{
  const {store,add}=bridge(t);
  const good=add('completed'),failed=add('failed'),partial=add('completed',{summary:'Partial implementation: the test is missing'}),useless=add('completed',{decision:'not_useful'}),empty=add('completed',{patch:false});
  add('completed',{scope:'read-only'});
  store.submit({schema_version:1,request_id:'dropped',execution_scope:'implementation',brief:'Made up',inputs:[],expected_output:'Made up'},{mode:'none'},null,'owner',false,null,'normal',null,undefined,null,'local');
  store.cancel('dropped','not needed');
  assert.deepEqual(workerResultRows(store.db).map(row=>[row.request_id,row.whole]).sort(),[[good,true],[failed,false],[partial,false],[useless,false],[empty,false]].sort());
});

test('one message for a fall, again only after the results were steady',async t=>{
  const f=bridge(t);
  for(let i=0;i<100;i++) f.add(i%5?'completed':'failed',{worker:'local'});
  await f.look(); assert.equal(f.sent.length,0);
  const bad=[]; for(let i=0;i<20;i++) bad.push(f.add(i<7?'completed':'failed'));
  await f.look(false); assert.equal(f.sent.length,0,'the owner has switched alerts off');
  await f.look(true,HOUR); assert.equal(f.sent.length,0,'one look in three hours');
  for(const name of ['worker_results_checked','worker_results_fall:local']) f.store.db.prepare('UPDATE alert_cursors SET value=? WHERE name=?').run('damaged',name);
  await f.look(); await f.look();
  assert.equal(f.sent.length,1);
  assert.equal(f.sent[0].message,`Results of local got worse: 7 of 20 (35%) of its latest code jobs came back whole, before that 80 of 100 (80%). Look at: dalan get ${bad[19]} and dalan get ${bad[18]}`);
  for(let i=0;i<120;i++) f.add(i%5?'completed':'failed');
  await f.look(); assert.equal(f.sent.length,1);
  for(let i=0;i<20;i++) f.add('failed');
  await f.look(); assert.equal(f.sent.length,2); assert.notEqual(f.sent[0].key,f.sent[1].key);
});

test('looking and telling leave the facts of a backup unchanged, so it can still be restored',async t=>{
  const f=bridge(t);
  for(let i=0;i<120;i++) f.add(i<100?(i%5?'completed':'failed'):(i<107?'completed':'failed'));
  const dir=mkdtempSync(join(tmpdir(),'worker-results-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const facts=name=>{const file=join(dir,name);f.store.db.prepare('VACUUM INTO ?').run(file);return historyState(file).fact_digest;};
  const before=facts('before.db');
  await f.look();
  assert.equal(f.sent.length,1); assert.ok(before); assert.equal(facts('after.db'),before);
});
