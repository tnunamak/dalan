import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureDelay, fixtureReport, terminalFixture } from './delayed-result-fixture.mjs';

test('fixture stays pending until one observed waiter and delay, with distinct linked exact receipts',async()=>{
  let time=0;
  const events=[],states=[],observed=[];
  await terminalFixture({ids:['original','follow'],mode:'fast',now:()=>time,emit:e=>events.push(e),
    observe:async(id,prior)=>{observed.push([id,prior]);return {status:'queued'};},
    observeWaiter:async()=>time,
    pause:async ms=>{time+=ms;},
    finish:async(id,result)=>{
      states.push({id,result,time});
      return {status:'finished',report:{receipt_id:'receipt-'+id,result}};
    }});
  assert.deepEqual(states.map(x=>[x.id,x.time]),[['original',fixtureDelay.fast],['follow',2*fixtureDelay.fast]]);
  assert.deepEqual(observed,[['original',null],['original',null],['follow','original'],['follow','original']]);
  assert.equal(states[1].result,fixtureReport('follow',true));
  assert.equal(events[3].receipt_id,'receipt-follow');
  for(const e of [events[1],events[3]]){assert.equal(e.native_delivery_observed,false);assert.equal(e.host_wait_observed,false);}
});

test('no waiter or wrong terminal receipt never counts as native proof',async()=>{
  let time=0,finished=0;
  const args={ids:['original','follow'],mode:'fast',now:()=>time,emit:()=>{},observe:async()=>({status:'queued'}),
    observeWaiter:async()=>{throw Error('no waiter');},pause:async ms=>{time+=ms;},
    finish:async()=>{finished++;return {status:'finished',report:{result:'wrong'}};}};
  await assert.rejects(terminalFixture(args),/no waiter/);
  assert.equal(finished,0);
  await assert.rejects(terminalFixture({...args,observeWaiter:async()=>time}),/missing exact terminal fixture receipt/);
  assert.equal(finished,1);
});
