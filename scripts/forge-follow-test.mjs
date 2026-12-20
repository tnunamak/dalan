import assert from 'node:assert/strict';
import {test} from 'node:test';
import {followForgeChecks,FORGE_FOLLOW_MAX_MS} from '../src/forge-follow.mjs';
const p=(head_sha,generation=1)=>({request_id:'fixture-job',head_sha,generation,pr_url:'https://github.com/acme/example/pull/8'});
function fixture({publications=[p('a')],results=[],...extra}={}){
  const recorded=[],seen=[],slept=[];
  let clock=0,pi=0,ri=0;
  const options={now:()=>clock,random:()=>.5,sleep:async ms=>{clock+=ms;slept.push(ms);},
    readPublication:async()=>publications[Math.min(pi++,publications.length-1)],
    observe:async pub=>{seen.push(pub.head_sha);return results[Math.min(ri++,results.length-1)]??{state:'pending'};},
    record:async(pub,obs)=>recorded.push([pub.head_sha,obs.state]),...extra};
  return {run:()=>followForgeChecks(options),recorded,seen,slept};
}
test('publication discovered in foreground and all observed results recorded before returning',async()=>{
  const f=fixture({publications:[null,p('a')],results:[{state:'pending'},{state:'passed'}]});
  assert.equal((await f.run()).state,'passed');
  assert.deepEqual(f.recorded,[['a','pending'],['a','passed']]);
});
test('a replacement head starts a new observation chain',async()=>{
  const f=fixture({publications:[p('a'),p('b',2)],results:[{state:'pending'},{state:'failed'}]});
  const result=await f.run();assert.equal(result.state,'failed');assert.equal(result.superseded,true);
  assert.deepEqual(f.recorded,[['a','pending'],['b','failed']]);
});
test('three consecutive unreadable results do not imply pass',async()=>{
  const f=fixture({results:[{state:'unreadable'}]});
  assert.equal((await f.run()).reason,'forge_ci_unreadable');
  assert.equal(f.recorded.length,3);
});
test('wait deadlines cover publication and checks, separately',async()=>{
  const waiting=fixture({publications:[null]});
  assert.equal((await waiting.run()).reason,'not_published');assert.equal(waiting.slept.reduce((a,b)=>a+b),600000);
  const checks=fixture({timeoutMs:19000});
  const result=await checks.run();assert.equal(result.reason,'forge_follow_timeout');
  assert.equal(checks.slept.reduce((a,b)=>a+b),19000);
  await assert.rejects(fixture({timeoutMs:FORGE_FOLLOW_MAX_MS+1}).run(),RangeError);
});
test('no checks after grace and a failed write remain distinct from a pass; cancellation is forwarded',async()=>{
  const f=fixture({results:[{state:'none',reason:'forge_ci_none'}],record:async()=>{throw Error('fixture');}});
  const result=await f.run();assert.equal(result.reason,'forge_ci_none');assert.equal(result.observation_not_recorded,true);
  const controller=new AbortController();controller.abort();
  await assert.rejects(fixture({signal:controller.signal}).run(),{name:'AbortError'});
});

test('a head replacement during the terminal observation cannot return the old result',async()=>{
  const f=fixture({publications:[p('a'),p('b',2)],results:[{state:'passed'},{state:'failed'}]});
  const result=await f.run();assert.equal(result.state,'failed');assert.equal(result.head_sha,'b');
  assert.deepEqual(f.recorded,[['a','passed'],['b','failed']]);
});
