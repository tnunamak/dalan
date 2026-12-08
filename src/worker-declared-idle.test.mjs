import test from 'node:test';
import assert from 'node:assert/strict';
import {createWorkerIdleReporter, sampleGapMs, windowMs} from './worker-declared-idle.mjs';

function fixture(rows=new Map(), faults={}) {
  let reads=0,writes=0;
  const store={inTransaction(fn){return fn();},db:{prepare(sql){
    if(sql.startsWith('SELECT '))return {get(key){reads++;return rows.has(key)?{value:rows.get(key)}:undefined;}};
    assert.match(sql,/^INSERT INTO bridge_state/);
    return {run(key,value){if(faults.write)throw Error('fixture storage stopped');writes++;rows.set(key,value);}};
  }}};
  const reporter=createWorkerIdleReporter(store);
  return {...reporter,rows,reads:()=>reads,writes:()=>writes,
    sample:(worker,at,state,source='a')=>reporter.observe(worker,{source,at,state}),
    view:(worker,at)=>reporter.metrics([worker],at).by_worker[worker]};
}
const start=windowMs*2, minute=60000;

test('retains only corroborated worker-bound intervals and never extends them to now',()=>{
  const f=fixture();
  f.sample('dot',start,'idle');
  assert.equal(f.view('dot',start+minute).idle_ms,null);
  f.sample('dot',start+minute,'idle');
  f.sample('muse',start+minute,'not_idle');
  assert.deepEqual(f.view('dot',start+minute*2),{idle_ms:minute,not_idle_ms:0,covered_ms:minute,unknown_ms:windowMs-minute});
  assert.equal(f.view('muse',start+minute*2).idle_ms,null);
  assert.doesNotMatch(JSON.stringify(f.metrics(['dot'],start+minute)),/"source"|"intervals"/);
});

test('explicit zero is observed non-idle; omitted declaration breaks a valid run',()=>{
  const f=fixture();
  f.sample('dot',start,'not_idle');
  f.sample('dot',start+minute,'not_idle');
  f.sample('dot',start+2*minute,null);
  f.sample('dot',start+3*minute,'idle');
  assert.deepEqual(f.view('dot',start+3*minute),{idle_ms:0,not_idle_ms:minute,covered_ms:minute,unknown_ms:windowMs-minute});
  f.sample('dot',start+4*minute,'idle');
  assert.equal(f.view('dot',start+4*minute).covered_ms,2*minute);
});

test('two overlapping connection scopes are unknown until a quiet corroborated interval',()=>{
  const f=fixture();
  f.sample('dot',start,'idle','a');
  f.sample('dot',start+minute/2,'idle','b');
  f.sample('dot',start+minute,'idle','b');
  f.sample('dot',start+2*minute,'idle','b');
  assert.equal(f.view('dot',start+2*minute).idle_ms,null);
  f.sample('dot',start+3*minute,'idle','b');
  f.sample('dot',start+4*minute,'idle','b');
  assert.equal(f.view('dot',start+4*minute).idle_ms,minute);
});

test('retained intervals survive a new reader; a changed observation scope does not bridge a restart',()=>{
  const f=fixture();
  f.sample('dot',start,'idle');
  f.sample('dot',start+minute,'idle');
  const restarted=fixture(f.rows);
  restarted.sample('dot',start+2*minute,'idle','new-process');
  assert.equal(restarted.view('dot',start+2*minute).idle_ms,minute);
  assert.equal(restarted.view('dot',start+windowMs+minute).idle_ms,null);
});

test('stale samples, invalid history and backwards time are never counted as idle',()=>{
  const f=fixture();
  f.sample('dot',start,'idle');
  f.sample('dot',start+sampleGapMs+1,'idle');
  f.sample('dot',start+sampleGapMs,'idle');
  assert.equal(f.view('dot',start+sampleGapMs+1).idle_ms,null);
  f.rows.set([...f.rows.keys()][0],'{invalid');
  assert.equal(f.view('dot',start+sampleGapMs+1).unknown_ms,windowMs);
});

test('same-state bursts avoid extra writes and retained storage remains bounded',()=>{
  const f=fixture();
  f.sample('dot',start,'idle');
  f.sample('dot',start+100,'idle');
  assert.equal(f.writes(),1);
  for(let i=1;i<=700;i++) {
    const at=start+i*minute;
    const state=i%2?'idle':'not_idle';
    f.sample('dot',at,state);
    f.sample('dot',at+minute/2,state);
  }
  const state=JSON.parse([...f.rows.values()][0]);
  assert.equal(state.intervals.length,256);
  assert.ok(f.view('dot',start+701*minute).unknown_ms>0);
});

test('a failed sample cannot be bridged by the next successful one',()=>{
  const faults={},f=fixture(new Map(),faults);
  f.sample('dot',start,'idle');
  faults.write=true;
  assert.throws(()=>f.sample('dot',start+minute,null),/fixture storage stopped/);
  faults.write=false;
  f.sample('dot',start+2*minute,'idle');
  assert.equal(f.view('dot',start+2*minute).idle_ms,null);
  f.sample('dot',start+3*minute,'idle');
  assert.equal(f.view('dot',start+3*minute).idle_ms,minute);
});
