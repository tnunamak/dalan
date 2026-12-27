import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createReadyLookWatch, formatReadyLook} from './ready-look-watch.mjs';
test('five claimable looks and ten minutes, only observed jobs, separate workers, fresh grant clears',()=>{
  let now=0;
  const watch=createReadyLookWatch({now:()=>now,knownWorker:n=>['a','b'].includes(n)});
  const see=(worker,id,eligible=true)=>watch.observe({worker,callId:id,accepted:true,recommended:eligible?1:0,readyCount:eligible?2:1,readyIds:eligible?['one']:[]});
  for(let i=0;i<4;i++){now=i*150000;see('a',String(i));}
  now=600000;assert.equal(watch.forWorker('a'),null);
  see('a','4',false);assert.equal(watch.forWorker('a'),null);
  see('a','5');assert.equal(watch.forWorker('a').looks,5);
  assert.equal(watch.forJob('a','one').looks,5);
  assert.equal(watch.forJob('a','two'),null);
  assert.equal(watch.forWorker('b'),null);
  see('a','5');assert.equal(watch.forWorker('a').looks,5);
  assert.match(formatReadyLook(watch.forWorker('a')),/5 times/);
  watch.granted('a');assert.equal(watch.forWorker('a'),null);
  for(let i=0;i<5;i++){now+=150000;see('b',String(i));}
  assert.equal(watch.forWorker('b').looks,5);
  assert.equal(watch.forWorker('a'),null);
});
test('restart, paused/blocked/zero slots and clock reversal never fabricate observations',()=>{
  let now=1000;const watch=createReadyLookWatch({now:()=>now,knownWorker:()=>true});
  for(let i=0;i<20;i++){now+=100000;watch.observe({worker:'a',callId:String(i),accepted:false,recommended:1,readyCount:2,readyIds:['one']});}
  assert.equal(watch.forWorker('a'),null);
  const fresh=createReadyLookWatch({now:()=>now,knownWorker:()=>true});
  assert.equal(fresh.forWorker('a'),null);
  for(let i=0;i<5;i++){now+=150000;watch.observe({worker:'a',callId:'ok'+i,accepted:true,recommended:1,readyCount:1,readyIds:['one']});}
  assert.ok(watch.forWorker('a'));now-=1000000;assert.equal(watch.forWorker('a'),null);
});
test('owner get/wait words describe only the observed look, not a supposed reason',async()=>{
  const {formatGetSummary,formatWaitLine}=await import('./get-summary.mjs');
  const row={worker:'a',looks:5,since:'2026-12-26T00:00:00.000Z',last_ready_queued:2};
  const detail={...row,message:formatReadyLook(row,{job:true})};
  const get=formatGetSummary({status:'queued',worker_unclaimed_ready_look:detail},{id:'fixture',cli:'dalan'});
  assert.match(get,/asked for jobs 5 times/);assert.match(get,/cancel one/);assert.doesNotMatch(get,/unsafe|refused by policy/);
  const wait=formatWaitLine({status:'timeout',worker_unclaimed_ready_look:detail},{id:'fixture',cli:'dalan',seconds:10});
  assert.match(wait,/asked for jobs 5 times/);
});
test('status line uses the same observation and adds nothing for empty snapshot',async()=>{
  const {formatStatusSummary}=await import('./status-summary.mjs');
  const row={worker:'fixture',looks:5,since:'2026-12-26T00:00:00.000Z',last_ready_queued:2};
  assert.match(formatStatusSummary({worker_unclaimed_ready_looks:[row]},{home:'/fixture',now:Date.parse('2026-12-26T00:10:00Z')}),/fixture asked for jobs 5 times/);
  assert.doesNotMatch(formatStatusSummary({worker_unclaimed_ready_looks:[]},{home:'/fixture'}),/looked for ready work/);
});
