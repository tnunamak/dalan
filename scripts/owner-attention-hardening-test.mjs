import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {test} from 'node:test';
import {attentionStatus,ownerAttention} from '../src/owner-attention.mjs';
import {DispatchDeadlines,migrateDispatchDeadlines} from '../src/dispatch-deadlines.mjs';

const memory=t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  db.exec('CREATE TABLE bridge_state(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  return db;
};
const log=()=>{};
const sanitize=(title,message)=>({title,message});
const notice=t=>({db:memory(t),log,sanitize,stamp:()=>new Date().toISOString()});

test('a definite non-send retries once when the approved route comes up, not on concurrent duplicate calls',async t=>{
  const fixture=notice(t);
  let sends=0;
  const send=async()=>{sends++;return {state:'accepted'};};
  const noRoute=ownerAttention({...fixture,threadId:null,send});
  assert.equal(await noRoute.alert('Notice','synthetic','same'),false);
  const nowRouted=ownerAttention({...fixture,threadId:'fixture-approved',send});
  await Promise.all([nowRouted.alert('Notice','synthetic','same'),nowRouted.alert('Notice','synthetic','same')]);
  assert.equal(await nowRouted.alert('Notice','synthetic','same'),true);
  assert.equal(sends,1);
});

test('unknown and off receipts never count as delivery; unresolved alert remains visible after a good send',async t=>{
  const fixture=notice(t);
  let answer={},sends=0;
  const send=async()=>{sends++;return answer;};
  const attention=ownerAttention({...fixture,threadId:'fixture-approved',send});
  assert.equal(await attention.alert('Notice','unknown','unknown'),false);
  assert.equal(await attention.alert('Notice','unknown','unknown'),false);
  assert.equal(sends,1);
  answer={off:true};
  assert.equal(await attention.alert('Notice','off','off'),false);
  answer={written:true};
  assert.equal(await attention.alert('Notice','good','good'),true);
  assert.equal(attentionStatus(fixture.db,'fixture-approved').state,'unresolved');
  assert.equal(await attention.alert('Notice','off','off'),true);
  assert.equal(await attention.alert('Notice','unknown','unknown'),false);
});

test('a noisy wake cannot open a pickup deadline without verified free capacity',t=>{
  const db=memory(t);
  migrateDispatchDeadlines(db);
  const deadlines=new DispatchDeadlines(db);
  const wake={worker:'fixture',jobs:[{request_id:'synthetic'}],wakeId:'one',at:'2026-12-01T00:00:00Z',bound:20};
  deadlines.wake({...wake,capacity:{state:'unknown',free_lanes:8}});
  assert.equal(db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,0);
  deadlines.wake({...wake,capacity:{state:'known',free_lanes:0}});
  assert.equal(db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,0);
  deadlines.wake({...wake,capacity:{state:'known',free_lanes:1}});
  assert.equal(db.prepare('SELECT count(*) n FROM pickup_deadlines').get().n,1);
});

test('a send cut off before its result was written shows as unresolved and is not sent again',async t=>{
  const fixture=notice(t);
  let sends=0;
  const send=async()=>{sends++;return {accepted:true};};
  const key='attention:receipt:'+createHash('sha256').update('crashed').digest('hex');
  fixture.db.prepare('INSERT INTO bridge_state(key,value) VALUES(?,?)').run(key,JSON.stringify({condition:'crashed',state:'logged',at:'2026-12-01T00:00:00Z',reason:null}));
  const attention=ownerAttention({...fixture,threadId:'fixture-approved',send});
  assert.equal(await attention.alert('Notice','synthetic','crashed'),false);
  assert.equal(sends,0);
  const status=attentionStatus(fixture.db,'fixture-approved');
  assert.equal(status.state,'unresolved');
  assert.equal(status.reason,'send_unconfirmed');
});
