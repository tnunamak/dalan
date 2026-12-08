import assert from 'node:assert/strict';
import test from 'node:test';
import {planWorkerRepoPolicyChange} from './workers.mjs';

test('a policy adjustment records only effective authority and retains separate raw intent',()=>{
  const raw=Object.freeze(['fixture/keep','fixture/remove','fixture/pending']);
  const effective=Object.freeze(['fixture/keep','fixture/remove']);
  const change=planWorkerRepoPolicyChange(raw,effective,'deny','fixture/remove');
  assert.deepEqual(change.before,{mode:'exact',repos:['fixture/keep','fixture/remove']});
  assert.deepEqual(change.after,{mode:'exact',repos:['fixture/keep']});
  assert.deepEqual(change.raw,['fixture/keep','fixture/pending']);
  assert.equal(change.changed,true);
  assert.deepEqual(raw,['fixture/keep','fixture/remove','fixture/pending']);
  assert.deepEqual(effective,['fixture/keep','fixture/remove']);
});

test('a no-op deny cannot add authority or alter configured intent',()=>{
  const raw=['fixture/keep','fixture/pending'];
  const change=planWorkerRepoPolicyChange(raw,['fixture/keep'],'deny','fixture/absent');
  assert.deepEqual(change.before,{mode:'exact',repos:['fixture/keep']});
  assert.deepEqual(change.after,change.before);
  assert.deepEqual(change.raw,raw);
  assert.equal(change.changed,false);
});
