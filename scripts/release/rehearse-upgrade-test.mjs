import assert from 'node:assert/strict';
import { test } from 'node:test';
import { summarize, syntheticRehearsal } from './rehearse-upgrade.mjs';

test('synthetic rehearsal positively matches each declared receipt and preserves individual states',()=>{
  const result=syntheticRehearsal();
  assert.equal(result.installedCutover,'NOT VERIFIED');
  for(const key of ['recovery','ownerPin','pluginRefresh','timings','jobPreservation']) assert.equal(result[key].status,'PASS',key);
});

test('equal counts conceal wrong job IDs and changed states',()=>{
  const before=[{id:'a',status:'queued'},{id:'b',status:'claimed'}];
  for(const after of [[{id:'c',status:'queued'},before[1]],[{id:'a',status:'claimed'},{id:'b',status:'queued'}],null])
    assert.equal(summarize({before,after}).jobPreservation.status,'FAIL');
});

test('missing evidence is not feature absence, and recovery requires exact ID and order',()=>{
  const backup={created:{id:'a',seq:1,outsideRollback:true}, verified:{id:'a',seq:2,qualifies:true},
    preview:{id:'b',seq:3,inPlace:true},admittedAt:4};
  assert.equal(summarize({features:{recovery:true},backup}).recovery.status,'FAIL');
  backup.preview.id='a';backup.admittedAt=3;
  assert.equal(summarize({features:{recovery:true},backup}).recovery.status,'FAIL');
  assert.equal(summarize({features:{recovery:false}}).recovery.status,'NOT PRESENT');
  assert.equal(summarize({}).recovery.status,'FAIL');
  assert.equal(summarize({features:{pluginRefresh:true},plugins:{expected:['a'],results:[]}}).pluginRefresh.status,'FAIL');
});
